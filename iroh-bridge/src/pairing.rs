//! Device pairing (`PAIR_ALPN`, docs/iroh-gateway.md "Pairing a device").
//!
//! The owner's app asks buzz-host for a pairing offer: a one-time 32-byte
//! secret with a 10-minute expiry, written to `pair-offers.json` next to the
//! allow file (only buzz-host writes it). The secret travels to the new device
//! in a link or QR code. The device dials the gateway on `PAIR_ALPN`, before
//! any allowlist check (so pairing works in enforce mode), and proves it holds
//! the secret with an HMAC bound to both node ids. It also commits to a fresh
//! nonce; the gateway answers with its own nonce, and only then does the
//! device reveal its nonce. The gateway records the claim (both nonces) in
//! `pair-claims.json` (only the gateway writes it) and keeps the stream open.
//! Both screens show the same verification code, derived from the secret,
//! both node ids and both nonces: neither side learns the other's nonce
//! before it is bound to its own, so someone in the middle who holds the link
//! can't pick keys that make the two codes match (one try in a million, and
//! an offer takes one claim). When the owner taps "Codes match", buzz-host
//! writes the allow file entry and marks the offer used; the gateway sees
//! both and tells the device it is in, with a MAC that shows it knows the
//! secret. Nothing here ever writes the allow file.

use std::{
    collections::{HashMap, VecDeque},
    fs,
    path::{Path, PathBuf},
    sync::Mutex as StdMutex,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
use iroh::{
    endpoint::{Connection, RecvStream, SendStream},
    EndpointId,
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tokio::io::{AsyncBufRead, AsyncBufReadExt, AsyncReadExt, BufReader};

use crate::devices::{self, AllowPolicy};

/// ALPN of a device pairing: one bi-stream of newline-separated JSON lines.
/// The device sends its request (with a nonce commitment), the gateway its
/// nonce, the device its nonce; then the gateway sends status lines.
pub const PAIR_ALPN: &[u8] = b"buzz-gateway/pair/1";
/// buzz-host's offers, next to the allow file.
pub const OFFERS_FILE_NAME: &str = "pair-offers.json";
/// The gateway's claims, next to the allow file.
pub const CLAIMS_FILE_NAME: &str = "pair-claims.json";
/// Largest line read from the device (its request, then its reveal).
pub const MAX_PAIR_REQUEST_BYTES: usize = 1024;
/// How long the device has to send its request and reveal its nonce. Until
/// then it holds one of the `MAX_UNPROVEN_PAIRS` slots.
pub const PAIR_HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(4);
/// How often a waiting pairing re-reads the allow and offers files.
pub const PAIR_POLL_INTERVAL: Duration = Duration::from_secs(1);
/// Longest a pairing stream stays open (an offer lives 10 minutes).
pub const MAX_PAIR_WAIT: Duration = Duration::from_secs(11 * 60);
/// Pairing connections that haven't proven they hold an offer yet. When all
/// are taken, the oldest that hasn't sent its request is dropped to make
/// room, so silent connections can't keep a real device out (and a flood of
/// silent ones can't push out a device mid-handshake); with none silent, the
/// newcomer is turned away. A proven one leaves this pool and waits in
/// its offer's slot (one per offer, and buzz-host keeps at most 4 open).
pub const MAX_UNPROVEN_PAIRS: usize = 16;
/// Failed pairing attempts answered per minute across all callers; past
/// that, failures are dropped without an answer. A valid request is never
/// counted or refused for this.
pub const MAX_PAIR_FAILURES_PER_WINDOW: u32 = 20;
const FAILURE_WINDOW: Duration = Duration::from_secs(60);
const CODE_DIGITS: u32 = 6;

const PROOF_LABEL: &[u8] = b"buzz-gateway/pair/1 proof\0";
const CODE_LABEL: &[u8] = b"buzz-gateway/pair/1 code\0";
const OFFER_ID_LABEL: &[u8] = b"buzz-gateway/pair/1 offer\0";
const COMMIT_LABEL: &[u8] = b"buzz-gateway/pair/1 commit\0";
const APPROVED_LABEL: &[u8] = b"buzz-gateway/pair/1 approved\0";

fn sha256(parts: &[&[u8]]) -> [u8; 32] {
    let mut hasher = Sha256::new();
    for part in parts {
        hasher.update(part);
    }
    let mut out = [0u8; 32];
    out.copy_from_slice(&hasher.finalize());
    out
}

/// HMAC-SHA256 (RFC 2104) with a key of at most one block.
pub fn hmac_sha256(key: &[u8], parts: &[&[u8]]) -> [u8; 32] {
    let mut block = [0u8; 64];
    if key.len() > block.len() {
        block[..32].copy_from_slice(&sha256(&[key]));
    } else {
        block[..key.len()].copy_from_slice(key);
    }
    let ipad: Vec<u8> = block.iter().map(|b| b ^ 0x36).collect();
    let opad: Vec<u8> = block.iter().map(|b| b ^ 0x5c).collect();
    let mut inner_parts: Vec<&[u8]> = vec![&ipad];
    inner_parts.extend_from_slice(parts);
    let inner = sha256(&inner_parts);
    sha256(&[&opad, &inner])
}

/// 32 fresh random bytes (from the OS generator behind iroh's key generation).
fn random_nonce() -> [u8; 32] {
    iroh::SecretKey::generate().to_bytes()
}

/// The offer's public id: 16 hex characters of a hash of the secret.
pub fn offer_id(secret: &[u8; 32]) -> String {
    sha256(&[OFFER_ID_LABEL, secret])[..8]
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

/// What the device sends to show it holds the secret, bound to both node ids
/// (so it can't be replayed by another device or at another gateway).
pub fn pair_proof(secret: &[u8; 32], gateway: &EndpointId, device: &EndpointId) -> [u8; 32] {
    hmac_sha256(
        secret,
        &[PROOF_LABEL, gateway.as_bytes(), device.as_bytes()],
    )
}

/// The device's commitment to its nonce, sent before it sees the gateway's.
pub fn nonce_commit(device_nonce: &[u8; 32]) -> [u8; 32] {
    sha256(&[COMMIT_LABEL, device_nonce])
}

fn session_mac(
    secret: &[u8; 32],
    label: &[u8],
    gateway: &EndpointId,
    device: &EndpointId,
    gateway_nonce: &[u8; 32],
    device_nonce: &[u8; 32],
) -> [u8; 32] {
    hmac_sha256(
        secret,
        &[
            label,
            gateway.as_bytes(),
            device.as_bytes(),
            gateway_nonce,
            device_nonce,
        ],
    )
}

/// The 6-digit code both screens show: from the secret, both node ids and
/// both nonces.
pub fn verification_code(
    secret: &[u8; 32],
    gateway: &EndpointId,
    device: &EndpointId,
    gateway_nonce: &[u8; 32],
    device_nonce: &[u8; 32],
) -> String {
    let mac = session_mac(
        secret,
        CODE_LABEL,
        gateway,
        device,
        gateway_nonce,
        device_nonce,
    );
    let mut first = [0u8; 8];
    first.copy_from_slice(&mac[..8]);
    let n = u64::from_be_bytes(first) % 10u64.pow(CODE_DIGITS);
    format!("{n:0width$}", width = CODE_DIGITS as usize)
}

/// Sent with "approved": shows the device that this gateway knows the secret
/// (a node that only read the link's address can't make it).
pub fn approval_mac(
    secret: &[u8; 32],
    gateway: &EndpointId,
    device: &EndpointId,
    gateway_nonce: &[u8; 32],
    device_nonce: &[u8; 32],
) -> [u8; 32] {
    session_mac(
        secret,
        APPROVED_LABEL,
        gateway,
        device,
        gateway_nonce,
        device_nonce,
    )
}

fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    a.len() == b.len() && a.iter().zip(b).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

fn decode32(text: &str) -> Option<[u8; 32]> {
    URL_SAFE_NO_PAD
        .decode(text.trim_end_matches('='))
        .ok()?
        .try_into()
        .ok()
}

/// `pair-offers.json` as buzz-host writes it.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OffersFile {
    #[serde(default)]
    pub offers: Vec<Offer>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Offer {
    /// The offer id. buzz-host drops the secret once an offer ends and keeps
    /// only the id, so the gateway can still say "used" or "expired".
    #[serde(default)]
    pub id: Option<String>,
    /// base64url, 32 bytes; absent once the offer ended.
    #[serde(default)]
    pub secret: Option<String>,
    /// Unix seconds.
    pub expires_at: u64,
    /// The node id the owner confirmed; the offer can't be used again.
    #[serde(default)]
    pub confirmed: Option<String>,
    /// A person offer (sent to one community member in an encrypted
    /// message): the member's Nostr pubkey (hex). The device must sign the
    /// session with that key in its reveal, and buzz-host confirms on a valid
    /// signature instead of the owner comparing digits.
    #[serde(default)]
    pub person: Option<String>,
    /// An invite offer (minted with a community invite): the relay's invite
    /// id. Whoever joins through the invite signs the session with the key
    /// that joined; buzz-host checks it against the relay's current member
    /// list.
    #[serde(default)]
    pub invite: Option<String>,
    /// Claims buzz-host turned down for this offer, by gateway nonce
    /// (base64url). The claim is dropped and its device told "wrong"; the
    /// offer stays open for someone else.
    #[serde(default)]
    pub rejected: Vec<String>,
}

/// How an offer is confirmed.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OfferKind {
    /// The owner compares digits.
    Link,
    /// The named person's signature.
    Person,
    /// The signature of the key that joined through the invite.
    Invite,
}

impl Offer {
    fn kind(&self) -> OfferKind {
        if self.invite.is_some() {
            OfferKind::Invite
        } else if self.person.is_some() {
            OfferKind::Person
        } else {
            OfferKind::Link
        }
    }

    fn secret_bytes(&self) -> Option<[u8; 32]> {
        decode32(self.secret.as_deref()?)
    }

    /// The id of a live offer comes from its secret; an ended one has only
    /// its id.
    fn id(&self) -> Option<String> {
        match self.secret.as_deref() {
            Some(_) => self.secret_bytes().map(|s| offer_id(&s)),
            None => self
                .id
                .as_deref()
                .filter(|id| id.len() == 16 && id.bytes().all(|b| b.is_ascii_hexdigit()))
                .map(str::to_ascii_lowercase),
        }
    }
}

/// `pair-claims.json`: which device holds each offer.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClaimsFile {
    #[serde(default)]
    pub version: u32,
    #[serde(default)]
    pub claims: Vec<Claim>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Claim {
    pub offer: String,
    pub node_id: String,
    /// The device's nonce commitment (base64url): the offer is held from the
    /// moment the gateway answers it.
    pub commit: String,
    /// The gateway's nonce (base64url).
    pub gateway_nonce: String,
    /// The device's nonce (base64url), once revealed. buzz-host shows a code
    /// only then.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub device_nonce: Option<String>,
    /// For a person offer: the device's BIP-340 signature (hex) over the
    /// person challenge, sent with its reveal. buzz-host checks it against
    /// the offer's pubkey; the gateway only carries it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub person_sig: Option<String>,
    /// For an invite offer: the pubkey (hex) that signed, and the name it
    /// goes by.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub person_signer: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub person_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub app: Option<String>,
    pub claimed_at: u64,
}

/// What a device sends first on its pairing stream.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PairRequest {
    pub offer: String,
    pub proof: [u8; 32],
    pub commit: [u8; 32],
    pub description: Option<String>,
    pub app: Option<String>,
}

impl PairRequest {
    pub fn parse(bytes: &[u8]) -> Option<Self> {
        #[derive(Deserialize)]
        struct Raw {
            offer: String,
            proof: String,
            commit: String,
            #[serde(default)]
            description: Option<serde_json::Value>,
            #[serde(default)]
            app: Option<serde_json::Value>,
        }
        if bytes.len() > MAX_PAIR_REQUEST_BYTES {
            return None;
        }
        let raw: Raw = serde_json::from_slice(bytes).ok()?;
        if raw.offer.len() != 16 || !raw.offer.bytes().all(|b| b.is_ascii_hexdigit()) {
            return None;
        }
        let proof: [u8; 32] = URL_SAFE_NO_PAD.decode(&raw.proof).ok()?.try_into().ok()?;
        let commit: [u8; 32] = URL_SAFE_NO_PAD.decode(&raw.commit).ok()?.try_into().ok()?;
        let text = |v: Option<serde_json::Value>, max| {
            v.and_then(|v| v.as_str().map(|s| devices::clean_display_text(s, max)))
                .filter(|s| !s.is_empty())
        };
        Some(Self {
            offer: raw.offer.to_ascii_lowercase(),
            proof,
            commit,
            description: text(raw.description, devices::MAX_DESCRIPTION_CHARS),
            app: text(raw.app, devices::MAX_APP_CHARS),
        })
    }
}

/// The device's second line: `{"reveal": <base64url nonce>}`, plus
/// `"sig": <128 hex>` for a person offer, and for an invite offer also
/// `"signer": <64 hex>` and `"name"`. Other fields are ignored.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct Reveal {
    pub nonce: [u8; 32],
    /// Lowercase hex of a 64-byte BIP-340 signature (shape checked only).
    pub sig: Option<String>,
    /// Lowercase hex pubkey that made `sig` (invite offers).
    pub signer: Option<String>,
    pub name: Option<String>,
}

pub fn parse_reveal(bytes: &[u8]) -> Option<Reveal> {
    #[derive(Deserialize)]
    struct Raw {
        reveal: String,
        #[serde(default)]
        sig: Option<String>,
        #[serde(default)]
        signer: Option<String>,
        #[serde(default)]
        name: Option<String>,
    }
    let hex = |value: Option<String>, len: usize| -> Result<Option<String>, ()> {
        match value {
            None => Ok(None),
            Some(v) if v.len() == len && v.bytes().all(|b| b.is_ascii_hexdigit()) => {
                Ok(Some(v.to_ascii_lowercase()))
            }
            Some(_) => Err(()),
        }
    };
    let raw: Raw = serde_json::from_slice(bytes).ok()?;
    let nonce = URL_SAFE_NO_PAD.decode(&raw.reveal).ok()?.try_into().ok()?;
    let sig = hex(raw.sig, 128).ok()?;
    let signer = hex(raw.signer, 64).ok()?;
    Some(Reveal {
        nonce,
        sig,
        signer,
        name: raw
            .name
            .map(|s| devices::clean_display_text(&s, 48))
            .filter(|s| !s.is_empty()),
    })
}

/// Why a pairing was turned down (the reason the device sees).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Refusal {
    /// No such offer (never made, cancelled, or long gone).
    Unknown,
    Expired,
    /// Claimed by or confirmed for another device.
    Used,
    /// The proof or the nonce doesn't match.
    Wrong,
    /// Too many pairings at once, or the claim couldn't be saved.
    Busy,
}

impl Refusal {
    pub fn as_str(self) -> &'static str {
        match self {
            Refusal::Unknown => "unknown",
            Refusal::Expired => "expired",
            Refusal::Used => "used",
            Refusal::Wrong => "wrong",
            Refusal::Busy => "busy",
        }
    }
}

/// What a waiting pairing sees on its next poll.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Progress {
    Waiting,
    Approved,
    /// The offer was withdrawn or confirmed for someone else.
    Cancelled,
    /// buzz-host turned this claim down (an invite offer's signer isn't a
    /// new member); the offer stays open for others.
    Rejected,
    Expired,
}

fn unix_now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}

/// An unproven pairing connection: its ticket, the connection, and whether
/// it has sent its request.
type UnprovenConn = (u64, Connection, bool);

/// Pairing state shared by every connection: file paths, the claims file
/// lock, the failure budget and which stream waits for each offer.
pub struct Pairing {
    offers_file: PathBuf,
    claims_file: PathBuf,
    claims_lock: StdMutex<()>,
    failures: StdMutex<(Instant, u32)>,
    /// Offer id → the ticket of the stream waiting for it (one per offer).
    waiting: StdMutex<(u64, HashMap<String, u64>)>,
    /// Connections not proven yet, oldest first.
    unproven: StdMutex<(u64, VecDeque<UnprovenConn>)>,
}

impl Pairing {
    /// Offers and claims live next to the allow file.
    pub fn new(allow_file: &Path) -> Self {
        let dir = allow_file.parent().unwrap_or_else(|| Path::new("."));
        Self {
            offers_file: dir.join(OFFERS_FILE_NAME),
            claims_file: dir.join(CLAIMS_FILE_NAME),
            claims_lock: StdMutex::new(()),
            failures: StdMutex::new((Instant::now(), 0)),
            waiting: StdMutex::new((0, HashMap::new())),
            unproven: StdMutex::new((0, VecDeque::new())),
        }
    }

    /// Count `conn` as unproven. When all `MAX_UNPROVEN_PAIRS` are taken,
    /// the oldest that hasn't sent its request is dropped; if every one has,
    /// `None`: turn the newcomer away (each is gone within the handshake
    /// timeout).
    fn admit(&self, conn: &Connection) -> Option<u64> {
        let mut slot = self.unproven.lock().unwrap_or_else(|p| p.into_inner());
        while slot.1.len() >= MAX_UNPROVEN_PAIRS {
            let silent = slot.1.iter().position(|(_, _, sent)| !sent)?;
            if let Some((_, oldest, _)) = slot.1.remove(silent) {
                oldest.close(0u32.into(), b"busy");
            }
        }
        slot.0 += 1;
        let ticket = slot.0;
        slot.1.push_back((ticket, conn.clone(), false));
        Some(ticket)
    }

    /// The unproven connection `ticket` sent its request: it is no longer
    /// dropped to make room.
    fn mark_sent(&self, ticket: u64) {
        let mut slot = self.unproven.lock().unwrap_or_else(|p| p.into_inner());
        if let Some(entry) = slot.1.iter_mut().find(|(t, _, _)| *t == ticket) {
            entry.2 = true;
        }
    }

    fn leave_unproven(&self, ticket: u64) {
        let mut slot = self.unproven.lock().unwrap_or_else(|p| p.into_inner());
        slot.1.retain(|(t, _, _)| *t != ticket);
    }

    pub fn claims_file(&self) -> &Path {
        &self.claims_file
    }

    /// Count one failed attempt; `false` once this minute's budget is spent
    /// (the failure then gets no answer).
    pub fn take_failure(&self, now: Instant) -> bool {
        let mut slot = self.failures.lock().unwrap_or_else(|p| p.into_inner());
        if now.saturating_duration_since(slot.0) >= FAILURE_WINDOW {
            *slot = (now, 0);
        }
        if slot.1 >= MAX_PAIR_FAILURES_PER_WINDOW {
            return false;
        }
        slot.1 += 1;
        true
    }

    /// Make this stream the one waiting for `offer`; an older one for the
    /// same offer stops at its next poll.
    pub fn hold(&self, offer: &str) -> u64 {
        let mut slot = self.waiting.lock().unwrap_or_else(|p| p.into_inner());
        slot.0 += 1;
        let ticket = slot.0;
        slot.1.insert(offer.to_owned(), ticket);
        ticket
    }

    /// Whether `ticket` is still the stream waiting for `offer`.
    pub fn holds(&self, offer: &str, ticket: u64) -> bool {
        let slot = self.waiting.lock().unwrap_or_else(|p| p.into_inner());
        slot.1.get(offer) == Some(&ticket)
    }

    fn release(&self, offer: &str, ticket: u64) {
        let mut slot = self.waiting.lock().unwrap_or_else(|p| p.into_inner());
        if slot.1.get(offer) == Some(&ticket) {
            slot.1.remove(offer);
        }
    }

    /// A missing or unreadable offers file has no offers.
    fn read_offers(&self) -> OffersFile {
        fs::read(&self.offers_file)
            .ok()
            .and_then(|bytes| serde_json::from_slice(&bytes).ok())
            .unwrap_or_default()
    }

    /// Whether any offer is still live (so a dial with none is turned away
    /// before it holds a slot). A confirmed offer stays live until it would
    /// have expired, so its device can reconnect for the approval.
    pub fn has_open_offer(&self, now_secs: u64) -> bool {
        self.read_offers()
            .offers
            .iter()
            .any(|o| o.expires_at > now_secs && o.secret_bytes().is_some())
    }

    fn find_offer(&self, id: &str) -> Option<Offer> {
        self.read_offers().offers.into_iter().find(|offer| {
            offer
                .id()
                .is_some_and(|o| constant_time_eq(o.as_bytes(), id.as_bytes()))
        })
    }

    pub fn read_claims(&self) -> ClaimsFile {
        fs::read(&self.claims_file)
            .ok()
            .and_then(|bytes| serde_json::from_slice(&bytes).ok())
            .unwrap_or_default()
    }

    /// Check a request against its offer. Returns the secret, the expiry and
    /// how it is confirmed (a person or invite offer's reveal must carry a
    /// signature).
    pub fn check(
        &self,
        gateway: &EndpointId,
        device: &EndpointId,
        req: &PairRequest,
        now_secs: u64,
    ) -> Result<([u8; 32], u64, OfferKind), Refusal> {
        let offer = self.find_offer(&req.offer).ok_or(Refusal::Unknown)?;
        let me = device.to_string();
        if offer.confirmed.as_deref().is_some_and(|c| c != me) {
            return Err(Refusal::Used);
        }
        let Some(secret) = offer.secret_bytes() else {
            // Ended: buzz-host kept only the id.
            return Err(if offer.confirmed.is_some() {
                Refusal::Used
            } else {
                Refusal::Expired
            });
        };
        if now_secs >= offer.expires_at {
            return Err(Refusal::Expired);
        }
        if !constant_time_eq(&pair_proof(&secret, gateway, device), &req.proof) {
            return Err(Refusal::Wrong);
        }
        Ok((secret, offer.expires_at, offer.kind()))
    }

    /// Read-modify-write the claims under their lock. Claims of offers
    /// buzz-host dropped go with them, and so do claims it turned down.
    fn update_claims<T>(
        &self,
        change: impl FnOnce(&mut Vec<Claim>) -> Result<T, Refusal>,
    ) -> Result<T, Refusal> {
        let _guard = self.claims_lock.lock().unwrap_or_else(|p| p.into_inner());
        let live: HashMap<String, Vec<String>> = self
            .read_offers()
            .offers
            .into_iter()
            .filter_map(|o| o.id().map(|id| (id, o.rejected)))
            .collect();
        let mut book = self.read_claims();
        book.claims.retain(|c| {
            live.get(&c.offer)
                .is_some_and(|rejected| !rejected.contains(&c.gateway_nonce))
        });
        let result = change(&mut book.claims)?;
        book.version = 1;
        let mut json = serde_json::to_vec_pretty(&book).map_err(|_| Refusal::Busy)?;
        json.push(b'\n');
        if let Err(e) = crate::write_atomic(&self.claims_file, &json) {
            eprintln!(
                "buzz-host-iroh: write {}: {e:#}",
                self.claims_file.display()
            );
            return Err(Refusal::Busy);
        }
        Ok(result)
    }

    /// Record that `device` holds the offer with this nonce commitment, and
    /// return the gateway's nonce for it. The first claim owns the offer. The
    /// same device may come back with the same commitment (a dropped
    /// connection) and gets the same nonce, so retrying reveals nothing new;
    /// any other commitment or device is refused.
    pub fn claim(
        &self,
        device: &EndpointId,
        req: &PairRequest,
        fresh_nonce: [u8; 32],
        now_secs: u64,
    ) -> Result<[u8; 32], Refusal> {
        let me = device.to_string();
        let commit = URL_SAFE_NO_PAD.encode(req.commit);
        self.update_claims(|claims| {
            if let Some(existing) = claims.iter_mut().find(|c| c.offer == req.offer) {
                if existing.node_id != me || existing.commit != commit {
                    return Err(Refusal::Used);
                }
                existing.description = req.description.clone();
                existing.app = req.app.clone();
                return decode32(&existing.gateway_nonce).ok_or(Refusal::Used);
            }
            claims.push(Claim {
                offer: req.offer.clone(),
                node_id: me,
                commit,
                gateway_nonce: URL_SAFE_NO_PAD.encode(fresh_nonce),
                device_nonce: None,
                person_sig: None,
                person_signer: None,
                person_name: None,
                description: req.description.clone(),
                app: req.app.clone(),
                claimed_at: now_secs,
            });
            Ok(fresh_nonce)
        })
    }

    /// Record the device's revealed nonce (already checked against its
    /// commitment), and for a person offer its signature: buzz-host can now
    /// show the code, or check the signature and confirm.
    pub fn reveal(
        &self,
        device: &EndpointId,
        offer: &str,
        device_nonce: &[u8; 32],
        reveal: &Reveal,
    ) -> Result<(), Refusal> {
        let me = device.to_string();
        let nonce = URL_SAFE_NO_PAD.encode(device_nonce);
        self.update_claims(|claims| {
            let claim = claims
                .iter_mut()
                .find(|c| c.offer == offer && c.node_id == me)
                .ok_or(Refusal::Unknown)?;
            claim.device_nonce = Some(nonce);
            claim.person_sig = reveal.sig.clone();
            claim.person_signer = reveal.signer.clone();
            claim.person_name = reveal.name.clone();
            Ok(())
        })
    }

    /// Drop `device`'s claim on `offer` if it never revealed its nonce (an
    /// invite offer isn't held by a device that didn't finish).
    fn drop_unrevealed(&self, device: &EndpointId, offer: &str) {
        let me = device.to_string();
        let _ = self.update_claims(|claims| {
            claims.retain(|c| !(c.offer == offer && c.node_id == me && c.device_nonce.is_none()));
            Ok(())
        });
    }

    /// Where a claimed pairing stands now. Approved only once the owner
    /// confirmed this offer for this device and the allow file lists it.
    pub fn progress(
        &self,
        policy: &AllowPolicy,
        device: &EndpointId,
        offer_id: &str,
        gateway_nonce: &[u8; 32],
        expires_at: u64,
        now_secs: u64,
    ) -> Progress {
        let me = device.to_string();
        match self.find_offer(offer_id) {
            None => Progress::Cancelled,
            Some(offer)
                if offer.confirmed.is_none()
                    && offer
                        .rejected
                        .contains(&URL_SAFE_NO_PAD.encode(gateway_nonce)) =>
            {
                Progress::Rejected
            }
            Some(offer) => match offer.confirmed.as_deref() {
                Some(c) if c != me => Progress::Cancelled,
                Some(_) if policy.listed(device) => Progress::Approved,
                // Confirmed but not listed yet (or removed again): wait.
                Some(_) => Progress::Waiting,
                None if now_secs >= expires_at => Progress::Expired,
                None => Progress::Waiting,
            },
        }
    }
}

/// One status line to the device.
fn status_line(status: &str, field: Option<(&str, &str)>) -> Vec<u8> {
    let mut obj = serde_json::json!({ "status": status });
    if let Some((key, value)) = field {
        obj[key] = serde_json::Value::from(value);
    }
    let mut line = obj.to_string().into_bytes();
    line.push(b'\n');
    line
}

fn refused_line(reason: Refusal) -> Vec<u8> {
    status_line("refused", Some(("reason", reason.as_str())))
}

/// One line of at most `max` bytes (without its newline); the last line may
/// end the stream instead. `None` when the stream ends first or errs, or
/// `Err(())` when the line is too long.
async fn read_line<R: AsyncBufRead + Unpin>(
    reader: &mut R,
    max: usize,
) -> Option<Result<Vec<u8>, ()>> {
    let mut buf = Vec::new();
    let read = (&mut *reader)
        .take(max as u64 + 1)
        .read_until(b'\n', &mut buf)
        .await
        .ok()?;
    if read == 0 {
        return None;
    }
    if buf.last() == Some(&b'\n') {
        buf.pop();
    } else if buf.len() > max {
        return Some(Err(()));
    }
    Some(Ok(buf))
}

/// A device that proved it holds an offer and revealed its nonce.
struct Proven {
    offer: String,
    secret: [u8; 32],
    expires_at: u64,
    gateway_nonce: [u8; 32],
    device_nonce: [u8; 32],
}

/// Request, nonce, reveal. `Err(None)`: the device went quiet or away (no
/// answer); `Err(Some(reason))`: refuse it.
async fn handshake(
    send: &mut SendStream,
    recv: RecvStream,
    gateway: &EndpointId,
    device: &EndpointId,
    pairing: &Pairing,
    ticket: u64,
) -> Result<Proven, Option<Refusal>> {
    let mut recv = BufReader::new(recv);
    let line = read_line(&mut recv, MAX_PAIR_REQUEST_BYTES)
        .await
        .ok_or(None)?
        .map_err(|()| Some(Refusal::Wrong))?;
    pairing.mark_sent(ticket);
    let req = PairRequest::parse(&line).ok_or(Some(Refusal::Wrong))?;
    let now = unix_now();
    let (secret, expires_at, kind) = pairing.check(gateway, device, &req, now).map_err(Some)?;
    let gateway_nonce = pairing
        .claim(device, &req, random_nonce(), now)
        .map_err(Some)?;
    // Anyone holding an invite link can get this far: if the device doesn't
    // finish (no reveal, a bad one, or it times out), its claim goes, so it
    // can't keep the offer from whoever really joins.
    let mut unfinished = (kind == OfferKind::Invite).then(|| Unrevealed {
        pairing,
        device: *device,
        offer: req.offer.clone(),
    });
    let nonce = URL_SAFE_NO_PAD.encode(gateway_nonce);
    send.write_all(&status_line("nonce", Some(("nonce", &nonce))))
        .await
        .map_err(|_| None)?;
    let line = read_line(&mut recv, MAX_PAIR_REQUEST_BYTES)
        .await
        .ok_or(None)?
        .map_err(|()| Some(Refusal::Wrong))?;
    let reveal = parse_reveal(&line).ok_or(Some(Refusal::Wrong))?;
    let device_nonce = reveal.nonce;
    if !constant_time_eq(&nonce_commit(&device_nonce), &req.commit) {
        return Err(Some(Refusal::Wrong));
    }
    // A person offer is confirmed by the member's signature, not by digits:
    // without one there is nothing for buzz-host to check.
    // An invite offer also needs the signer (buzz-host reads the relay's
    // member list itself).
    let complete = match kind {
        OfferKind::Link => true,
        OfferKind::Person => reveal.sig.is_some(),
        OfferKind::Invite => reveal.sig.is_some() && reveal.signer.is_some(),
    };
    if !complete {
        return Err(Some(Refusal::Wrong));
    }
    pairing
        .reveal(device, &req.offer, &device_nonce, &reveal)
        .map_err(Some)?;
    if let Some(guard) = unfinished.as_mut() {
        guard.disarm();
    }
    Ok(Proven {
        offer: req.offer,
        secret,
        expires_at,
        gateway_nonce,
        device_nonce,
    })
}

/// Drops an invite claim that never got its reveal when the handshake ends
/// (also when it times out), unless disarmed.
struct Unrevealed<'a> {
    pairing: &'a Pairing,
    device: EndpointId,
    offer: String,
}

impl Unrevealed<'_> {
    fn disarm(&mut self) {
        self.offer.clear();
    }
}

impl Drop for Unrevealed<'_> {
    fn drop(&mut self) {
        if !self.offer.is_empty() {
            self.pairing.drop_unrevealed(&self.device, &self.offer);
        }
    }
}

/// Leaves the unproven pool when the handshake ends.
struct Unproven<'a> {
    pairing: &'a Pairing,
    ticket: u64,
}

impl Drop for Unproven<'_> {
    fn drop(&mut self) {
        self.pairing.leave_unproven(self.ticket);
    }
}

/// Lets go of an offer's waiting slot when the stream ends.
struct Held<'a> {
    pairing: &'a Pairing,
    offer: String,
    ticket: u64,
}

impl Drop for Held<'_> {
    fn drop(&mut self) {
        self.pairing.release(&self.offer, self.ticket);
    }
}

/// Serve one pairing connection: request, nonce exchange and claim within
/// `PAIR_HANDSHAKE_TIMEOUT` (in the shared unproven pool meanwhile),
/// then report until the owner confirms, the offer goes away, it expires, or
/// a newer stream for the same offer takes over.
/// `log(key, line)` writes one (rate-limited) line; the key is the device
/// and what happened, so each step of one pairing gets its line.
pub(crate) async fn serve_pair(
    conn: Connection,
    gateway: EndpointId,
    pairing: &Pairing,
    policy: &AllowPolicy,
    log: impl Fn(String, String),
) {
    let device = conn.remote_id();
    let code = devices::device_code(&device.to_string());
    if !pairing.has_open_offer(unix_now()) {
        conn.close(0u32.into(), Refusal::Unknown.as_str().as_bytes());
        return;
    }
    let Some(ticket) = pairing.admit(&conn) else {
        conn.close(0u32.into(), Refusal::Busy.as_str().as_bytes());
        return;
    };
    let unproven = Unproven { pairing, ticket };
    let deadline = tokio::time::Instant::now() + PAIR_HANDSHAKE_TIMEOUT;
    let Ok(Ok((mut send, recv))) = tokio::time::timeout_at(deadline, conn.accept_bi()).await else {
        let _ = pairing.take_failure(Instant::now());
        conn.close(0u32.into(), b"no request");
        return;
    };
    let result = tokio::time::timeout_at(
        deadline,
        handshake(&mut send, recv, &gateway, &device, pairing, ticket),
    )
    .await
    .unwrap_or(Err(None));
    drop(unproven);
    let proven = match result {
        Ok(proven) => proven,
        Err(reason) => {
            // Only failures spend the budget; past it they get no answer.
            if !pairing.take_failure(Instant::now()) {
                conn.close(0u32.into(), b"busy");
                return;
            }
            let Some(reason) = reason else {
                conn.close(0u32.into(), b"no request");
                return;
            };
            log(
                format!("{device} {}", reason.as_str()),
                format!(
                    "buzz-host-iroh: pairing refused for device {code} ({})",
                    reason.as_str()
                ),
            );
            let _ = send.write_all(&refused_line(reason)).await;
            let _ = send.finish();
            let _ = tokio::time::timeout(Duration::from_secs(2), conn.closed()).await;
            return;
        }
    };
    log(
        format!("{device} claimed"),
        format!(
            "buzz-host-iroh: pairing claimed by device {code}; waiting for the owner to confirm"
        ),
    );
    let held = Held {
        pairing,
        ticket: pairing.hold(&proven.offer),
        offer: proven.offer.clone(),
    };
    if send.write_all(&status_line("waiting", None)).await.is_err() {
        return;
    }
    let deadline = tokio::time::Instant::now() + MAX_PAIR_WAIT;
    let mut tick = tokio::time::interval(PAIR_POLL_INTERVAL);
    tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    let outcome = loop {
        tokio::select! {
            _ = conn.closed() => return,
            _ = tick.tick() => {}
        }
        if !pairing.holds(&held.offer, held.ticket) {
            // The same device dialed again; that stream reports now.
            conn.close(0u32.into(), b"replaced");
            return;
        }
        let progress = pairing.progress(
            policy,
            &device,
            &proven.offer,
            &proven.gateway_nonce,
            proven.expires_at,
            unix_now(),
        );
        if progress != Progress::Waiting {
            break progress;
        }
        if tokio::time::Instant::now() >= deadline {
            break Progress::Expired;
        }
    };
    let line = match outcome {
        Progress::Approved => {
            let mac = URL_SAFE_NO_PAD.encode(approval_mac(
                &proven.secret,
                &gateway,
                &device,
                &proven.gateway_nonce,
                &proven.device_nonce,
            ));
            status_line("approved", Some(("mac", &mac)))
        }
        Progress::Cancelled => status_line("refused", Some(("reason", "cancelled"))),
        Progress::Rejected => refused_line(Refusal::Wrong),
        Progress::Expired | Progress::Waiting => {
            status_line("refused", Some(("reason", "expired")))
        }
    };
    log(
        format!("{device} end"),
        format!(
            "buzz-host-iroh: pairing {} for device {code}",
            match outcome {
                Progress::Approved => "approved",
                Progress::Cancelled => "cancelled",
                Progress::Rejected => "turned down",
                Progress::Expired | Progress::Waiting => "expired",
            }
        ),
    );
    let _ = send.write_all(&line).await;
    let _ = send.finish();
    let _ = tokio::time::timeout(Duration::from_secs(5), conn.closed()).await;
}

#[cfg(test)]
mod tests {
    use super::*;
    use iroh::SecretKey;

    fn hex(bytes: &[u8]) -> String {
        bytes.iter().map(|b| format!("{b:02x}")).collect()
    }

    #[test]
    fn hmac_matches_rfc_4231_case_2() {
        let mac = hmac_sha256(b"Jefe", &[b"what do ya want ", b"for nothing?"]);
        assert_eq!(
            hex(&mac),
            "5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843"
        );
    }

    /// The same vectors are checked by buzz-host (server/gateway-pairing.test.mjs)
    /// and buzz-app, so all three derive the same id, proof, commitment, code
    /// and approval MAC.
    #[test]
    fn known_vectors() {
        let secret = [7u8; 32];
        let gateway = SecretKey::from_bytes(&[1u8; 32]).public();
        let device = SecretKey::from_bytes(&[2u8; 32]).public();
        let gateway_nonce = [4u8; 32];
        let device_nonce = [5u8; 32];
        assert_eq!(
            gateway.to_string(),
            "8a88e3dd7409f195fd52db2d3cba5d72ca6709bf1d94121bf3748801b40f6f5c"
        );
        assert_eq!(
            device.to_string(),
            "8139770ea87d175f56a35466c34c7ecccb8d8a91b4ee37a25df60f5b8fc9b394"
        );
        assert_eq!(offer_id(&secret), "38de6d2888e4df6b");
        assert_eq!(
            URL_SAFE_NO_PAD.encode(pair_proof(&secret, &gateway, &device)),
            "2HwHREUZQasTaxBZahZ-iFvmXO6qIG_NFNryVIiPWvc"
        );
        assert_eq!(
            URL_SAFE_NO_PAD.encode(nonce_commit(&device_nonce)),
            "8zEDP-SoEdHp3_fJaOhxYAh6LCDJxIzXiTcdf7zTQVk"
        );
        assert_eq!(
            verification_code(&secret, &gateway, &device, &gateway_nonce, &device_nonce),
            "917783"
        );
        assert_eq!(
            URL_SAFE_NO_PAD.encode(approval_mac(
                &secret,
                &gateway,
                &device,
                &gateway_nonce,
                &device_nonce
            )),
            "-rYTxcBJd8xcEQsRxrnU8mYxRwIPloS8uM6v2wfQgeo"
        );
    }

    /// Someone who holds the link and sits in the middle can grind node ids
    /// freely, but the code also depends on the other side's fresh nonce,
    /// which they only learn after committing: the gateway's digits for a
    /// second key are independent of what the device shows.
    #[test]
    fn ground_keys_cannot_reproduce_the_code() {
        let secret = [9u8; 32];
        let gateway = SecretKey::generate().public();
        let mitm = SecretKey::generate().public();
        let device = SecretKey::generate().public();
        // The device talks to the middleman: its code uses the middleman's
        // nonce and the device's own, revealed only after the middleman's.
        let shown = verification_code(&secret, &mitm, &device, &[1u8; 32], &random_nonce());
        assert_eq!(shown.len(), 6);
        assert!(shown.bytes().all(|b| b.is_ascii_digit()));
        // Grinding keys against the real gateway: without the nonces the
        // old code could be hit in about a million tries. Now each try
        // needs a fresh claim (the offer takes one) and a gateway nonce
        // chosen after the commitment, so the hit rate stays one in a million.
        let mut hits = 0;
        for _ in 0..2000 {
            let key = SecretKey::generate().public();
            let code = verification_code(&secret, &gateway, &key, &random_nonce(), &[2u8; 32]);
            if code == shown {
                hits += 1;
            }
        }
        assert!(hits <= 1, "{hits} hits in 2000 tries");
        // And the derivation still moves with every input.
        let (gn, dn) = ([3u8; 32], [4u8; 32]);
        let code = verification_code(&secret, &gateway, &device, &gn, &dn);
        assert_ne!(code, verification_code(&secret, &mitm, &device, &gn, &dn));
        assert_ne!(code, verification_code(&secret, &gateway, &mitm, &gn, &dn));
        assert_ne!(
            code,
            verification_code(&secret, &gateway, &device, &dn, &dn)
        );
        assert_ne!(
            code,
            verification_code(&secret, &gateway, &device, &gn, &gn)
        );
    }

    #[test]
    fn requests_are_bounded_and_strict() {
        let proof = URL_SAFE_NO_PAD.encode([3u8; 32]);
        let commit = URL_SAFE_NO_PAD.encode([6u8; 32]);
        let ok = format!(
            r#"{{"offer":"DE2B0F7E1D0A5F4E","proof":"{proof}","commit":"{commit}","description":"Phone\u202e — iOS","app":"1.0.20"}}"#
        );
        let req = PairRequest::parse(ok.as_bytes()).expect("parses");
        assert_eq!(req.offer, "de2b0f7e1d0a5f4e");
        assert_eq!(req.proof, [3u8; 32]);
        assert_eq!(req.commit, [6u8; 32]);
        assert_eq!(req.description.as_deref(), Some("Phone — iOS"));
        assert_eq!(req.app.as_deref(), Some("1.0.20"));
        assert!(PairRequest::parse(br#"{"offer":"short","proof":"x","commit":"x"}"#).is_none());
        // A request without a commitment is refused.
        let no_commit = format!(r#"{{"offer":"de2b0f7e1d0a5f4e","proof":"{proof}"}}"#);
        assert!(PairRequest::parse(no_commit.as_bytes()).is_none());
        let short_proof = format!(
            r#"{{"offer":"de2b0f7e1d0a5f4e","proof":"{}","commit":"{commit}"}}"#,
            URL_SAFE_NO_PAD.encode([1u8; 16])
        );
        assert!(PairRequest::parse(short_proof.as_bytes()).is_none());
        let big = format!(
            r#"{{"offer":"de2b0f7e1d0a5f4e","proof":"{proof}","commit":"{commit}","description":"{}"}}"#,
            "a".repeat(2000)
        );
        assert!(PairRequest::parse(big.as_bytes()).is_none());
        assert_eq!(
            parse_reveal(format!(r#"{{"reveal":"{commit}"}}"#).as_bytes()),
            Some(Reveal {
                nonce: [6u8; 32],
                ..Reveal::default()
            })
        );
        assert_eq!(parse_reveal(br#"{"reveal":"short"}"#), None);
        let sig = "AB".repeat(64);
        assert_eq!(
            parse_reveal(format!(r#"{{"reveal":"{commit}","sig":"{sig}"}}"#).as_bytes())
                .and_then(|r| r.sig),
            Some("ab".repeat(64))
        );
        // A signature of the wrong shape refuses the reveal.
        assert_eq!(
            parse_reveal(format!(r#"{{"reveal":"{commit}","sig":"abcd"}}"#).as_bytes()),
            None
        );
        // An invite reveal: the signer and a name (anything else is ignored).
        let signer = "CD".repeat(32);
        let invite = parse_reveal(
            format!(
                r#"{{"reveal":"{commit}","sig":"{sig}","signer":"{signer}","member":{{"kind":13534}},"name":" Alex "}}"#
            )
            .as_bytes(),
        )
        .expect("invite reveal");
        assert_eq!(invite.signer, Some("cd".repeat(32)));
        assert_eq!(invite.name.as_deref(), Some("Alex"));
        // A signer of the wrong shape refuses it.
        assert_eq!(
            parse_reveal(format!(r#"{{"reveal":"{commit}","signer":"abcd"}}"#).as_bytes()),
            None
        );
    }

    #[test]
    fn only_failures_spend_the_budget_and_it_refills() {
        let dir = std::env::temp_dir();
        let pairing = Pairing::new(&dir.join("allow"));
        let start = Instant::now();
        for _ in 0..MAX_PAIR_FAILURES_PER_WINDOW {
            assert!(pairing.take_failure(start));
        }
        assert!(!pairing.take_failure(start + Duration::from_secs(30)));
        assert!(pairing.take_failure(start + Duration::from_secs(61)));
    }

    #[test]
    fn a_newer_stream_takes_over_an_offers_slot() {
        let pairing = Pairing::new(&std::env::temp_dir().join("allow"));
        let first = pairing.hold("aaaaaaaaaaaaaaaa");
        assert!(pairing.holds("aaaaaaaaaaaaaaaa", first));
        let second = pairing.hold("aaaaaaaaaaaaaaaa");
        assert!(!pairing.holds("aaaaaaaaaaaaaaaa", first));
        assert!(pairing.holds("aaaaaaaaaaaaaaaa", second));
        // The old stream letting go doesn't free the new one's slot.
        pairing.release("aaaaaaaaaaaaaaaa", first);
        assert!(pairing.holds("aaaaaaaaaaaaaaaa", second));
    }
}
