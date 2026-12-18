//! The gateway's approved-devices policy: the allowlist (`--allow-file`) in
//! `enforce` or `log` mode, and the device book (`--pending-file`).
//!
//! `enforce` refuses every node id that isn't in the allow file. `log` admits
//! everyone but logs `would refuse <id>`, so the owner can see who would be
//! cut off before turning enforcement on. Both modes record unknown node ids
//! in the pending file (`buzz-host devices pending` reads it), and the last
//! time each approved id connected. The book is bounded (`MAX_PENDING`,
//! `MAX_SEEN`), stores no IP addresses, and is rewritten atomically at most
//! once per id per `BOOK_WRITE_INTERVAL`; the log lines follow the same
//! schedule, so a peer that retries in a loop can't flood either.

use std::{
    collections::HashMap,
    fs,
    path::{Path, PathBuf},
    sync::Mutex as StdMutex,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

use anyhow::{anyhow, bail, Context, Result};
use iroh::EndpointId;
use serde::{Deserialize, Serialize};

/// Pending (unknown) devices kept; the least recently seen is dropped first.
pub const MAX_PENDING: usize = 64;
/// Approved devices whose last-seen time is kept.
pub const MAX_SEEN: usize = 256;
/// At most one book write (and one log line) per node id per this window.
pub const BOOK_WRITE_INTERVAL: Duration = Duration::from_secs(60);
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
}

impl DeviceBook {
    pub fn from_file(file: BookFile) -> Self {
        let mut book = Self {
            file,
            last_write: HashMap::new(),
        };
        book.trim();
        book
    }

    pub fn snapshot(&self) -> &BookFile {
        &self.file
    }

    fn due(&mut self, id: &str, now: Instant) -> bool {
        match self.last_write.get(id) {
            Some(at) if now.saturating_duration_since(*at) < BOOK_WRITE_INTERVAL => false,
            _ => {
                if self.last_write.len() >= MAX_PENDING + MAX_SEEN {
                    self.last_write
                        .retain(|_, at| now.saturating_duration_since(*at) < BOOK_WRITE_INTERVAL);
                }
                self.last_write.insert(id.to_string(), now);
                true
            }
        }
    }

    fn trim(&mut self) {
        self.file
            .pending
            .sort_by_key(|p| std::cmp::Reverse(p.last_seen));
        self.file.pending.truncate(MAX_PENDING);
        if self.file.seen.len() > MAX_SEEN {
            let mut seen: Vec<(String, u64)> = self.file.seen.drain().collect();
            seen.sort_by_key(|s| std::cmp::Reverse(s.1));
            seen.truncate(MAX_SEEN);
            self.file.seen = seen.into_iter().collect();
        }
    }

    /// An unknown node id connected. Returns whether the book should be
    /// written (and the event logged) now; the count is kept either way.
    pub fn note_unknown(&mut self, id: &str, now_secs: u64, now: Instant) -> bool {
        match self.file.pending.iter_mut().find(|p| p.node_id == id) {
            Some(p) => {
                p.last_seen = now_secs;
                p.refused = p.refused.saturating_add(1);
            }
            None => self.file.pending.push(PendingDevice {
                node_id: id.to_string(),
                first_seen: now_secs,
                last_seen: now_secs,
                refused: 1,
            }),
        }
        self.trim();
        self.due(id, now)
    }

    /// An approved node id connected: it leaves the pending list and its
    /// last-seen time is updated. Returns whether to write (and log) now.
    pub fn note_allowed(&mut self, id: &str, now_secs: u64, now: Instant) -> bool {
        let was_pending = self.file.pending.iter().any(|p| p.node_id == id);
        self.file.pending.retain(|p| p.node_id != id);
        self.file.seen.insert(id.to_string(), now_secs);
        self.trim();
        self.due(id, now) || was_pending
    }

    /// The pending entry for `id`, if any.
    pub fn pending(&self, id: &str) -> Option<&PendingDevice> {
        self.file.pending.iter().find(|p| p.node_id == id)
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
    /// Last time an unreadable allow file was logged (one line per window).
    error_logged: StdMutex<Option<Instant>>,
}

impl AllowPolicy {
    pub fn new(file: PathBuf, mode: AllowMode, pending_file: Option<PathBuf>) -> Self {
        let pending_file = pending_file.unwrap_or_else(|| default_pending_file(&file));
        let book = DeviceBook::from_file(read_book(&pending_file));
        Self {
            file,
            mode,
            pending_file,
            book: StdMutex::new(book),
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

    fn write_book(&self, book: &mut DeviceBook) {
        book.file.version = 1;
        book.file.mode = self.mode.as_str().to_string();
        book.file.updated_at = unix_now();
        let result = serde_json::to_vec_pretty(&book.file)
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
        let mut book = self.book.lock().unwrap_or_else(|p| p.into_inner());
        match self.lookup(peer) {
            Some(label) => {
                if book.note_allowed(&id, unix_now(), Instant::now()) {
                    self.write_book(&mut book);
                    let label = if label.is_empty() {
                        String::new()
                    } else {
                        format!(" ({label})")
                    };
                    eprintln!("buzz-host-iroh: allowed {id}{label}");
                }
                true
            }
            None => {
                if book.note_unknown(&id, unix_now(), Instant::now()) {
                    self.write_book(&mut book);
                    let n = book.pending(&id).map_or(1, |p| p.refused);
                    match self.mode {
                        AllowMode::Enforce => eprintln!(
                            "buzz-host-iroh: refused {id} (not in the allowlist; {n} so far; device code {})",
                            device_code(&id)
                        ),
                        AllowMode::Log => eprintln!(
                            "buzz-host-iroh: would refuse {id} (not in the allowlist; log-only mode, admitted; {n} so far; device code {})",
                            device_code(&id)
                        ),
                    }
                }
                self.mode == AllowMode::Log
            }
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

/// The short code a device shows its owner: the first 8 characters of its
/// node id. `buzz-host devices approve` accepts it when it's unique.
pub fn device_code(node_id: &str) -> &str {
    node_id.get(..8).unwrap_or(node_id)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn id(n: u8) -> String {
        format!("{:02x}", n).repeat(32)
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
    fn pending_is_bounded_dropping_the_least_recently_seen() {
        let mut book = DeviceBook::default();
        let t0 = Instant::now();
        for n in 0..(MAX_PENDING as u8 + 10) {
            book.note_unknown(&id(n), 1000 + u64::from(n), t0);
        }
        let pending = &book.snapshot().pending;
        assert_eq!(pending.len(), MAX_PENDING);
        assert!(book.pending(&id(0)).is_none(), "oldest dropped");
        assert!(book.pending(&id(MAX_PENDING as u8 + 9)).is_some());
        assert!(book.last_write.len() <= MAX_PENDING + MAX_SEEN + 1);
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
        assert_eq!(device_code(&id(0xab)), "abababab");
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
