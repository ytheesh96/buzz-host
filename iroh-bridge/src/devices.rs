//! The gateway's approved-devices policy: the allowlist (`--allow-file`) in
//! `enforce` or `log` mode, and the device book (`--pending-file`).
//!
//! `enforce` refuses every node id that isn't in the allow file. `log` admits
//! everyone but logs `would refuse <id>`, so the owner can see who would be
//! cut off before turning enforcement on. Both modes record unknown node ids
//! in the pending file (`buzz-host devices pending` reads it), and the last
//! time each approved id connected. The book is bounded (`MAX_PENDING`,
//! `MAX_SEEN`), stores no IP addresses, and is rewritten atomically at most
//! once per id per `BOOK_WRITE_INTERVAL` and `MAX_WRITES_PER_WINDOW` times per
//! window overall; the log lines follow the same schedule. Node ids are free,
//! so the overall cap is what stops a caller minting a new one per connection
//! from flooding the disk or the log.
//!
//! Pending ids not seen for `PENDING_EXPIRY` are dropped. When the list is
//! full, the id just seen is never the one dropped (otherwise a new device
//! could never get on to retry its way up), and the rest go in this order:
//!
//! 1. Stale ids (not seen for `STALE_AFTER`), the longest unseen first. A
//!    device that is still trying to connect is never stale, so a list full
//!    of old one-burst ids makes room for every device that is retrying now.
//! 2. Recently seen ids: one seen in more than `SPREAD_MINUTES` distinct
//!    minutes outlives any one-burst id; within each group the one seen in
//!    the fewest distinct minutes (counted up to `MINUTES_RANK_CAP`), then
//!    the newest first sighting, then the latest to arrive goes first. Fresh
//!    ids are free, so among equals the one that has waited longest stays,
//!    and a flood of fresh ids (even within the same second) can't push out
//!    a device that is waiting and retrying.
//!
//! The raw attempt count (`refused`) is never used: a caller controls it, and
//! can raise it as fast as it likes. Among recent ids, reconnecting can't
//! refresh an entry's place either. This makes it hard, not impossible, to
//! push a real device off the list: a flooder that keeps many ids retrying
//! for as many minutes ties with it, and a device that stops retrying for
//! `STALE_AFTER` can be pushed out by any newcomer. Approving by full node id
//! (which the device's app can copy) doesn't depend on the list at all.

use std::{
    cmp::Reverse,
    collections::HashMap,
    fs,
    path::{Path, PathBuf},
    sync::Mutex as StdMutex,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

use anyhow::{anyhow, bail, Context, Result};
use iroh::EndpointId;
use serde::{Deserialize, Serialize};

/// Pending (unknown) devices kept (see the module docs for which is dropped).
pub const MAX_PENDING: usize = 64;
/// A pending id seen in more distinct minutes than this outlives every
/// one-burst id when the list is full.
pub const SPREAD_MINUTES: u64 = 2;
/// Distinct minutes count toward a pending id's rank only up to this many, so
/// an id kept retrying for hours can't outrank one that tried for ten minutes.
pub const MINUTES_RANK_CAP: u64 = 10;
/// A pending id not seen for this long goes before any recently seen one when
/// the list is full (oldest last sighting first).
pub const STALE_AFTER: Duration = Duration::from_secs(15 * 60);
/// A pending id not seen for this long is dropped.
pub const PENDING_EXPIRY: Duration = Duration::from_secs(7 * 24 * 60 * 60);
/// Approved devices whose last-seen time is kept.
pub const MAX_SEEN: usize = 256;
/// At most one book write (and one log line) per node id per this window.
pub const BOOK_WRITE_INTERVAL: Duration = Duration::from_secs(60);
/// At most this many book writes (and log lines) per window, all ids together.
pub const MAX_WRITES_PER_WINDOW: u32 = 20;
/// Writes a hello (a new or changed description) may cause per
/// `BOOK_WRITE_INTERVAL`, on top of and apart from `MAX_WRITES_PER_WINDOW`,
/// so hellos can't use up the budget (or the log lines) of refused and
/// approved connections.
pub const MAX_HELLO_WRITES_PER_WINDOW: u32 = 5;
/// Longest device description kept from a hello, in characters.
pub const MAX_DESCRIPTION_CHARS: usize = 64;
/// Longest app version kept from a hello, in characters.
pub const MAX_APP_CHARS: usize = 32;
/// Largest hello accepted, in bytes (anything longer is ignored).
pub const MAX_HELLO_BYTES: usize = 1024;
/// File name of the default pending file, next to the allow file.
pub const DEFAULT_PENDING_FILE_NAME: &str = "pending.json";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum AllowMode {
    /// Refuse every node id that isn't in the allow file (the default).
    #[default]
    Enforce,
    /// Admit everyone; log and record the ones enforce would refuse.
    Log,
}

impl AllowMode {
    pub fn parse(raw: &str) -> Result<Self> {
        match raw {
            "enforce" => Ok(Self::Enforce),
            "log" => Ok(Self::Log),
            other => bail!("--allow-mode must be log or enforce, got {other:?}"),
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Enforce => "enforce",
            Self::Log => "log",
        }
    }
}

/// `pending.json` next to `allow_file`.
pub fn default_pending_file(allow_file: &Path) -> PathBuf {
    allow_file.with_file_name(DEFAULT_PENDING_FILE_NAME)
}

/// Approved node ids with the comment of their line (the label, if any).
pub fn parse_allowlist_entries(text: &str) -> Result<HashMap<EndpointId, String>> {
    let mut ids = HashMap::new();
    for (n, line) in text.lines().enumerate() {
        let (entry, comment) = line.split_once('#').unwrap_or((line, ""));
        let entry = entry.trim();
        if entry.is_empty() {
            continue;
        }
        let id = entry
            .parse::<EndpointId>()
            .map_err(|e| anyhow!("line {}: {entry:?} is not a node id: {e}", n + 1))?;
        ids.insert(id, comment.trim().to_string());
    }
    Ok(ids)
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PendingDevice {
    pub node_id: String,
    /// Unix seconds.
    pub first_seen: u64,
    pub last_seen: u64,
    /// Connections refused (or, in log mode, that would have been).
    pub refused: u64,
    /// Distinct minutes (unix minute numbers) it was seen in, counted as it
    /// moves on; 0 in books written before this was kept, read as 1.
    #[serde(default)]
    pub minutes: u64,
    /// What the device said it is in its hello (`HELLO_ALPN`), such as
    /// "Work laptop — macOS": display text only, cleaned and clamped
    /// (`DeviceHello`), never used to decide anything. Older apps send none.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    /// The app version from the same hello.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub app: Option<String>,
    /// Arrival order in this process (not stored): the last tie-break when
    /// the list is full, so the latest arrival goes first, deterministically.
    #[serde(skip)]
    seq: u64,
}

/// What `pending.json` holds.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BookFile {
    #[serde(default)]
    pub version: u32,
    /// `log` or `enforce`, as of the last write.
    #[serde(default)]
    pub mode: String,
    #[serde(default)]
    pub updated_at: u64,
    /// Unknown node ids, most recently seen first.
    #[serde(default)]
    pub pending: Vec<PendingDevice>,
    /// Approved node id -> last connection (unix seconds).
    #[serde(default)]
    pub seen: HashMap<String, u64>,
}

/// The in-memory book behind `pending.json`. Pure: the caller passes the
/// clocks, so tests can drive it.
#[derive(Debug, Default)]
pub struct DeviceBook {
    file: BookFile,
    last_write: HashMap<String, Instant>,
    window_start: Option<Instant>,
    writes_in_window: u32,
    /// Ids whose description changed within the hello window: at most one
    /// change per id per window.
    last_hello: HashMap<String, Instant>,
    hello_window_start: Option<Instant>,
    hello_writes_in_window: u32,
    /// `seq` for the next new pending id.
    next_seq: u64,
}

impl DeviceBook {
    /// The book from `file`, as of `now_secs` (unix seconds): expired pending
    /// ids are dropped.
    pub fn from_file(file: BookFile, now_secs: u64) -> Self {
        let mut book = Self {
            file,
            ..Self::default()
        };
        // Arrival order for a loaded list: by first sighting.
        let mut order: Vec<usize> = (0..book.file.pending.len()).collect();
        order.sort_by_key(|&i| book.file.pending[i].first_seen);
        for i in order {
            book.file.pending[i].seq = book.next_seq;
            book.next_seq += 1;
        }
        book.trim(None, now_secs);
        book
    }

    pub fn snapshot(&self) -> &BookFile {
        &self.file
    }

    /// Whether to write (and log) now: once per id per window, and at most
    /// `MAX_WRITES_PER_WINDOW` times per window overall. A change that isn't
    /// written now goes out with the next write (each write is the whole book).
    fn due(&mut self, id: &str, now: Instant) -> bool {
        if self
            .last_write
            .get(id)
            .is_some_and(|at| now.saturating_duration_since(*at) < BOOK_WRITE_INTERVAL)
        {
            return false;
        }
        self.due_overall(id, now)
    }

    /// `due` without the per-id window: only the overall cap.
    fn due_overall(&mut self, id: &str, now: Instant) -> bool {
        if self
            .window_start
            .is_none_or(|start| now.saturating_duration_since(start) >= BOOK_WRITE_INTERVAL)
        {
            self.window_start = Some(now);
            self.writes_in_window = 0;
            // Only ids written within the window still matter; with the cap
            // above that's at most MAX_WRITES_PER_WINDOW of them.
            self.last_write
                .retain(|_, at| now.saturating_duration_since(*at) < BOOK_WRITE_INTERVAL);
        }
        if self.writes_in_window >= MAX_WRITES_PER_WINDOW {
            return false;
        }
        self.writes_in_window += 1;
        self.last_write.insert(id.to_string(), now);
        true
    }

    /// Whether a hello may change `id`'s description now (one change per id
    /// per window; recorded when it may), and whether that change may be
    /// written now (`MAX_HELLO_WRITES_PER_WINDOW`). Leaves `last_write` and
    /// the connection budget alone, so the device's next refusal is still
    /// logged and written on time.
    fn hello_change_allowed(&mut self, id: &str, now: Instant) -> Option<bool> {
        if self
            .hello_window_start
            .is_none_or(|start| now.saturating_duration_since(start) >= BOOK_WRITE_INTERVAL)
        {
            self.hello_window_start = Some(now);
            self.hello_writes_in_window = 0;
            self.last_hello
                .retain(|_, at| now.saturating_duration_since(*at) < BOOK_WRITE_INTERVAL);
        }
        if self
            .last_hello
            .get(id)
            .is_some_and(|at| now.saturating_duration_since(*at) < BOOK_WRITE_INTERVAL)
        {
            return None;
        }
        // Pruned each window and capped at the pending list's size, so a flood
        // of fresh ids can't grow it; an id past the cap isn't held to one
        // change, but its writes still count against the hello budget.
        if self.last_hello.len() < MAX_PENDING {
            self.last_hello.insert(id.to_string(), now);
        }
        if self.hello_writes_in_window >= MAX_HELLO_WRITES_PER_WINDOW {
            return Some(false);
        }
        self.hello_writes_in_window += 1;
        Some(true)
    }

    /// Eviction rank of a pending entry at `now_secs`: the lowest goes first
    /// (see the module docs). Never by attempt count, which a caller can pump
    /// in one burst; last-seen time only separates stale ids from recent
    /// ones (and orders the stale), since a caller can refresh it at will.
    fn eviction_rank(p: &PendingDevice, now_secs: u64) -> (u8, u64, Reverse<u64>, Reverse<u64>) {
        if now_secs.saturating_sub(p.last_seen) > STALE_AFTER.as_secs() {
            return (0, p.last_seen, Reverse(p.first_seen), Reverse(p.seq));
        }
        (
            1 + u8::from(p.minutes > SPREAD_MINUTES),
            p.minutes.min(MINUTES_RANK_CAP),
            Reverse(p.first_seen),
            Reverse(p.seq),
        )
    }

    /// Drop expired pending ids, then trim the lists to their caps.
    /// `keep`: the id just noted, never the one dropped (otherwise a new
    /// device could never get onto a full list to retry its way up).
    fn trim(&mut self, keep: Option<&str>, now_secs: u64) {
        let expiry = PENDING_EXPIRY.as_secs();
        self.file.pending.retain(|p| {
            Some(p.node_id.as_str()) == keep || now_secs.saturating_sub(p.last_seen) <= expiry
        });
        while self.file.pending.len() > MAX_PENDING {
            let victim = self
                .file
                .pending
                .iter()
                .enumerate()
                .filter(|(_, p)| Some(p.node_id.as_str()) != keep)
                .min_by_key(|(_, p)| Self::eviction_rank(p, now_secs))
                .map(|(i, _)| i)
                .expect("non-empty");
            self.file.pending.swap_remove(victim);
        }
        self.file.pending.sort_by_key(|p| Reverse(p.last_seen));
        if self.file.seen.len() > MAX_SEEN {
            let mut seen: Vec<(String, u64)> = self.file.seen.drain().collect();
            seen.sort_by_key(|s| Reverse(s.1));
            seen.truncate(MAX_SEEN);
            self.file.seen = seen.into_iter().collect();
        }
    }

    /// An unknown node id connected. Returns whether the book should be
    /// written (and the event logged) now; the count is kept either way.
    pub fn note_unknown(&mut self, id: &str, now_secs: u64, now: Instant) -> bool {
        match self.file.pending.iter_mut().find(|p| p.node_id == id) {
            Some(p) => {
                if now_secs / 60 > p.last_seen / 60 {
                    p.minutes = p.minutes.max(1).saturating_add(1);
                }
                p.last_seen = p.last_seen.max(now_secs);
                p.refused = p.refused.saturating_add(1);
            }
            None => {
                self.file.pending.push(PendingDevice {
                    node_id: id.to_string(),
                    first_seen: now_secs,
                    last_seen: now_secs,
                    refused: 1,
                    minutes: 1,
                    description: None,
                    app: None,
                    seq: self.next_seq,
                });
                self.next_seq += 1;
            }
        }
        self.trim(Some(id), now_secs);
        self.due(id, now)
    }

    /// An unknown node id sent its hello: keep what it says it is on its
    /// pending entry (made here if the hello came before its first refused
    /// connection; no attempt is counted). A hello never moves an existing
    /// entry's last-seen time (that and the distinct-minute count are what a
    /// refused connection records) and never sets its write window, so the
    /// device's next refusal is still counted, written and logged. At most
    /// one change per id per window; a further change in that window is
    /// ignored (the app resends until one lands). Returns whether to write
    /// now: a change is written at once within the hellos' own budget
    /// (`MAX_HELLO_WRITES_PER_WINDOW`), and otherwise goes out with the
    /// next write.
    pub fn note_hello(
        &mut self,
        id: &str,
        hello: &DeviceHello,
        now_secs: u64,
        now: Instant,
    ) -> bool {
        let existing = self.file.pending.iter().position(|p| p.node_id == id);
        if let Some(i) = existing {
            let p = &self.file.pending[i];
            if p.description.as_deref() == Some(hello.description.as_str()) && p.app == hello.app {
                return false;
            }
        }
        let Some(write_now) = self.hello_change_allowed(id, now) else {
            return false;
        };
        match existing {
            Some(i) => {
                let p = &mut self.file.pending[i];
                p.description = Some(hello.description.clone());
                p.app = hello.app.clone();
            }
            None => {
                self.file.pending.push(PendingDevice {
                    node_id: id.to_string(),
                    first_seen: now_secs,
                    last_seen: now_secs,
                    refused: 0,
                    minutes: 1,
                    description: Some(hello.description.clone()),
                    app: hello.app.clone(),
                    seq: self.next_seq,
                });
                self.next_seq += 1;
                self.trim(Some(id), now_secs);
            }
        }
        write_now
    }

    /// An approved node id connected: it leaves the pending list and its
    /// last-seen time is updated. Returns whether to write (and log) now.
    pub fn note_allowed(&mut self, id: &str, now_secs: u64, now: Instant) -> bool {
        let was_pending = self.file.pending.iter().any(|p| p.node_id == id);
        self.file.pending.retain(|p| p.node_id != id);
        self.file.seen.insert(id.to_string(), now_secs);
        self.trim(None, now_secs);
        self.due(id, now) || was_pending
    }

    /// The pending entry for `id`, if any.
    pub fn pending(&self, id: &str) -> Option<&PendingDevice> {
        self.file.pending.iter().find(|p| p.node_id == id)
    }
}

/// `text` as one line of display text: control, line-separator and
/// bidi/format characters become spaces (so a caller can't forge a line or
/// make one name look like another), whitespace runs collapse, and it is cut
/// to `max` characters.
pub fn clean_display_text(text: &str, max: usize) -> String {
    let spaced: String = text
        .chars()
        .map(|ch| if crate::log_unsafe_char(ch) { ' ' } else { ch })
        .collect();
    spaced
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .chars()
        .take(max)
        .collect::<String>()
        .trim_end()
        .to_string()
}

/// What a device says it is, from its hello (`HELLO_ALPN`): a JSON object
/// `{"description": "Work laptop — macOS", "app": "1.0.18"}`. Untrusted
/// display text: cleaned and clamped here, shown to the owner next to the
/// device code, and never used to decide anything (the node id, proven by
/// the handshake, is what gets approved).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DeviceHello {
    pub description: String,
    pub app: Option<String>,
}

impl DeviceHello {
    /// `None` for anything that isn't a hello with a non-empty description.
    pub fn parse(bytes: &[u8]) -> Option<Self> {
        #[derive(Deserialize)]
        struct Wire {
            description: Option<String>,
            app: Option<String>,
        }
        if bytes.len() > MAX_HELLO_BYTES {
            return None;
        }
        let wire: Wire = serde_json::from_slice(bytes).ok()?;
        let description = clean_display_text(&wire.description?, MAX_DESCRIPTION_CHARS);
        if description.is_empty() {
            return None;
        }
        let app = wire
            .app
            .map(|a| clean_display_text(&a, MAX_APP_CHARS))
            .filter(|a| !a.is_empty());
        Some(Self { description, app })
    }
}

/// Read a pending file; a missing or unreadable one is an empty book.
pub fn read_book(path: &Path) -> BookFile {
    fs::read(path)
        .ok()
        .and_then(|bytes| serde_json::from_slice::<BookFile>(&bytes).ok())
        .unwrap_or_default()
}

fn unix_now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}

/// What an open connection should do after re-reading the allow file.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Recheck {
    Allowed,
    /// Enforce mode: close the connection.
    Revoke,
    /// Log mode: the peer isn't (or is no longer) listed, but stays.
    WouldRevoke,
}

/// The allow file, its mode and the device book, shared by every connection.
pub struct AllowPolicy {
    file: PathBuf,
    mode: AllowMode,
    pending_file: PathBuf,
    book: StdMutex<DeviceBook>,
    /// Held while writing the pending file, so writes land in order; the book
    /// lock is held only to copy it, never across the write.
    write_lock: StdMutex<()>,
    /// Last time an unreadable allow file was logged (one line per window).
    error_logged: StdMutex<Option<Instant>>,
}

impl AllowPolicy {
    pub fn new(file: PathBuf, mode: AllowMode, pending_file: Option<PathBuf>) -> Self {
        let pending_file = pending_file.unwrap_or_else(|| default_pending_file(&file));
        let book = DeviceBook::from_file(read_book(&pending_file), unix_now());
        Self {
            file,
            mode,
            pending_file,
            book: StdMutex::new(book),
            write_lock: StdMutex::new(()),
            error_logged: StdMutex::new(None),
        }
    }

    pub fn mode(&self) -> AllowMode {
        self.mode
    }

    pub fn file(&self) -> &Path {
        &self.file
    }

    pub fn pending_file(&self) -> &Path {
        &self.pending_file
    }

    /// The listed id's label (`Some("")` without one), `None` if it isn't
    /// listed. A missing, unreadable or invalid file lists nobody.
    fn lookup(&self, peer: &EndpointId) -> Option<String> {
        match fs::read_to_string(&self.file)
            .with_context(|| format!("read {}", self.file.display()))
            .and_then(|text| parse_allowlist_entries(&text))
        {
            Ok(mut ids) => ids.remove(peer),
            Err(e) => {
                let now = Instant::now();
                let mut last = self.error_logged.lock().unwrap_or_else(|p| p.into_inner());
                if last.is_none_or(|at| now.saturating_duration_since(at) >= BOOK_WRITE_INTERVAL) {
                    *last = Some(now);
                    let effect = match self.mode {
                        AllowMode::Enforce => "refusing every peer",
                        AllowMode::Log => "log-only mode: every peer would be refused",
                    };
                    eprintln!(
                        "buzz-host-iroh: allowlist {}: {e:#}; {effect}",
                        self.file.display()
                    );
                }
                None
            }
        }
    }

    /// Whether the allow file lists `peer` now (a missing or invalid file lists nobody).
    pub fn listed(&self, peer: &EndpointId) -> bool {
        self.lookup(peer).is_some()
    }

    /// Write the whole book. Takes the write lock first and copies the book
    /// under it, so a later write never lands before an earlier one, and
    /// handshakes wait on the book only for the copy, not for the disk.
    fn write_book(&self) {
        let _writing = self.write_lock.lock().unwrap_or_else(|p| p.into_inner());
        let mut file = self
            .book
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .file
            .clone();
        file.version = 1;
        file.mode = self.mode.as_str().to_string();
        file.updated_at = unix_now();
        let result = serde_json::to_vec_pretty(&file)
            .map_err(anyhow::Error::from)
            .and_then(|mut json| {
                json.push(b'\n');
                super::write_atomic(&self.pending_file, &json)
            });
        if let Err(e) = result {
            eprintln!(
                "buzz-host-iroh: write {}: {e:#}",
                self.pending_file.display()
            );
        }
    }

    /// Check a peer whose handshake just finished. `false`: close it.
    pub fn admit(&self, peer: &EndpointId) -> bool {
        let id = peer.to_string();
        let listed = self.lookup(peer);
        let (due, refused) = {
            let mut book = self.book.lock().unwrap_or_else(|p| p.into_inner());
            let due = match listed {
                Some(_) => book.note_allowed(&id, unix_now(), Instant::now()),
                None => book.note_unknown(&id, unix_now(), Instant::now()),
            };
            (due, book.pending(&id).map_or(1, |p| p.refused))
        };
        if due {
            self.write_book();
        }
        match listed {
            Some(label) => {
                if due {
                    let label = if label.is_empty() {
                        String::new()
                    } else {
                        // Owner-written, but a hand-edited file can hold anything.
                        format!(" ({})", crate::log_safe(&label))
                    };
                    eprintln!("buzz-host-iroh: allowed {id}{label}");
                }
                true
            }
            None => {
                if due {
                    let code = device_code(&id);
                    match self.mode {
                        AllowMode::Enforce => eprintln!(
                            "buzz-host-iroh: refused {id} (not in the allowlist; {refused} so far; device code {code})"
                        ),
                        AllowMode::Log => eprintln!(
                            "buzz-host-iroh: would refuse {id} (not in the allowlist; log-only mode, admitted; {refused} so far; device code {code})"
                        ),
                    }
                }
                self.mode == AllowMode::Log
            }
        }
    }

    /// A peer sent its hello. Kept only for a device that isn't approved (the
    /// owner names approved ones); approval never looks at it.
    pub fn describe(&self, peer: &EndpointId, hello: &DeviceHello) {
        if self.lookup(peer).is_some() {
            return;
        }
        let due = self
            .book
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .note_hello(&peer.to_string(), hello, unix_now(), Instant::now());
        if due {
            self.write_book();
        }
    }

    /// Re-check an open connection (each new stream and every recheck tick).
    pub fn recheck(&self, peer: &EndpointId) -> Recheck {
        if self.lookup(peer).is_some() {
            return Recheck::Allowed;
        }
        match self.mode {
            AllowMode::Enforce => Recheck::Revoke,
            AllowMode::Log => Recheck::WouldRevoke,
        }
    }
}

/// The code a device shows its owner: the first 12 characters of its node id
/// in groups of four (`abcd-ef01-2345`), as the Buzz app shows it.
/// `buzz-host devices approve` accepts it (with or without the dashes).
pub fn device_code(node_id: &str) -> String {
    let short = node_id.get(..12).unwrap_or(node_id);
    short
        .as_bytes()
        .chunks(4)
        .map(|c| String::from_utf8_lossy(c).into_owned())
        .collect::<Vec<_>>()
        .join("-")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn id(n: u8) -> String {
        format!("{:02x}", n).repeat(32)
    }

    #[test]
    fn hellos_are_cleaned_clamped_and_optional() {
        let h = DeviceHello::parse(
            r#"{"description":"  Work\u0007 laptop\u2028\u200f— macOS ","app":"1.0.18\n"}"#
                .as_bytes(),
        )
        .unwrap();
        assert_eq!(h.description, "Work laptop — macOS");
        assert_eq!(h.app.as_deref(), Some("1.0.18"));
        let long = format!(
            r#"{{"description":"{}","app":"{}"}}"#,
            "é".repeat(200),
            "9".repeat(100)
        );
        let h = DeviceHello::parse(long.as_bytes()).unwrap();
        assert_eq!(h.description.chars().count(), MAX_DESCRIPTION_CHARS);
        assert_eq!(h.app.unwrap().chars().count(), MAX_APP_CHARS);
        assert_eq!(
            DeviceHello::parse(br#"{"description":"x","app":" "}"#)
                .unwrap()
                .app,
            None
        );
        for bad in [
            &b"nope"[..],
            br#"{"app":"1"}"#,
            br#"{"description":"\u0000 \u202e"}"#,
            br#"[]"#,
        ] {
            assert_eq!(
                DeviceHello::parse(bad),
                None,
                "{}",
                String::from_utf8_lossy(bad)
            );
        }
        let huge = format!(
            r#"{{"description":"x","pad":"{}"}}"#,
            "a".repeat(MAX_HELLO_BYTES)
        );
        assert_eq!(DeviceHello::parse(huge.as_bytes()), None);
    }

    #[test]
    fn a_hello_describes_a_pending_id_without_counting_an_attempt() {
        let mut book = DeviceBook::default();
        let t0 = Instant::now();
        let hello = |d: &str| DeviceHello {
            description: d.into(),
            app: Some("1.0".into()),
        };
        assert!(book.note_unknown(&id(1), 100, t0));
        // Within the id's window, but a new description is written anyway.
        assert!(book.note_hello(&id(1), &hello("Laptop"), 101, t0 + Duration::from_secs(1)));
        let p = book.pending(&id(1)).unwrap();
        assert_eq!((p.description.as_deref(), p.refused), (Some("Laptop"), 1));
        // The hello doesn't move the entry's last sighting.
        assert_eq!(p.last_seen, 100);
        // The same again: nothing to write.
        assert!(!book.note_hello(&id(1), &hello("Laptop"), 102, t0 + Duration::from_secs(2)));
        // A second change in the same window is ignored...
        assert!(!book.note_hello(&id(1), &hello("Other"), 103, t0 + Duration::from_secs(3)));
        assert_eq!(
            book.pending(&id(1)).unwrap().description.as_deref(),
            Some("Laptop")
        );
        // ...and lands in the next one.
        assert!(book.note_hello(
            &id(1),
            &hello("Other"),
            200,
            t0 + Duration::from_secs(1) + BOOK_WRITE_INTERVAL
        ));
        assert_eq!(
            book.pending(&id(1)).unwrap().description.as_deref(),
            Some("Other")
        );
        // A hello before any connection makes the entry with no attempts.
        assert!(book.note_hello(&id(2), &hello("Phone"), 103, t0 + Duration::from_secs(3)));
        assert_eq!(book.pending(&id(2)).unwrap().refused, 0);
        // Approval drops it with its description.
        book.note_allowed(&id(2), 104, t0 + Duration::from_secs(4));
        assert!(book.pending(&id(2)).is_none());
    }

    #[test]
    fn hellos_have_their_own_write_budget() {
        let mut book = DeviceBook::default();
        let t0 = Instant::now();
        let hello = DeviceHello {
            description: "x".into(),
            app: None,
        };
        let writes = (0..(MAX_HELLO_WRITES_PER_WINDOW as u8 + 5))
            .filter(|n| book.note_hello(&id(*n), &hello, 100, t0))
            .count();
        assert_eq!(writes, MAX_HELLO_WRITES_PER_WINDOW as usize);
        // Every description is kept, even past the cap.
        assert!(book
            .pending(&id(MAX_HELLO_WRITES_PER_WINDOW as u8 + 4))
            .is_some());
        // Refused connections keep their whole budget...
        let written = (0..(MAX_WRITES_PER_WINDOW as u8 + 5))
            .filter(|n| book.note_unknown(&id(100 + n), 100, t0))
            .count();
        assert_eq!(written, MAX_WRITES_PER_WINDOW as usize);
        // ...and a device whose hello came first is still written (and so
        // logged) on its first refusal.
        let mut book = DeviceBook::default();
        assert!(book.note_hello(&id(1), &hello, 100, t0));
        assert!(book.note_unknown(&id(1), 100, t0 + Duration::from_secs(1)));
    }

    #[test]
    fn a_hello_does_not_stop_a_new_minute_from_counting() {
        let mut book = DeviceBook::default();
        let t0 = Instant::now();
        let hello = DeviceHello {
            description: "Laptop".into(),
            app: None,
        };
        book.note_unknown(&id(1), 100, t0);
        // A hello early in the next minute, then the refusal in that minute.
        book.note_hello(&id(1), &hello, 121, t0 + Duration::from_secs(21));
        book.note_unknown(&id(1), 122, t0 + Duration::from_secs(22));
        assert_eq!(book.pending(&id(1)).unwrap().minutes, 2);
    }

    #[test]
    fn unknown_ids_are_counted_and_written_once_per_window() {
        let mut book = DeviceBook::default();
        let t0 = Instant::now();
        assert!(book.note_unknown(&id(1), 100, t0), "new id: write");
        assert!(!book.note_unknown(&id(1), 101, t0 + Duration::from_secs(1)));
        assert!(!book.note_unknown(&id(1), 102, t0 + Duration::from_secs(59)));
        let p = book.pending(&id(1)).unwrap();
        assert_eq!((p.first_seen, p.last_seen, p.refused), (100, 102, 3));
        assert!(book.note_unknown(&id(1), 160, t0 + Duration::from_secs(60)));
        assert!(
            book.note_unknown(&id(2), 161, t0 + Duration::from_secs(61)),
            "another id: its own window"
        );
        assert_eq!(book.snapshot().pending[0].node_id, id(2), "newest first");
    }

    #[test]
    fn pending_is_bounded_dropping_the_newest_earlier_one_attempt_id() {
        let mut book = DeviceBook::default();
        let t0 = Instant::now();
        for n in 0..(MAX_PENDING as u8 + 10) {
            book.note_unknown(&id(n), 1000 + u64::from(n), t0);
        }
        let pending = &book.snapshot().pending;
        assert_eq!(pending.len(), MAX_PENDING);
        // The ids that were waiting first all stay; each newcomer pushed out
        // the newcomer before it, and the latest is kept.
        for n in 0..(MAX_PENDING as u8 - 1) {
            assert!(book.pending(&id(n)).is_some(), "id {n} stays");
        }
        assert!(book.pending(&id(MAX_PENDING as u8 - 1)).is_none());
        assert!(book.pending(&id(MAX_PENDING as u8 + 8)).is_none());
        assert!(book.pending(&id(MAX_PENDING as u8 + 9)).is_some());
        assert!(book.last_write.len() <= MAX_PENDING + MAX_SEEN + 1);
    }

    #[test]
    fn writes_are_capped_overall_so_fresh_ids_cannot_flood() {
        let mut book = DeviceBook::default();
        let t0 = Instant::now();
        let written = (0..200u16)
            .filter(|n| book.note_unknown(&format!("{n:04x}").repeat(16), 100, t0))
            .count();
        assert_eq!(written, MAX_WRITES_PER_WINDOW as usize);
        assert!(book.last_write.len() <= MAX_WRITES_PER_WINDOW as usize);
        // The next window writes again.
        assert!(book.note_unknown(&id(1), 200, t0 + BOOK_WRITE_INTERVAL));
    }

    #[test]
    fn a_device_retrying_in_another_minute_outlives_a_flood_of_one_minute_ids() {
        let mut book = DeviceBook::default();
        let t0 = Instant::now();
        book.note_unknown(&id(0xee), 10, t0);
        book.note_unknown(&id(0xee), 70, t0);
        for n in 0..500u16 {
            book.note_unknown(&format!("{n:04x}").repeat(16), 100 + u64::from(n), t0);
        }
        assert_eq!(book.snapshot().pending.len(), MAX_PENDING);
        assert_eq!(book.pending(&id(0xee)).map(|p| p.minutes), Some(2));
    }

    #[test]
    fn hammering_within_a_minute_doesnt_outrank_a_device_seen_as_often() {
        let mut book = DeviceBook::default();
        let t0 = Instant::now();
        // A real device that tries once, then a full list of ids that each
        // hammer the gateway a thousand times within the same minute.
        book.note_unknown(&id(0xee), 90, t0);
        for n in 0..(MAX_PENDING as u16 - 1) {
            let flood = format!("{n:04x}").repeat(16);
            for _ in 0..1000 {
                book.note_unknown(&flood, 100 + u64::from(n), t0);
            }
        }
        assert_eq!(book.snapshot().pending.len(), MAX_PENDING);
        // A newcomer makes room: the attempt counts don't count, so the
        // newest first sighting (a flood id) goes, not the waiting device.
        book.note_unknown(&id(0xf0), 115, t0);
        assert_eq!(book.snapshot().pending.len(), MAX_PENDING);
        assert!(book.pending(&id(0xee)).is_some());
        assert!(book.pending(&id(0xf0)).is_some(), "the newcomer gets on");
        let last = format!("{:04x}", MAX_PENDING - 2).repeat(16);
        assert!(book.pending(&last).is_none(), "a newest flood id went");
    }

    #[test]
    fn a_flood_of_fresh_ids_cant_push_out_a_waiting_device() {
        let mut book = DeviceBook::default();
        let t0 = Instant::now();
        // A device tries once and waits for approval; then thousands of
        // fresh ids arrive, each once, in the same minute (equal rank).
        book.note_unknown(&id(0xee), 100, t0);
        for n in 0..5000u32 {
            book.note_unknown(&format!("{n:08x}").repeat(8), 101, t0);
        }
        assert_eq!(book.snapshot().pending.len(), MAX_PENDING);
        assert!(
            book.pending(&id(0xee)).is_some(),
            "the device is still listed"
        );
        assert!(
            book.pending(&format!("{:08x}", 4999).repeat(8)).is_some(),
            "the id just seen is never the one dropped"
        );
    }

    #[test]
    fn distinct_minutes_rank_only_up_to_the_cap() {
        let mut book = DeviceBook::default();
        let t0 = Instant::now();
        // A device that tried in exactly MINUTES_RANK_CAP distinct minutes
        // (once at the start, then the last few minutes, so it is still
        // recent), and a flooder that keeps every id retrying every minute
        // for far longer, from just after the device's first attempt.
        let span = MINUTES_RANK_CAP * 5;
        let flood = |n: u16| format!("{n:04x}").repeat(16);
        for m in 0..span {
            if m == 0 || m >= span - (MINUTES_RANK_CAP - 1) {
                book.note_unknown(&id(0xee), m * 60, t0);
            }
            for n in 0..(MAX_PENDING as u16 - 1) {
                book.note_unknown(&flood(n), 1 + u64::from(n) + m * 60, t0);
            }
        }
        let dev = book.pending(&id(0xee)).expect("listed").minutes;
        assert_eq!(dev, MINUTES_RANK_CAP);
        assert_eq!(book.pending(&flood(0)).unwrap().minutes, span);
        // A newcomer: among the capped ties, the newest first sighting goes,
        // which is a flood id; the extra minutes don't outrank the device.
        book.note_unknown(&id(0xf0), span * 60 + 70, t0);
        assert!(book.pending(&id(0xee)).is_some());
        let last = format!("{:04x}", MAX_PENDING - 2).repeat(16);
        assert!(book.pending(&last).is_none());
    }

    #[test]
    fn a_device_seen_across_minutes_outlives_a_burst_and_reconnects_dont_refresh() {
        let mut book = DeviceBook::default();
        let t0 = Instant::now();
        // A real device: one attempt in each of three minutes.
        for m in 0..3u64 {
            book.note_unknown(&id(0xee), 600 + m * 60, t0);
        }
        assert_eq!(book.pending(&id(0xee)).map(|p| p.minutes), Some(3));
        // A burst: many attempts within one minute, on many ids.
        for n in 0..(MAX_PENDING as u16 + 20) {
            let burst = format!("{n:04x}").repeat(16);
            for _ in 0..10 {
                book.note_unknown(&burst, 1000, t0);
            }
        }
        assert_eq!(book.snapshot().pending.len(), MAX_PENDING);
        assert!(
            book.pending(&id(0xee)).is_some(),
            "the spread-out device stays"
        );
        // Among ids seen in the same number of minutes, the newest first
        // sighting goes, however recently or often it reconnected.
        let mut book = DeviceBook::default();
        let last = MAX_PENDING as u8 - 1;
        for n in 0..=last {
            book.note_unknown(&id(n), 100 + u64::from(n), t0);
        }
        for _ in 0..50 {
            book.note_unknown(&id(last), 110, t0); // the newest retries a lot (same minute)
        }
        // A new id always gets on (so it can retry); the newest earlier id
        // makes room: its attempt count doesn't help it.
        book.note_unknown(&id(0xf0), 500, t0);
        assert!(book.pending(&id(0xf0)).is_some());
        assert!(book.pending(&id(last)).is_none());
        assert!(book.pending(&id(0)).is_some());
        // The newcomer retries in a later minute: now it outranks the
        // one-minute ids, and the next newcomer displaces the newest of them.
        book.note_unknown(&id(0xf0), 560, t0);
        book.note_unknown(&id(0xf1), 561, t0);
        assert!(book.pending(&id(0xf0)).is_some());
        assert!(book.pending(&id(0xf1)).is_some());
        assert!(book.pending(&id(last - 1)).is_none());
    }

    #[test]
    fn stale_ids_make_room_for_devices_retrying_now() {
        let mut book = DeviceBook::default();
        let t0 = Instant::now();
        // A full list of one-burst ids from long ago.
        for n in 0..(MAX_PENDING as u8) {
            book.note_unknown(&id(n), 1_000 + u64::from(n), t0);
        }
        // Hours later two devices retry once a minute for nine minutes.
        let start = 1_000 + 3 * 60 * 60;
        for m in 0..=9u64 {
            book.note_unknown(&id(0xa0), start + m * 60, t0);
            book.note_unknown(&id(0xb0), start + m * 60 + 1, t0);
            assert!(book.pending(&id(0xa0)).is_some(), "A listed at minute {m}");
            assert!(book.pending(&id(0xb0)).is_some(), "B listed at minute {m}");
        }
        assert_eq!(book.snapshot().pending.len(), MAX_PENDING);
        assert!(book.pending(&id(0xa0)).unwrap().minutes >= 9);
        assert!(book.pending(&id(0xb0)).unwrap().minutes >= 9);
        // The two oldest stale ids made room; the rest of them stay.
        assert!(book.pending(&id(0)).is_none());
        assert!(book.pending(&id(1)).is_none());
        assert!(book.pending(&id(2)).is_some());
        // A third device: the next stale id goes, never A or B.
        book.note_unknown(&id(0xc0), start + 600, t0);
        assert!(book.pending(&id(2)).is_none());
        for dev in [0xa0, 0xb0, 0xc0] {
            assert!(book.pending(&id(dev)).is_some());
        }
    }

    #[test]
    fn a_same_second_flood_of_fresh_ids_cant_push_out_a_waiting_device() {
        // Whole-second ties: the flood arrives in the very second of the
        // device's first attempt (same first and last sighting, one minute
        // each). The latest arrival goes first, so the device stays, and the
        // result doesn't depend on node ids or list order.
        for device in [0x00u8, 0x7f, 0xff] {
            let mut book = DeviceBook::default();
            let t0 = Instant::now();
            book.note_unknown(&id(device), 100, t0);
            for n in 0..2_000u32 {
                let fresh = format!("{:08x}", n + 1).repeat(8);
                book.note_unknown(&fresh, 100, t0);
                assert!(book.pending(&fresh).is_some(), "the id just seen stays");
            }
            assert_eq!(book.snapshot().pending.len(), MAX_PENDING);
            assert!(
                book.pending(&id(device)).is_some(),
                "device {device:02x} stays"
            );
            // The first MAX_PENDING - 2 flood ids (arrived earliest) stay too.
            assert!(book.pending(&format!("{:08x}", 1).repeat(8)).is_some());
            // It retries in the next minutes while the flood goes on: still
            // listed, and now it outranks every one-burst id.
            for m in 1..=3u64 {
                book.note_unknown(&id(device), 100 + m * 60, t0);
                for n in 0..500u32 {
                    let fresh = format!("{:08x}", 10_000 * m as u32 + n).repeat(8);
                    book.note_unknown(&fresh, 100 + m * 60, t0);
                }
                assert!(book.pending(&id(device)).is_some());
            }
            assert_eq!(book.pending(&id(device)).unwrap().minutes, 4);
        }
    }

    #[test]
    fn pending_ids_expire() {
        let day = 24 * 60 * 60;
        let mut file = BookFile::default();
        for (n, last) in [(1u8, 100u64), (2, 100 + 6 * day), (3, 100 + 8 * day)] {
            file.pending.push(PendingDevice {
                node_id: id(n),
                first_seen: 100,
                last_seen: last,
                refused: 1,
                minutes: 0,
                description: None,
                app: None,
                seq: 0,
            });
        }
        let now = 100 + 8 * day + 1;
        let mut book = DeviceBook::from_file(file, now);
        assert!(book.pending(&id(1)).is_none(), "8 days old: expired");
        assert!(book.pending(&id(2)).is_some());
        assert!(book.pending(&id(3)).is_some());
        // Expiry also runs as new ids arrive.
        book.note_unknown(&id(4), 100 + 13 * day + 2, Instant::now());
        assert!(book.pending(&id(2)).is_none());
        assert!(book.pending(&id(3)).is_some());
        assert!(book.pending(&id(4)).is_some());
    }

    #[test]
    fn approved_ids_leave_pending_and_record_last_seen() {
        let mut book = DeviceBook::default();
        let t0 = Instant::now();
        book.note_unknown(&id(1), 100, t0);
        // Within the window, but leaving the pending list is always written.
        assert!(book.note_allowed(&id(1), 120, t0 + Duration::from_secs(20)));
        assert!(book.pending(&id(1)).is_none());
        assert_eq!(book.snapshot().seen.get(&id(1)), Some(&120));
        assert!(!book.note_allowed(&id(1), 130, t0 + Duration::from_secs(30)));
        assert_eq!(book.snapshot().seen.get(&id(1)), Some(&130));
        for n in 0..=(MAX_SEEN as u16) {
            let key = format!("{:04x}", n).repeat(16);
            book.note_allowed(&key, 200 + u64::from(n), t0);
        }
        assert_eq!(book.snapshot().seen.len(), MAX_SEEN);
        assert!(!book.snapshot().seen.contains_key(&id(1)), "oldest dropped");
    }

    #[test]
    fn allowlist_entries_keep_labels_and_reject_typos() {
        let key = iroh::SecretKey::generate().public();
        let text = format!("# header\n{key}  # Laptop · added 2026-12-17\n\n");
        let ids = parse_allowlist_entries(&text).unwrap();
        assert_eq!(
            ids.get(&key).map(String::as_str),
            Some("Laptop · added 2026-12-17")
        );
        assert!(parse_allowlist_entries("abc\n").is_err());
        assert_eq!(AllowMode::parse("log").unwrap(), AllowMode::Log);
        assert!(AllowMode::parse("off").is_err());
        assert_eq!(device_code(&id(0xab)), "abab-abab-abab");
        assert_eq!(
            default_pending_file(Path::new("/c/gateway/allow")),
            PathBuf::from("/c/gateway/pending.json")
        );
    }

    #[test]
    fn book_file_round_trips_and_tolerates_garbage() {
        let dir = std::env::temp_dir().join(format!("bhi-book-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let pending = dir.join("pending.json");
        let key = iroh::SecretKey::generate().public();
        let policy = AllowPolicy::new(dir.join("allow"), AllowMode::Log, None);
        assert_eq!(policy.pending_file(), pending.as_path());
        assert!(policy.admit(&key), "log mode admits an unknown peer");
        let book = read_book(&pending);
        assert_eq!(book.mode, "log");
        assert_eq!(book.pending.len(), 1);
        assert_eq!(book.pending[0].node_id, key.to_string());
        // A restart picks the book up again.
        let again = AllowPolicy::new(dir.join("allow"), AllowMode::Enforce, None);
        assert!(!again.admit(&key), "enforce mode refuses it");
        assert_eq!(read_book(&pending).pending[0].refused, 2);
        assert_eq!(again.recheck(&key), Recheck::Revoke);
        fs::write(&pending, b"{not json").unwrap();
        assert_eq!(read_book(&pending), BookFile::default());
        let _ = fs::remove_dir_all(&dir);
    }
}
