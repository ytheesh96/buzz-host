//! Device pairing (`PAIR_ALPN`, docs/iroh-gateway.md "Pairing a device").
//!
//! The owner's app asks buzz-host for a pairing offer: a one-time 32-byte
//! secret with a 10-minute expiry, written to `pair-offers.json` next to the
//! allow file (only buzz-host writes it). The secret travels to the new device
//! in a link or QR code. The device dials the gateway on `PAIR_ALPN`, before
//! any allowlist check (so pairing works in enforce mode), and proves it holds
//! the secret with an HMAC bound to both node ids. The gateway records the
//! claim in `pair-claims.json` (only the gateway writes it) and keeps the
//! stream open. Both screens show the same verification code, derived from
//! the secret and both node ids: someone in the middle (a forged gateway
//! address, or a leaked link used from another device) ends up with
//! different digits. When the owner taps "Codes match", buzz-host writes the
//! allow file entry and marks the offer used; the gateway sees the entry and
//! tells the device it is in. Nothing here ever writes the allow file.

use std::{
    fs,
    path::{Path, PathBuf},
    sync::Mutex as StdMutex,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
use iroh::{endpoint::Connection, EndpointId};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::devices::{self, AllowPolicy};

/// ALPN of a device pairing: one bi-stream, a JSON request from the device,
/// then newline-separated JSON status lines from the gateway.
pub const PAIR_ALPN: &[u8] = b"buzz-gateway/pair/1";
/// buzz-host's offers, next to the allow file.
pub const OFFERS_FILE_NAME: &str = "pair-offers.json";
/// The gateway's claims, next to the allow file.
pub const CLAIMS_FILE_NAME: &str = "pair-claims.json";
/// Largest pairing request read.
pub const MAX_PAIR_REQUEST_BYTES: usize = 1024;
/// How long the device has to send its request.
pub const PAIR_REQUEST_TIMEOUT: Duration = Duration::from_secs(5);
/// How often a waiting pairing re-reads the allow and offers files.
pub const PAIR_POLL_INTERVAL: Duration = Duration::from_secs(1);
/// Longest a pairing stream stays open (an offer lives 10 minutes).
pub const MAX_PAIR_WAIT: Duration = Duration::from_secs(11 * 60);
/// Pairings served at once; more are told "busy".
pub const MAX_CONCURRENT_PAIRS: usize = 4;
/// Pairing attempts accepted per minute across all callers; more are "busy".
pub const MAX_PAIR_ATTEMPTS_PER_WINDOW: u32 = 20;
const ATTEMPT_WINDOW: Duration = Duration::from_secs(60);
const CODE_DIGITS: u32 = 6;

const PROOF_LABEL: &[u8] = b"buzz-gateway/pair/1 proof\0";
const CODE_LABEL: &[u8] = b"buzz-gateway/pair/1 code\0";
const OFFER_ID_LABEL: &[u8] = b"buzz-gateway/pair/1 offer\0";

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

/// The 6-digit code both screens show.
pub fn verification_code(secret: &[u8; 32], gateway: &EndpointId, device: &EndpointId) -> String {
    let mac = hmac_sha256(secret, &[CODE_LABEL, gateway.as_bytes(), device.as_bytes()]);
    let mut first = [0u8; 8];
    first.copy_from_slice(&mac[..8]);
    let n = u64::from_be_bytes(first) % 10u64.pow(CODE_DIGITS);
    format!("{n:0width$}", width = CODE_DIGITS as usize)
}

fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    a.len() == b.len() && a.iter().zip(b).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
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
    /// base64url, 32 bytes.
    pub secret: String,
    /// Unix seconds.
    pub expires_at: u64,
    /// The node id the owner confirmed; the offer can't be used again.
    #[serde(default)]
    pub confirmed: Option<String>,
}

impl Offer {
    fn secret_bytes(&self) -> Option<[u8; 32]> {
        let raw = URL_SAFE_NO_PAD
            .decode(self.secret.trim_end_matches('='))
            .ok()?;
        raw.try_into().ok()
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
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub app: Option<String>,
    pub claimed_at: u64,
}

/// What a device sends on its pairing stream.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PairRequest {
    pub offer: String,
    pub proof: [u8; 32],
    pub description: Option<String>,
    pub app: Option<String>,
}

impl PairRequest {
    pub fn parse(bytes: &[u8]) -> Option<Self> {
        #[derive(Deserialize)]
        struct Raw {
            offer: String,
            proof: String,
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
        let text = |v: Option<serde_json::Value>, max| {
            v.and_then(|v| v.as_str().map(|s| devices::clean_display_text(s, max)))
                .filter(|s| !s.is_empty())
        };
        Some(Self {
            offer: raw.offer.to_ascii_lowercase(),
            proof,
            description: text(raw.description, devices::MAX_DESCRIPTION_CHARS),
            app: text(raw.app, devices::MAX_APP_CHARS),
        })
    }
}

/// Why a pairing was turned down (the reason the device sees).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Refusal {
    /// No such offer (never made, cancelled, or long gone).
    Unknown,
    Expired,
    /// Claimed by or confirmed for another device.
    Used,
    /// The proof doesn't match the secret.
    Wrong,
    /// Too many pairings at once, or too many this minute.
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
    Expired,
}

fn unix_now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}

/// Pairing state shared by every connection: file paths, the claims file
/// lock and the attempt budget.
pub struct Pairing {
    offers_file: PathBuf,
    claims_file: PathBuf,
    claims_lock: StdMutex<()>,
    attempts: StdMutex<(Instant, u32)>,
}

impl Pairing {
    /// Offers and claims live next to the allow file.
    pub fn new(allow_file: &Path) -> Self {
        let dir = allow_file.parent().unwrap_or_else(|| Path::new("."));
        Self {
            offers_file: dir.join(OFFERS_FILE_NAME),
            claims_file: dir.join(CLAIMS_FILE_NAME),
            claims_lock: StdMutex::new(()),
            attempts: StdMutex::new((Instant::now(), 0)),
        }
    }

    pub fn claims_file(&self) -> &Path {
        &self.claims_file
    }

    /// Count one attempt; `false` once this minute's budget is spent.
    pub fn take_attempt(&self, now: Instant) -> bool {
        let mut slot = self.attempts.lock().unwrap_or_else(|p| p.into_inner());
        if now.saturating_duration_since(slot.0) >= ATTEMPT_WINDOW {
            *slot = (now, 0);
        }
        if slot.1 >= MAX_PAIR_ATTEMPTS_PER_WINDOW {
            return false;
        }
        slot.1 += 1;
        true
    }

    /// A missing or unreadable offers file has no offers.
    fn read_offers(&self) -> OffersFile {
        fs::read(&self.offers_file)
            .ok()
            .and_then(|bytes| serde_json::from_slice(&bytes).ok())
            .unwrap_or_default()
    }

    fn find_offer(&self, id: &str) -> Option<(Offer, [u8; 32])> {
        self.read_offers().offers.into_iter().find_map(|offer| {
            let secret = offer.secret_bytes()?;
            constant_time_eq(offer_id(&secret).as_bytes(), id.as_bytes()).then_some((offer, secret))
        })
    }

    pub fn read_claims(&self) -> ClaimsFile {
        fs::read(&self.claims_file)
            .ok()
            .and_then(|bytes| serde_json::from_slice(&bytes).ok())
            .unwrap_or_default()
    }

    /// Check a request and record the claim. Returns the offer's expiry.
    pub fn claim(
        &self,
        gateway: &EndpointId,
        device: &EndpointId,
        req: &PairRequest,
        now_secs: u64,
    ) -> Result<u64, Refusal> {
        let (offer, secret) = self.find_offer(&req.offer).ok_or(Refusal::Unknown)?;
        let me = device.to_string();
        if offer.confirmed.as_deref().is_some_and(|c| c != me) {
            return Err(Refusal::Used);
        }
        if now_secs >= offer.expires_at {
            return Err(Refusal::Expired);
        }
        if !constant_time_eq(&pair_proof(&secret, gateway, device), &req.proof) {
            return Err(Refusal::Wrong);
        }
        let _guard = self.claims_lock.lock().unwrap_or_else(|p| p.into_inner());
        let live: Vec<String> = self
            .read_offers()
            .offers
            .iter()
            .filter_map(|o| o.secret_bytes().map(|s| offer_id(&s)))
            .collect();
        let mut book = self.read_claims();
        // Claims of offers buzz-host dropped go with them.
        book.claims.retain(|c| live.contains(&c.offer));
        if let Some(existing) = book.claims.iter_mut().find(|c| c.offer == req.offer) {
            if existing.node_id != me {
                return Err(Refusal::Used);
            }
            existing.description = req.description.clone();
            existing.app = req.app.clone();
        } else {
            book.claims.push(Claim {
                offer: req.offer.clone(),
                node_id: me,
                description: req.description.clone(),
                app: req.app.clone(),
                claimed_at: now_secs,
            });
        }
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
        Ok(offer.expires_at)
    }

    /// Where a claimed pairing stands now.
    pub fn progress(
        &self,
        policy: &AllowPolicy,
        device: &EndpointId,
        offer_id: &str,
        expires_at: u64,
        now_secs: u64,
    ) -> Progress {
        if policy.listed(device) {
            return Progress::Approved;
        }
        match self.find_offer(offer_id) {
            None => Progress::Cancelled,
            Some((offer, _))
                if offer
                    .confirmed
                    .as_deref()
                    .is_some_and(|c| c != device.to_string()) =>
            {
                Progress::Cancelled
            }
            Some(_) if now_secs >= expires_at => Progress::Expired,
            Some(_) => Progress::Waiting,
        }
    }
}

/// One status line to the device.
fn status_line(status: &str, reason: Option<&str>) -> Vec<u8> {
    let mut obj = serde_json::json!({ "status": status });
    if let Some(reason) = reason {
        obj["reason"] = serde_json::Value::from(reason);
    }
    let mut line = obj.to_string().into_bytes();
    line.push(b'\n');
    line
}

/// Serve one pairing connection: read the request, check and record it, then
/// report until the owner confirms, the offer goes away, or it expires.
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
    let Ok(Some((mut send, request))) = tokio::time::timeout(PAIR_REQUEST_TIMEOUT, async {
        let (send, mut recv) = conn.accept_bi().await.ok()?;
        let bytes = recv.read_to_end(MAX_PAIR_REQUEST_BYTES).await.ok()?;
        Some((send, bytes))
    })
    .await
    else {
        conn.close(0u32.into(), b"no request");
        return;
    };
    let claimed = if !pairing.take_attempt(Instant::now()) {
        Err(Refusal::Busy)
    } else {
        match PairRequest::parse(&request) {
            None => Err(Refusal::Wrong),
            Some(req) => pairing
                .claim(&gateway, &device, &req, unix_now())
                .map(|expires_at| (expires_at, req.offer)),
        }
    };
    let (expires_at, offer) = match claimed {
        Ok(claimed) => {
            log(
                format!("{device} claimed"),
                format!("buzz-host-iroh: pairing claimed by device {code}; waiting for the owner to confirm"),
            );
            claimed
        }
        Err(reason) => {
            log(
                format!("{device} {}", reason.as_str()),
                format!(
                    "buzz-host-iroh: pairing refused for device {code} ({})",
                    reason.as_str()
                ),
            );
            let _ = send
                .write_all(&status_line("refused", Some(reason.as_str())))
                .await;
            let _ = send.finish();
            let _ = tokio::time::timeout(Duration::from_secs(2), conn.closed()).await;
            return;
        }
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
        let progress = pairing.progress(policy, &device, &offer, expires_at, unix_now());
        if progress != Progress::Waiting {
            break progress;
        }
        if tokio::time::Instant::now() >= deadline {
            break Progress::Expired;
        }
    };
    let (status, reason) = match outcome {
        Progress::Approved => ("approved", None),
        Progress::Cancelled => ("refused", Some("cancelled")),
        Progress::Expired | Progress::Waiting => ("refused", Some("expired")),
    };
    log(
        format!("{device} end"),
        format!(
            "buzz-host-iroh: pairing {} for device {code}",
            if outcome == Progress::Approved {
                "approved"
            } else {
                reason.unwrap_or("ended")
            }
        ),
    );
    let _ = send.write_all(&status_line(status, reason)).await;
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
    /// and buzz-app, so all three derive the same id, proof and code.
    #[test]
    fn known_vectors() {
        let secret = [7u8; 32];
        let gateway = SecretKey::from_bytes(&[1u8; 32]).public();
        let device = SecretKey::from_bytes(&[2u8; 32]).public();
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
        assert_eq!(verification_code(&secret, &gateway, &device), "532231");
    }

    #[test]
    fn digits_differ_for_another_gateway_or_device() {
        let secret = [9u8; 32];
        let gateway = SecretKey::generate().public();
        let device = SecretKey::generate().public();
        let mitm = SecretKey::generate().public();
        let code = verification_code(&secret, &gateway, &device);
        assert_eq!(code.len(), 6);
        assert!(code.bytes().all(|b| b.is_ascii_digit()));
        // A forged gateway address in the link: the device's digits change.
        assert_ne!(code, verification_code(&secret, &mitm, &device));
        // A leaked link used from another device: the owner's digits change.
        assert_ne!(code, verification_code(&secret, &gateway, &mitm));
        assert_ne!(
            pair_proof(&secret, &gateway, &device),
            pair_proof(&secret, &gateway, &mitm)
        );
    }

    #[test]
    fn requests_are_bounded_and_strict() {
        let proof = URL_SAFE_NO_PAD.encode([3u8; 32]);
        let ok = format!(
            r#"{{"offer":"DE2B0F7E1D0A5F4E","proof":"{proof}","description":"Phone\u202e — iOS","app":"1.0.20"}}"#
        );
        let req = PairRequest::parse(ok.as_bytes()).expect("parses");
        assert_eq!(req.offer, "de2b0f7e1d0a5f4e");
        assert_eq!(req.proof, [3u8; 32]);
        assert_eq!(req.description.as_deref(), Some("Phone — iOS"));
        assert_eq!(req.app.as_deref(), Some("1.0.20"));
        assert!(PairRequest::parse(br#"{"offer":"short","proof":"x"}"#).is_none());
        let short_proof = format!(
            r#"{{"offer":"de2b0f7e1d0a5f4e","proof":"{}"}}"#,
            URL_SAFE_NO_PAD.encode([1u8; 16])
        );
        assert!(PairRequest::parse(short_proof.as_bytes()).is_none());
        let big = format!(
            r#"{{"offer":"de2b0f7e1d0a5f4e","proof":"{proof}","description":"{}"}}"#,
            "a".repeat(2000)
        );
        assert!(PairRequest::parse(big.as_bytes()).is_none());
    }

    #[test]
    fn attempts_are_capped_per_minute() {
        let dir = std::env::temp_dir();
        let pairing = Pairing::new(&dir.join("allow"));
        let start = Instant::now();
        for _ in 0..MAX_PAIR_ATTEMPTS_PER_WINDOW {
            assert!(pairing.take_attempt(start));
        }
        assert!(!pairing.take_attempt(start + Duration::from_secs(30)));
        assert!(pairing.take_attempt(start + Duration::from_secs(61)));
    }
}
