//! buzz-host-iroh: an Iroh QUIC endpoint that proxies each bi-stream on ALPN
//! `buzz-host/ws/1` raw and bidirectionally to buzz-host's token listener
//! (`127.0.0.1:<guestPort>`).
//!
//! The bridge adds no authentication of its own: the guest listener already
//! requires an access token (`bha_` / `bhg_`) or a single-use desktop ticket on
//! every socket, never trusts Tailscale headers, and enforces idle timeouts and
//! fragment caps. The bridge only bounds its own resource use (`--max-streams`,
//! `--max-streams-per-peer`, `--max-conns-per-peer`).
//!
//! `buzz-host-iroh gateway` runs the same byte pipe as a separate process with
//! its own key (so its own node id), meant for a loopback TLS front door rather
//! than buzz-host's guest listener. It can accept a separate ALPN
//! (`buzz-gateway/tls/1`) and can refuse every peer whose node id is not in an
//! allowlist file, or (`--allow-mode log`) admit them and log who it would
//! refuse (src/devices.rs). It is never started by buzz-host; see
//! docs/iroh-gateway.md.

pub mod devices;
pub mod pairing;

use std::{
    collections::{HashMap, HashSet},
    fs,
    io::Write,
    net::{IpAddr, Ipv6Addr, SocketAddr},
    path::{Path, PathBuf},
    sync::{Arc, Mutex as StdMutex},
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

use anyhow::{anyhow, bail, Context, Result};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
use devices::Recheck;
pub use devices::{AllowMode, AllowPolicy};
use iroh::{
    endpoint::{presets, Connection, IncomingAddr, RecvStream, SendStream},
    Endpoint, EndpointAddr, EndpointId, RelayMode, RelayUrl, SecretKey, Watcher,
};
use pairing::Pairing;
pub use pairing::PAIR_ALPN;
use serde::{Deserialize, Serialize};
use tokio::{
    net::{TcpListener, TcpStream},
    sync::{Mutex, Semaphore},
};

/// ALPN every buzz-host tunnel client must offer.
pub const ALPN: &[u8] = b"buzz-host/ws/1";
/// Optional, separate ALPN for gateway mode (`--alpn buzz-gateway/tls/1`): the
/// stream carries a client's TLS connection to the front door, unchanged.
pub const GATEWAY_ALPN: &[u8] = b"buzz-gateway/tls/1";
/// ALPN of a gateway device's hello: a peer opens one unidirectional stream,
/// sends a small JSON object saying what it is (`devices::DeviceHello`) and
/// the gateway closes the connection. Accepted only by a gateway with an
/// allowlist, before the allowlist check (the device may not be approved
/// yet); the text is display-only, shown next to the device code. Apps that
/// predate it never send one; gateways that predate it refuse the ALPN.
pub const HELLO_ALPN: &[u8] = b"buzz-gateway/hello/1";
/// How long a hello connection may take to send its stream.
const HELLO_TIMEOUT: Duration = Duration::from_secs(3);
/// Hellos read at once. A hello holds a connection slot until it is read,
/// while an unknown peer's other connections close at once in enforce mode,
/// so this bounds how many slots a flood of fresh node ids can hold.
const MAX_CONCURRENT_HELLOS: usize = 8;
/// Relay policy, shared with buzz-app's mesh transport.
pub const RELAYS_ENV: &str = "BUZZ_MESH_IROH_RELAYS";
pub const DEFAULT_MAX_STREAMS: usize = 128;
/// Default `--max-streams-per-peer` of `gateway` mode (never above
/// `--max-streams`), whose peers are untrusted, so one of them can't take every
/// stream. buzz-host's own bridge defaults to `--max-streams`: its dialers are
/// the owner's machine links and desktops, and one `connect` process (one node
/// id) carries up to `--max-streams` local sockets.
pub const DEFAULT_MAX_STREAMS_PER_PEER: usize = 32;
/// Default `--max-conns-per-peer` of `gateway` mode (never above
/// `--max-streams`): one node id may hold this many connections at once, so
/// one untrusted peer can't take every connection slot (they share
/// `--max-streams`). A device's app needs one, plus one while it reconnects.
/// buzz-host's own bridge defaults to `--max-streams`, like its stream share.
pub const DEFAULT_MAX_CONNS_PER_PEER: usize = 4;
/// Peer-supplied text in a log line (a QUIC close reason, an error built from
/// one) is cut to this many characters (see `log_safe`).
pub(crate) const LOG_TEXT_MAX_CHARS: usize = 200;
/// How long to wait for a home relay before publishing the first address.
pub const ONLINE_TIMEOUT: Duration = Duration::from_secs(10);
const TARGET_CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
/// QUIC application error codes the bridge uses when it refuses a stream.
const ERR_BUSY: u32 = 1;
const ERR_TARGET: u32 = 2;
/// Connection close code for a peer that is not in the gateway allowlist.
pub const ERR_NOT_ALLOWED: u32 = 3;
/// How often an open gateway connection re-reads the allowlist, so a peer
/// removed from it loses its connection (and every stream on it) without a
/// restart. The list is also re-read before each new stream.
pub const ALLOW_RECHECK_INTERVAL: Duration = Duration::from_secs(5);
/// Repetitive log lines (`handshake failed`, refused streams and connections) are limited to one
/// per caller per this window, and `LOG_LIMIT_MAX_LINES` across all callers per
/// window; the rest are counted in one summary line per window.
pub(crate) const LOG_LIMIT_WINDOW: Duration = Duration::from_secs(60);
pub(crate) const LOG_LIMIT_MAX_LINES: u32 = 20;
/// Callers tracked by `LogLimiter` before stale ones are pruned.
const LOG_LIMIT_MAX_CALLERS: usize = 1024;
/// How often the accept loop checks for a due summary, so a summary comes at
/// most this late after its window ends.
const LOG_SUMMARY_TICK: Duration = Duration::from_secs(5);
/// Late packets of iroh's own address checks (`late_address_check`) are only
/// counted, in one line per this window.
const LATE_CHECK_LOG_WINDOW: Duration = Duration::from_secs(24 * 60 * 60);
/// The port iroh's relays answer address checks from (iroh's
/// `DEFAULT_RELAY_QUIC_PORT`).
const RELAY_ADDRESS_CHECK_PORT: u16 = 7842;

pub const USAGE: &str = "\
usage:
  buzz-host-iroh --target <127.0.0.1:port|[::1]:port> --key-file <path> --addr-file <path> [--max-streams <n>] [--max-streams-per-peer <n>] [--max-conns-per-peer <n>]
  buzz-host-iroh connect --addr <endpointAddr> --node-id <id> [--listen 127.0.0.1:0] [--max-streams <n>] [--alpn <alpn>]
  buzz-host-iroh gateway --target <127.0.0.1:port|[::1]:port> --key-file <path> --addr-file <path> [--max-streams <n>] [--max-streams-per-peer <n>] [--max-conns-per-peer <n>] [--alpn <alpn>] [--allow-file <path> [--allow-mode log|enforce] [--pending-file <path>]]

Proxies Iroh QUIC bi-streams on ALPN buzz-host/ws/1 between loopback TCP and a peer endpoint.
--max-streams (default 128) caps concurrent connections and streams; --max-streams-per-peer
(at most --max-streams; default --max-streams, or 32 for gateway) caps the concurrent streams of
one peer node id; --max-conns-per-peer (at most --max-streams; default --max-streams, or 4 for
gateway) caps its concurrent connections.
gateway: same pipe with its own key; --alpn buzz-gateway/tls/1 accepts only that ALPN instead;
--allow-file accepts only the node ids listed in that file (one per line, # comments, re-read
for every connection and stream and every 5 s, so a removed peer is disconnected; a missing or unreadable file refuses everyone).
--allow-mode log admits everyone but logs \"would refuse <id>\" (default enforce). Both modes record unknown
node ids in --pending-file (default: pending.json next to the allow file) for `buzz-host devices`.
Relays: BUZZ_MESH_IROH_RELAYS=0 (direct only) | unset/1/default (n0 relays) | https://a,https://b (custom)";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Args {
    pub target: SocketAddr,
    pub key_file: PathBuf,
    pub addr_file: PathBuf,
    pub max_streams: usize,
    /// Concurrent streams one peer (node id) may hold; `1..=max_streams`.
    pub max_streams_per_peer: usize,
    /// Concurrent connections one peer (node id) may hold; `1..=max_streams`.
    pub max_conns_per_peer: usize,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ConnectArgs {
    pub addr: String,
    pub node_id: String,
    pub listen: SocketAddr,
    pub max_streams: usize,
    pub alpn: Vec<u8>,
}

/// `buzz-host-iroh gateway`: serve mode plus the gateway-only options.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GatewayArgs {
    pub serve: Args,
    pub alpn: Vec<u8>,
    pub allow_file: Option<PathBuf>,
    /// `--allow-mode` (only with `--allow-file`).
    pub allow_mode: AllowMode,
    /// `--pending-file` (only with `--allow-file`); `None`: next to it.
    pub pending_file: Option<PathBuf>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Command {
    Serve(Args),
    Connect(ConnectArgs),
    Gateway(GatewayArgs),
}

/// Parse argv (without the program name), dispatching `connect` vs server mode.
pub fn parse_command<I, S>(args: I) -> Result<Option<Command>>
where
    I: IntoIterator<Item = S>,
    S: Into<String>,
{
    let items: Vec<String> = args.into_iter().map(Into::into).collect();
    match items.first().map(String::as_str) {
        Some("connect") => {
            return parse_connect_args(items.into_iter().skip(1))
                .map(|opt| opt.map(Command::Connect))
        }
        Some("gateway") => {
            return parse_gateway_args(items.into_iter().skip(1))
                .map(|opt| opt.map(Command::Gateway))
        }
        _ => {}
    }
    parse_args(items).map(|opt| opt.map(Command::Serve))
}

/// Parse `buzz-host-iroh connect ...` arguments. `Ok(None)` means `--help`.
pub fn parse_connect_args<I, S>(args: I) -> Result<Option<ConnectArgs>>
where
    I: IntoIterator<Item = S>,
    S: Into<String>,
{
    let mut addr = None;
    let mut node_id = None;
    let mut listen: SocketAddr = "127.0.0.1:0".parse().expect("loopback literal");
    let mut max_streams = DEFAULT_MAX_STREAMS;
    let mut alpn = ALPN.to_vec();
    let mut it = args.into_iter().map(Into::into);
    while let Some(arg) = it.next() {
        let (flag, inline) = match arg.split_once('=') {
            Some((f, v)) if f.starts_with("--") => (f.to_string(), Some(v.to_string())),
            _ => (arg.clone(), None),
        };
        if flag == "-h" || flag == "--help" {
            return Ok(None);
        }
        let mut value = || -> Result<String> {
            match inline.clone() {
                Some(v) => Ok(v),
                None => it.next().ok_or_else(|| anyhow!("{flag} needs a value")),
            }
        };
        match flag.as_str() {
            "--alpn" => alpn = parse_alpn(&value()?)?,
            "--addr" => {
                let raw = value()?;
                if raw.trim().is_empty() {
                    bail!("--addr must not be empty");
                }
                addr = Some(raw.trim().to_string());
            }
            "--node-id" => {
                let raw = value()?;
                if raw.trim().is_empty() {
                    bail!("--node-id must not be empty");
                }
                node_id = Some(raw.trim().to_string());
            }
            "--listen" => listen = parse_listen(&value()?)?,
            "--max-streams" => {
                let raw = value()?;
                max_streams = raw
                    .parse::<usize>()
                    .ok()
                    .filter(|n| (1..=65_536).contains(n))
                    .ok_or_else(|| anyhow!("--max-streams must be 1..=65536, got {raw:?}"))?;
            }
            other => bail!("unknown argument {other:?}"),
        }
    }
    Ok(Some(ConnectArgs {
        addr: addr.ok_or_else(|| anyhow!("--addr is required"))?,
        node_id: node_id.ok_or_else(|| anyhow!("--node-id is required"))?,
        listen,
        max_streams,
        alpn,
    }))
}

/// The ALPNs this binary speaks: `buzz-host/ws/1` (default) or `buzz-gateway/tls/1`.
pub fn parse_alpn(raw: &str) -> Result<Vec<u8>> {
    let raw = raw.trim().as_bytes();
    if raw == ALPN || raw == GATEWAY_ALPN {
        Ok(raw.to_vec())
    } else {
        bail!(
            "--alpn must be {} or {}, got {:?}",
            String::from_utf8_lossy(ALPN),
            String::from_utf8_lossy(GATEWAY_ALPN),
            String::from_utf8_lossy(raw)
        )
    }
}

/// Parse argv (without the program name). `Ok(None)` means `--help`.
pub fn parse_args<I, S>(args: I) -> Result<Option<Args>>
where
    I: IntoIterator<Item = S>,
    S: Into<String>,
{
    parse_serve_args(args, false).map(|opt| opt.map(|g| g.serve))
}

/// Parse `buzz-host-iroh gateway ...` arguments. `Ok(None)` means `--help`.
pub fn parse_gateway_args<I, S>(args: I) -> Result<Option<GatewayArgs>>
where
    I: IntoIterator<Item = S>,
    S: Into<String>,
{
    parse_serve_args(args, true)
}

fn parse_serve_args<I, S>(args: I, gateway: bool) -> Result<Option<GatewayArgs>>
where
    I: IntoIterator<Item = S>,
    S: Into<String>,
{
    let mut alpn = ALPN.to_vec();
    let mut allow_file = None;
    let mut allow_mode = None;
    let mut pending_file = None;
    let mut target = None;
    let mut key_file = None;
    let mut addr_file = None;
    let mut max_streams = DEFAULT_MAX_STREAMS;
    let mut max_streams_per_peer = None;
    let mut max_conns_per_peer = None;
    let mut it = args.into_iter().map(Into::into);
    while let Some(arg) = it.next() {
        let (flag, inline) = match arg.split_once('=') {
            Some((f, v)) if f.starts_with("--") => (f.to_string(), Some(v.to_string())),
            _ => (arg.clone(), None),
        };
        if flag == "-h" || flag == "--help" {
            return Ok(None);
        }
        let mut value = || -> Result<String> {
            match inline.clone() {
                Some(v) => Ok(v),
                None => it.next().ok_or_else(|| anyhow!("{flag} needs a value")),
            }
        };
        match flag.as_str() {
            "--target" => target = Some(parse_target(&value()?)?),
            "--key-file" => key_file = Some(non_empty_path(&flag, value()?)?),
            "--addr-file" => addr_file = Some(non_empty_path(&flag, value()?)?),
            "--alpn" if gateway => alpn = parse_alpn(&value()?)?,
            "--allow-file" if gateway => allow_file = Some(non_empty_path(&flag, value()?)?),
            "--allow-mode" if gateway => allow_mode = Some(AllowMode::parse(&value()?)?),
            "--pending-file" if gateway => pending_file = Some(non_empty_path(&flag, value()?)?),
            "--max-streams" => {
                let raw = value()?;
                max_streams = raw
                    .parse::<usize>()
                    .ok()
                    .filter(|n| (1..=65_536).contains(n))
                    .ok_or_else(|| anyhow!("--max-streams must be 1..=65536, got {raw:?}"))?;
            }
            "--max-streams-per-peer" => {
                let raw = value()?;
                let n = raw
                    .parse::<usize>()
                    .ok()
                    .filter(|n| *n >= 1)
                    .ok_or_else(|| {
                        anyhow!("--max-streams-per-peer must be at least 1, got {raw:?}")
                    })?;
                max_streams_per_peer = Some(n);
            }
            "--max-conns-per-peer" => {
                let raw = value()?;
                let n = raw
                    .parse::<usize>()
                    .ok()
                    .filter(|n| *n >= 1)
                    .ok_or_else(|| {
                        anyhow!("--max-conns-per-peer must be at least 1, got {raw:?}")
                    })?;
                max_conns_per_peer = Some(n);
            }
            other => bail!("unknown argument {other:?}"),
        }
    }
    let max_conns_per_peer = match max_conns_per_peer {
        Some(n) if n > max_streams => {
            bail!("--max-conns-per-peer ({n}) must not exceed --max-streams ({max_streams})")
        }
        Some(n) => n,
        // Only gateway peers are untrusted; see DEFAULT_MAX_CONNS_PER_PEER.
        None if gateway => DEFAULT_MAX_CONNS_PER_PEER.min(max_streams),
        None => max_streams,
    };
    let max_streams_per_peer = match max_streams_per_peer {
        Some(n) if n > max_streams => {
            bail!("--max-streams-per-peer ({n}) must not exceed --max-streams ({max_streams})")
        }
        Some(n) => n,
        // Only gateway peers are untrusted; see DEFAULT_MAX_STREAMS_PER_PEER.
        None if gateway => DEFAULT_MAX_STREAMS_PER_PEER.min(max_streams),
        None => max_streams,
    };
    if allow_file.is_none() && (allow_mode.is_some() || pending_file.is_some()) {
        bail!("--allow-mode and --pending-file need --allow-file");
    }
    Ok(Some(GatewayArgs {
        serve: Args {
            target: target.ok_or_else(|| anyhow!("--target is required"))?,
            key_file: key_file.ok_or_else(|| anyhow!("--key-file is required"))?,
            addr_file: addr_file.ok_or_else(|| anyhow!("--addr-file is required"))?,
            max_streams,
            max_streams_per_peer,
            max_conns_per_peer,
        },
        alpn,
        allow_file,
        allow_mode: allow_mode.unwrap_or_default(),
        pending_file,
    }))
}

/// Peers a gateway admits, read from `--allow-file`: one node id per line,
/// blank lines and `#` comments ignored. A line that isn't a node id is an
/// error, so a typo can't silently shrink (or empty) the list.
pub fn parse_allowlist(text: &str) -> Result<HashSet<EndpointId>> {
    let mut ids = HashSet::new();
    for (n, line) in text.lines().enumerate() {
        let entry = line.split('#').next().unwrap_or("").trim();
        if entry.is_empty() {
            continue;
        }
        let id = entry
            .parse::<EndpointId>()
            .map_err(|e| anyhow!("line {}: {entry:?} is not a node id: {e}", n + 1))?;
        ids.insert(id);
    }
    Ok(ids)
}

/// Whether `peer` may use the gateway. No allowlist: everyone (the front door
/// and the relay do their own sign-in). With one: only listed ids; a missing,
/// unreadable or invalid file refuses everyone (fail closed).
pub fn peer_allowed(allow_file: Option<&Path>, peer: &EndpointId) -> bool {
    let Some(path) = allow_file else {
        return true;
    };
    match fs::read_to_string(path)
        .with_context(|| format!("read {}", path.display()))
        .and_then(|text| parse_allowlist(&text))
    {
        Ok(ids) => ids.contains(peer),
        Err(e) => {
            eprintln!(
                "buzz-host-iroh: allowlist {}: {e:#}; refusing every peer",
                path.display()
            );
            false
        }
    }
}

fn non_empty_path(flag: &str, raw: String) -> Result<PathBuf> {
    if raw.trim().is_empty() {
        bail!("{flag} must not be empty");
    }
    Ok(PathBuf::from(raw))
}

/// Only `127.0.0.1:<port>` or `[::1]:<port>`: the bridge must never become an
/// open proxy to other hosts or to non-loopback interfaces.
pub fn parse_target(raw: &str) -> Result<SocketAddr> {
    let addr = parse_loopback("--target", raw)?;
    if addr.port() == 0 {
        bail!("--target port must not be 0");
    }
    Ok(addr)
}

/// Loopback listen address for `connect` mode; port 0 asks the OS for an ephemeral port.
pub fn parse_listen(raw: &str) -> Result<SocketAddr> {
    parse_loopback("--listen", raw)
}

fn parse_loopback(flag: &str, raw: &str) -> Result<SocketAddr> {
    let addr: SocketAddr = raw
        .trim()
        .parse()
        .map_err(|_| anyhow!("{flag} must be 127.0.0.1:<port> or [::1]:<port>, got {raw:?}"))?;
    let loopback = match addr {
        SocketAddr::V4(v4) => v4.ip().octets() == [127, 0, 0, 1],
        SocketAddr::V6(v6) => v6.ip().is_loopback() && v6.scope_id() == 0,
    };
    if !loopback {
        bail!("{flag} must be 127.0.0.1:<port> or [::1]:<port>, got {raw:?}");
    }
    Ok(addr)
}

/// Relay policy from `BUZZ_MESH_IROH_RELAYS`.
pub fn relay_mode_from(raw: Option<&str>) -> Result<RelayMode> {
    match raw.map(str::trim) {
        Some("0") => Ok(RelayMode::Disabled),
        None | Some("") | Some("1") | Some("default") => Ok(RelayMode::Default),
        Some(list) => {
            let urls = list
                .split(',')
                .map(str::trim)
                .filter(|u| !u.is_empty())
                .map(parse_relay_url)
                .collect::<Result<Vec<_>>>()?;
            if urls.is_empty() {
                bail!("{RELAYS_ENV} must contain at least one relay URL");
            }
            Ok(RelayMode::custom(urls))
        }
    }
}

/// Same rules as buzz-app's mesh transport policy: https origins only (http is
/// allowed for loopback development), no credentials, path, query or fragment.
fn parse_relay_url(raw: &str) -> Result<RelayUrl> {
    let parsed = url::Url::parse(raw).map_err(|e| anyhow!("invalid relay URL {raw:?}: {e}"))?;
    let secure = parsed.scheme() == "https";
    let local_http = parsed.scheme() == "http"
        && parsed.host().is_some_and(|host| match host {
            url::Host::Domain(d) => d.eq_ignore_ascii_case("localhost"),
            url::Host::Ipv4(ip) => ip.is_loopback(),
            url::Host::Ipv6(ip) => ip.is_loopback(),
        });
    if !secure && !local_http {
        bail!("relay URL {raw:?} must use https (http is allowed only for loopback development)");
    }
    if !parsed.username().is_empty()
        || parsed.password().is_some()
        || parsed.query().is_some()
        || parsed.fragment().is_some()
        || !matches!(parsed.path(), "" | "/")
    {
        bail!("relay URL {raw:?} must be an origin without credentials, path, query, or fragment");
    }
    raw.parse::<RelayUrl>()
        .map_err(|e| anyhow!("invalid iroh relay URL {raw:?}: {e}"))
}

#[cfg(unix)]
fn create_private(path: &Path) -> Result<fs::File> {
    use std::os::unix::fs::OpenOptionsExt;
    fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(path)
        .with_context(|| format!("create {}", path.display()))
}

#[cfg(not(unix))]
fn create_private(path: &Path) -> Result<fs::File> {
    fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(path)
        .with_context(|| format!("create {}", path.display()))
}

fn ensure_parent(path: &Path) -> Result<()> {
    let Some(parent) = path.parent().filter(|p| !p.as_os_str().is_empty()) else {
        return Ok(());
    };
    if parent.exists() {
        return Ok(());
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        fs::DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(parent)
            .with_context(|| format!("create {}", parent.display()))
    }
    #[cfg(not(unix))]
    fs::create_dir_all(parent).with_context(|| format!("create {}", parent.display()))
}

/// Write `bytes` to a private temp file next to `path`, then rename it over `path`.
fn write_atomic(path: &Path, bytes: &[u8]) -> Result<()> {
    ensure_parent(path)?;
    let name = path
        .file_name()
        .ok_or_else(|| anyhow!("{} has no file name", path.display()))?
        .to_string_lossy();
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .subsec_nanos();
    let tmp = path.with_file_name(format!(".{name}.tmp.{}.{nanos}", std::process::id()));
    let result = (|| {
        let mut file = create_private(&tmp)?;
        file.write_all(bytes)?;
        file.sync_all()?;
        fs::rename(&tmp, path).with_context(|| format!("rename to {}", path.display()))
    })();
    if result.is_err() {
        let _ = fs::remove_file(&tmp);
    }
    result
}

/// Load the persistent endpoint key, or generate one (mode 0600) if missing.
/// The file holds exactly the 32 raw Ed25519 secret key bytes.
pub fn load_or_create_key(path: &Path) -> Result<SecretKey> {
    match fs::read(path) {
        Ok(bytes) => {
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                let mode = fs::metadata(path)?.permissions().mode();
                if mode & 0o077 != 0 {
                    bail!(
                        "{} is accessible by group/others (mode {:o}); chmod 600 it",
                        path.display(),
                        mode & 0o777
                    );
                }
            }
            let bytes: [u8; 32] = bytes.as_slice().try_into().map_err(|_| {
                anyhow!(
                    "{} must hold exactly 32 bytes, found {}",
                    path.display(),
                    bytes.len()
                )
            })?;
            Ok(SecretKey::from_bytes(&bytes))
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            let key = SecretKey::generate();
            write_atomic(path, &key.to_bytes())?;
            Ok(key)
        }
        Err(e) => Err(e).with_context(|| format!("read {}", path.display())),
    }
}

/// `URL_SAFE_NO_PAD(serde_json(EndpointAddr))`: the wire form clients dial.
pub fn encode_endpoint_addr(addr: &EndpointAddr) -> Result<String> {
    Ok(URL_SAFE_NO_PAD.encode(serde_json::to_vec(addr)?))
}

pub fn decode_endpoint_addr(encoded: &str) -> Result<EndpointAddr> {
    let bytes = URL_SAFE_NO_PAD.decode(encoded.trim())?;
    Ok(serde_json::from_slice(&bytes)?)
}

/// Contents of `iroh-addr.json`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AddrRecord {
    pub node_id: String,
    pub endpoint_addr: String,
    pub updated_at: u64,
}

pub fn write_addr_file(path: &Path, addr: &EndpointAddr) -> Result<AddrRecord> {
    let record = AddrRecord {
        node_id: addr.id.to_string(),
        endpoint_addr: encode_endpoint_addr(addr)?,
        updated_at: SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_secs(),
    };
    let mut json = serde_json::to_vec_pretty(&record)?;
    json.push(b'\n');
    write_atomic(path, &json)?;
    Ok(record)
}

pub struct BridgeConfig {
    pub target: SocketAddr,
    pub secret_key: SecretKey,
    pub relay_mode: RelayMode,
    pub max_streams: usize,
    /// Concurrent streams per peer node id; clamped to `1..=max_streams`.
    pub max_streams_per_peer: usize,
    /// Concurrent connections per peer node id; clamped to `1..=max_streams`
    /// (connections share the `max_streams` pool).
    pub max_conns_per_peer: usize,
    pub addr_file: PathBuf,
    /// The one ALPN to accept: `ALPN`, or `GATEWAY_ALPN` for a gateway.
    pub alpn: Vec<u8>,
    /// Gateway allowlist (`peer_allowed`). `None` admits every peer.
    pub allow_file: Option<PathBuf>,
    /// How often open connections re-check `allow_file` (`ALLOW_RECHECK_INTERVAL`).
    pub allow_recheck: Duration,
    /// Enforce the allowlist, or only log who it would refuse.
    pub allow_mode: AllowMode,
    /// Where unknown node ids are recorded; `None`: next to `allow_file`.
    pub pending_file: Option<PathBuf>,
}

impl BridgeConfig {
    /// buzz-host's own bridge: `ALPN`, no allowlist, no per-peer share (a peer
    /// may hold all `max_streams`).
    pub fn new(
        target: SocketAddr,
        secret_key: SecretKey,
        relay_mode: RelayMode,
        max_streams: usize,
        addr_file: PathBuf,
    ) -> Self {
        Self {
            target,
            secret_key,
            relay_mode,
            max_streams,
            max_streams_per_peer: max_streams,
            max_conns_per_peer: max_streams,
            addr_file,
            alpn: ALPN.to_vec(),
            allow_file: None,
            allow_recheck: ALLOW_RECHECK_INTERVAL,
            allow_mode: AllowMode::Enforce,
            pending_file: None,
        }
    }
}

pub struct Bridge {
    endpoint: Endpoint,
    target: SocketAddr,
    relay_disabled: bool,
    addr_file: PathBuf,
    alpn: Arc<Vec<u8>>,
    allow: Option<Arc<AllowPolicy>>,
    allow_recheck: Duration,
    streams: StreamCaps,
    connections: ConnCaps,
}

impl Bridge {
    /// Bind the endpoint. No address lookup service is configured: the
    /// endpoint address travels to clients in `iroh-addr.json`, so nothing is
    /// published to third-party DNS.
    pub async fn bind(config: BridgeConfig) -> Result<Self> {
        let relay_disabled = matches!(config.relay_mode, RelayMode::Disabled);
        let pairing = config
            .allow_file
            .as_deref()
            .map(|file| Arc::new(Pairing::new(file)));
        // A gateway with an allowlist also takes device hellos (HELLO_ALPN)
        // and pairings (PAIR_ALPN).
        let mut alpns = vec![config.alpn.clone()];
        if config.allow_file.is_some() {
            alpns.push(HELLO_ALPN.to_vec());
            alpns.push(PAIR_ALPN.to_vec());
        }
        let endpoint = Endpoint::builder(presets::Minimal)
            .secret_key(config.secret_key)
            .alpns(alpns)
            .relay_mode(config.relay_mode)
            .bind()
            .await
            .map_err(|e| anyhow!("bind iroh endpoint: {e}"))?;
        Ok(Self {
            endpoint,
            target: config.target,
            relay_disabled,
            addr_file: config.addr_file,
            alpn: Arc::new(config.alpn),
            allow: config.allow_file.map(|file| {
                Arc::new(AllowPolicy::new(
                    file,
                    config.allow_mode,
                    config.pending_file,
                ))
            }),
            allow_recheck: config.allow_recheck.max(Duration::from_millis(10)),
            streams: StreamCaps {
                global: Arc::new(Semaphore::new(config.max_streams)),
                per_peer: PeerSlots::new(
                    config
                        .max_streams_per_peer
                        .clamp(1, config.max_streams.max(1)),
                ),
            },
            // Idle connections are cheap but not free: cap them like streams.
            connections: ConnCaps {
                global: Arc::new(Semaphore::new(config.max_streams)),
                per_peer: PeerSlots::new(
                    config
                        .max_conns_per_peer
                        .clamp(1, config.max_streams.max(1)),
                ),
                hellos: Arc::new(Semaphore::new(MAX_CONCURRENT_HELLOS)),
                pairing,
            },
        })
    }

    pub fn endpoint(&self) -> &Endpoint {
        &self.endpoint
    }

    /// Serve until `shutdown` resolves, then remove the address file and close.
    pub async fn run(self, shutdown: impl std::future::Future<Output = ()>) -> Result<()> {
        let publisher = tokio::spawn(publish_addrs(
            self.endpoint.clone(),
            self.addr_file.clone(),
            self.relay_disabled,
        ));
        let accept = accept_loop(
            self.endpoint.clone(),
            self.target,
            self.alpn.clone(),
            self.allow.clone(),
            self.allow_recheck,
            self.streams.clone(),
            self.connections.clone(),
        );
        tokio::select! {
            _ = shutdown => {}
            _ = accept => eprintln!("buzz-host-iroh: endpoint stopped accepting"),
        }
        publisher.abort();
        let _ = publisher.await;
        match fs::remove_file(&self.addr_file) {
            Ok(()) => {}
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => eprintln!("buzz-host-iroh: remove {}: {e}", self.addr_file.display()),
        }
        let _ = tokio::time::timeout(Duration::from_secs(3), self.endpoint.close()).await;
        Ok(())
    }
}

/// Write the address once the endpoint is online (or after a bounded wait, so
/// direct-only mode still publishes), then rewrite it on every change.
async fn publish_addrs(endpoint: Endpoint, addr_file: PathBuf, relay_disabled: bool) {
    if !relay_disabled
        && tokio::time::timeout(ONLINE_TIMEOUT, endpoint.online())
            .await
            .is_err()
    {
        eprintln!(
            "buzz-host-iroh: no home relay after {}s; publishing direct addresses for now",
            ONLINE_TIMEOUT.as_secs()
        );
    }
    let mut watcher = endpoint.watch_addr();
    let mut last: Option<EndpointAddr> = None;
    loop {
        let addr = endpoint.addr();
        if last.as_ref() != Some(&addr) {
            match write_addr_file(&addr_file, &addr) {
                Ok(record) => {
                    eprintln!(
                        "buzz-host-iroh: published {} ({} relay, {} direct)",
                        record.node_id,
                        addr.relay_urls().count(),
                        addr.ip_addrs().count()
                    );
                    last = Some(addr);
                }
                Err(e) => eprintln!("buzz-host-iroh: write {}: {e:#}", addr_file.display()),
            }
        }
        if watcher.updated().await.is_err() {
            return;
        }
    }
}

async fn accept_loop(
    endpoint: Endpoint,
    target: SocketAddr,
    alpn: Arc<Vec<u8>>,
    allow: Option<Arc<AllowPolicy>>,
    allow_recheck: Duration,
    streams: StreamCaps,
    connections: ConnCaps,
) {
    let gateway_id = endpoint.id();
    let handshake_log = Arc::new(StdMutex::new(LogLimiter::new(
        "handshake failures",
        LOG_LIMIT_WINDOW,
        LOG_LIMIT_MAX_LINES,
    )));
    // No line of its own for any of these: only the count, once a day.
    let late_check_log = Arc::new(StdMutex::new(LogLimiter::new(
        "late packets of relay address checks",
        LATE_CHECK_LOG_WINDOW,
        0,
    )));
    // Shared by every connection: one peer's refusals can't flood the log.
    let refusal_log = Arc::new(StdMutex::new(LogLimiter::new(
        "refused streams",
        LOG_LIMIT_WINDOW,
        LOG_LIMIT_MAX_LINES,
    )));
    // Connections refused for the per-peer cap: their own limiter, so the
    // summary names what it counted.
    let conn_refusal_log = Arc::new(StdMutex::new(LogLimiter::new(
        "refused connections",
        LOG_LIMIT_WINDOW,
        LOG_LIMIT_MAX_LINES,
    )));
    // One line per device hello (L11) and per pairing attempt, by node id.
    let hello_log = Arc::new(StdMutex::new(LogLimiter::new(
        "device hellos",
        LOG_LIMIT_WINDOW,
        LOG_LIMIT_MAX_LINES,
    )));
    let pair_log = Arc::new(StdMutex::new(LogLimiter::new(
        "pairing attempts",
        LOG_LIMIT_WINDOW,
        LOG_LIMIT_MAX_LINES,
    )));
    // Prints the "N more suppressed" summaries when a window ends, even if
    // nothing else is logged after it.
    let mut summary_tick = tokio::time::interval(LOG_SUMMARY_TICK);
    summary_tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    loop {
        let incoming = tokio::select! {
            incoming = endpoint.accept() => match incoming {
                Some(incoming) => incoming,
                None => return,
            },
            _ = summary_tick.tick() => {
                let now = Instant::now();
                for log in [&handshake_log, &late_check_log, &refusal_log, &conn_refusal_log, &hello_log, &pair_log] {
                    let summary = log.lock().ok().and_then(|mut l| l.flush(now));
                    if let Some(summary) = summary {
                        eprintln!("{}", summary.line());
                    }
                }
                continue;
            }
        };
        let Ok(permit) = connections.global.clone().try_acquire_owned() else {
            incoming.refuse();
            continue;
        };
        let streams = streams.clone();
        let alpn = alpn.clone();
        let allow = allow.clone();
        let handshake_log = handshake_log.clone();
        let late_check_log = late_check_log.clone();
        let refusal_log = refusal_log.clone();
        let conn_refusal_log = conn_refusal_log.clone();
        let per_peer_conns = connections.per_peer.clone();
        let hellos = connections.hellos.clone();
        let pairing = connections.pairing.clone();
        let hello_log = hello_log.clone();
        let pair_log = pair_log.clone();
        // Read before awaiting: on failure only the transport path is left to
        // tell callers apart (the TLS client certificate may never arrive).
        // The `Caller` text is built only if the handshake fails.
        let remote_addr = incoming.remote_addr();
        let validated = incoming.remote_addr_validated();
        tokio::spawn(async move {
            let _permit = permit;
            let conn = match incoming.await {
                Ok(conn) => conn,
                Err(e) => {
                    let caller = Caller::from_incoming_addr(&remote_addr, validated);
                    let log = if late_address_check(&remote_addr, validated, &e.to_string()) {
                        &late_check_log
                    } else {
                        &handshake_log
                    };
                    log_limited(log, &caller.key, |suppressed| {
                        handshake_failed_line(&caller, &e, suppressed)
                    });
                    return;
                }
            };
            if conn.alpn() == HELLO_ALPN {
                // Only offered with an allowlist; counts against the peer's
                // connection share like any other connection.
                match (
                    allow.as_ref(),
                    per_peer_conns.try_acquire(conn.remote_id()),
                    hellos.try_acquire_owned(),
                ) {
                    (Some(policy), Some(_peer_permit), Ok(_hello_permit)) => {
                        read_hello(conn, policy, &hello_log).await
                    }
                    _ => conn.close(ERR_BUSY.into(), b"busy"),
                }
                return;
            }
            if conn.alpn() == PAIR_ALPN {
                // Before the allowlist check: an unlisted device pairs to get
                // listed, in enforce mode too. Until it proves it holds an
                // offer it sits in the pairing's unproven pool, briefly.
                match (
                    allow.as_ref(),
                    pairing.as_ref(),
                    per_peer_conns.try_acquire(conn.remote_id()),
                ) {
                    (Some(policy), Some(pairing), Some(_peer_permit)) => {
                        pairing::serve_pair(
                            conn,
                            gateway_id,
                            pairing,
                            policy,
                            |key: String, line: String| {
                                log_limited(&pair_log, &key, |suppressed| {
                                    suppressed_suffix(line, suppressed)
                                })
                            },
                        )
                        .await
                    }
                    _ => conn.close(ERR_BUSY.into(), b"busy"),
                }
                return;
            }
            if conn.alpn() != alpn.as_slice() {
                conn.close(0u32.into(), b"unsupported alpn");
                return;
            }
            // The peer's node id is proven by the handshake; check it before
            // any stream (AllowPolicy logs and records it).
            if allow.as_ref().is_some_and(|a| !a.admit(&conn.remote_id())) {
                conn.close(ERR_NOT_ALLOWED.into(), b"not allowed");
                return;
            }
            // Per-node-id connection share, so one peer can't hold every
            // connection slot; the node id is only known after the handshake.
            let Some(_peer_permit) = per_peer_conns.try_acquire(conn.remote_id()) else {
                let peer = conn.remote_id();
                log_limited(&conn_refusal_log, &peer.to_string(), |suppressed| {
                    refused_connection_line(&peer.fmt_short(), suppressed)
                });
                conn.close(ERR_BUSY.into(), b"too many connections");
                return;
            };
            serve_connection(conn, target, streams, allow, allow_recheck, refusal_log).await;
        });
    }
}

/// A device's hello (`HELLO_ALPN`): one unidirectional stream of at most
/// `devices::MAX_HELLO_BYTES`, within `HELLO_TIMEOUT`. Anything else is
/// ignored. Then the connection closes.
async fn read_hello(conn: Connection, policy: &AllowPolicy, log: &StdMutex<LogLimiter>) {
    let bytes = tokio::time::timeout(HELLO_TIMEOUT, async {
        let mut recv = conn.accept_uni().await.ok()?;
        recv.read_to_end(devices::MAX_HELLO_BYTES).await.ok()
    })
    .await
    .ok()
    .flatten();
    let hello = bytes.as_deref().and_then(devices::DeviceHello::parse);
    let peer = conn.remote_id();
    // One journal line per hello, limited per node id and overall (L11).
    log_limited(log, &peer.to_string(), |suppressed| {
        suppressed_suffix(hello_line(&peer, hello.as_ref()), suppressed)
    });
    if let Some(hello) = hello {
        policy.describe(&peer, &hello);
    }
    conn.close(0u32.into(), b"thanks");
}

/// Who an incoming connection came from, as far as the transport knows.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Caller {
    /// Rate-limit key: the caller's IPv4 address or IPv6 /64 (not port:
    /// retries pick new ports; not the full IPv6 address: one host can hold a
    /// whole /64), or the relayed endpoint id.
    pub(crate) key: String,
    /// Log text, e.g. `direct <ip:port> (unvalidated)` or `relay <host> from <id>`.
    pub(crate) describe: String,
}

impl Caller {
    pub(crate) fn from_incoming_addr(addr: &IncomingAddr, validated: bool) -> Self {
        let validated = if validated { "" } else { " (unvalidated)" };
        match addr {
            IncomingAddr::Ip(sock) => Self {
                key: ip_key(sock.ip()),
                describe: format!("direct {sock}{validated}"),
            },
            // The relay frames each datagram with the sender's endpoint id
            // (authenticated to the relay), so it is known even if QUIC fails.
            IncomingAddr::Relay { url, endpoint_id } => {
                let id = endpoint_id.fmt_short();
                Self {
                    key: format!("relay:{id}"),
                    describe: format!("relay {} from {id}", url.host_str().unwrap_or("?")),
                }
            }
            other => Self {
                key: format!("other:{other:?}"),
                describe: format!("{other:?}"),
            },
        }
    }
}

/// Is this failed handshake a late packet of an address check? iroh asks its
/// relays which public address it has, and a reply that arrives after that
/// connection is gone looks like a new caller nobody can decrypt. A device
/// turned away is never one: devices don't call from the relays' port, and the
/// allowlist refuses them only after a completed handshake.
pub(crate) fn late_address_check(addr: &IncomingAddr, validated: bool, error: &str) -> bool {
    matches!(addr, IncomingAddr::Ip(sock) if sock.port() == RELAY_ADDRESS_CHECK_PORT)
        && !validated
        && error.contains("authentication failed")
}

/// `ip:<v4>` or `ip:<first 64 bits>::/64` for IPv6 (IPv4-mapped IPv6 counts as v4).
fn ip_key(ip: IpAddr) -> String {
    match ip.to_canonical() {
        IpAddr::V4(v4) => format!("ip:{v4}"),
        IpAddr::V6(v6) => {
            let s = v6.segments();
            let prefix = Ipv6Addr::new(s[0], s[1], s[2], s[3], 0, 0, 0, 0);
            format!("ip:{prefix}/64")
        }
    }
}

/// Print `line` unless `limiter` suppresses it for `key`, after any summary
/// that is due.
fn log_limited(limiter: &StdMutex<LogLimiter>, key: &str, line: impl FnOnce(u64) -> String) {
    let now = Instant::now();
    let (summary, decision) = match limiter.lock() {
        Ok(mut l) => (l.flush(now), l.check(key, now)),
        Err(_) => (None, LogDecision::Log { suppressed: 0 }),
    };
    if let Some(summary) = summary {
        eprintln!("{}", summary.line());
    }
    if let LogDecision::Log { suppressed } = decision {
        eprintln!("{}", line(suppressed));
    }
}

/// Why a stream was refused: one peer at its own cap, or the shared cap.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Refusal {
    PerPeer,
    Global,
}

impl Refusal {
    fn reason(self) -> &'static str {
        match self {
            Refusal::PerPeer => "max streams per peer reached",
            Refusal::Global => "max streams reached",
        }
    }

    /// Rate-limit key: one line per peer and reason per window.
    fn key(self, peer: &EndpointId) -> String {
        match self {
            Refusal::PerPeer => format!("peer:{peer}"),
            Refusal::Global => format!("global:{peer}"),
        }
    }
}

pub(crate) fn refused_stream_line(
    peer: &dyn std::fmt::Display,
    refusal: Refusal,
    suppressed: u64,
) -> String {
    let mut line = format!(
        "buzz-host-iroh: refusing stream from {peer}: {}",
        refusal.reason()
    );
    if suppressed > 0 {
        line.push_str(&format!(
            " [{suppressed} more like it suppressed since it was last logged or summarized]"
        ));
    }
    line
}

/// `line` plus the count of lines like it that were suppressed.
pub(crate) fn suppressed_suffix(mut line: String, suppressed: u64) -> String {
    if suppressed > 0 {
        line.push_str(&format!(
            " [{suppressed} more like it suppressed since it was last logged or summarized]"
        ));
    }
    line
}

/// The journal line for a device hello: its device code and what it says it
/// is (cleaned like the pending entry), never more.
pub(crate) fn hello_line(peer: &EndpointId, hello: Option<&devices::DeviceHello>) -> String {
    let code = devices::device_code(&peer.to_string());
    match hello {
        Some(h) => {
            let what = if h.description.is_empty() {
                "no description"
            } else {
                &h.description
            };
            let app = h
                .app
                .as_deref()
                .map(|a| format!(", app {}", log_safe(a)))
                .unwrap_or_default();
            format!(
                "buzz-host-iroh: hello from device {code} ({}{app})",
                log_safe(what)
            )
        }
        None => format!("buzz-host-iroh: hello from device {code} (unreadable)"),
    }
}

pub(crate) fn refused_connection_line(peer: &dyn std::fmt::Display, suppressed: u64) -> String {
    let mut line = format!(
        "buzz-host-iroh: refusing connection from {peer}: max connections per peer reached"
    );
    if suppressed > 0 {
        line.push_str(&format!(
            " [{suppressed} more like it suppressed since it was last logged or summarized]"
        ));
    }
    line
}

/// Every Unicode format (`Cf`) character, as of Unicode 17 (the same set as
/// JavaScript's `\p{Cf}`, which `server/gateway-devices.mjs` uses), plus the
/// unassigned U+2065 inside the invisible-operator block.
const FORMAT_CHARS: &[(char, char)] = &[
    ('\u{00AD}', '\u{00AD}'),
    ('\u{0600}', '\u{0605}'),
    ('\u{061C}', '\u{061C}'),
    ('\u{06DD}', '\u{06DD}'),
    ('\u{070F}', '\u{070F}'),
    ('\u{0890}', '\u{0891}'),
    ('\u{08E2}', '\u{08E2}'),
    ('\u{180E}', '\u{180E}'),
    ('\u{200B}', '\u{200F}'),
    ('\u{202A}', '\u{202E}'),
    ('\u{2060}', '\u{206F}'),
    ('\u{FEFF}', '\u{FEFF}'),
    ('\u{FFF9}', '\u{FFFB}'),
    ('\u{110BD}', '\u{110BD}'),
    ('\u{110CD}', '\u{110CD}'),
    ('\u{13430}', '\u{1343F}'),
    ('\u{1BCA0}', '\u{1BCA3}'),
    ('\u{1D173}', '\u{1D17A}'),
    ('\u{E0001}', '\u{E0001}'),
    ('\u{E0020}', '\u{E007F}'),
];

/// Not safe in a one-line log entry: a control (`Cc`) or format (`Cf`)
/// character, or a line or paragraph separator (U+2028, U+2029).
pub(crate) fn log_unsafe_char(ch: char) -> bool {
    ch.is_control()
        || matches!(ch, '\u{2028}' | '\u{2029}')
        || FORMAT_CHARS
            .binary_search_by(|&(lo, hi)| {
                if hi < ch {
                    std::cmp::Ordering::Less
                } else if lo > ch {
                    std::cmp::Ordering::Greater
                } else {
                    std::cmp::Ordering::Equal
                }
            })
            .is_ok()
}

/// `text` made safe for a one-line log entry: control, line-separator and
/// bidi/format characters become `?` (a peer can put a newline in a QUIC close
/// reason and forge a journal line), and it is cut to `LOG_TEXT_MAX_CHARS`
/// characters with a trailing `...`.
pub(crate) fn log_safe(text: &str) -> String {
    let mut out = String::with_capacity(text.len().min(LOG_TEXT_MAX_CHARS * 4));
    for (n, ch) in text.chars().enumerate() {
        if n == LOG_TEXT_MAX_CHARS {
            out.push_str("...");
            break;
        }
        out.push(if log_unsafe_char(ch) { '?' } else { ch });
    }
    out
}

pub(crate) fn handshake_failed_line(
    caller: &Caller,
    err: &dyn std::fmt::Display,
    suppressed: u64,
) -> String {
    let mut line = format!(
        "buzz-host-iroh: handshake failed ({}): {}",
        caller.describe,
        log_safe(&err.to_string())
    );
    if suppressed > 0 {
        line.push_str(&format!(
            " [{suppressed} more from this caller suppressed since it was last logged or summarized]"
        ));
    }
    line
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum LogDecision {
    /// Print, noting how many of this caller's lines were dropped since its
    /// last printed one.
    Log {
        suppressed: u64,
    },
    Suppress,
}

/// Events no caller line will report: dropped by the global cap, or pending
/// counts of callers that went quiet or that the limiter forgot.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct SuppressedSummary {
    /// What was counted, e.g. `handshake failures`.
    pub(crate) what: &'static str,
    pub(crate) count: u64,
    pub(crate) callers: usize,
    /// `callers` hit `LOG_LIMIT_MAX_CALLERS` and stopped counting.
    pub(crate) callers_capped: bool,
}

impl SuppressedSummary {
    pub(crate) fn line(&self) -> String {
        let plus = if self.callers_capped { "+" } else { "" };
        format!(
            "buzz-host-iroh: {} more {} from {}{plus} callers suppressed",
            self.count, self.what, self.callers
        )
    }
}

struct CallerEntry {
    /// When this caller last had a line printed or its count moved into a
    /// summary (the global cap dropped it); its window starts here.
    since: Instant,
    /// Events dropped since `since` and not yet in any line or summary.
    suppressed: u64,
}

/// Rate limit for repetitive log lines: at most one per caller key per
/// `window` (the next printed line carries the count dropped since the
/// previous one), and at most `max_lines` across all callers per window.
/// Everything the global cap drops, and the pending counts of callers that go
/// quiet or are pruned from the table, go into one summary line when the
/// window ends (`flush`); at most one summary per window. Memory is bounded by
/// `LOG_LIMIT_MAX_CALLERS`.
pub(crate) struct LogLimiter {
    what: &'static str,
    window: Duration,
    max_lines: u32,
    seen: HashMap<String, CallerEntry>,
    /// Start of the current global window; `None` until the next failure.
    window_start: Option<Instant>,
    lines_in_window: u32,
    dropped: u64,
    dropped_callers: HashSet<String>,
    dropped_callers_capped: bool,
}

impl LogLimiter {
    pub(crate) fn new(what: &'static str, window: Duration, max_lines: u32) -> Self {
        Self {
            what,
            window,
            max_lines,
            seen: HashMap::new(),
            window_start: None,
            lines_in_window: 0,
            dropped: 0,
            dropped_callers: HashSet::new(),
            dropped_callers_capped: false,
        }
    }

    /// End the global window if it is over (or none is open), returning the
    /// summary of what it dropped, if anything. Callers whose own window is
    /// over are forgotten, and their pending counts go into that summary, so
    /// a caller that goes quiet doesn't take its count with it. Call before
    /// `check` and periodically.
    pub(crate) fn flush(&mut self, now: Instant) -> Option<SuppressedSummary> {
        let window = self.window;
        if let Some(start) = self.window_start {
            if now.saturating_duration_since(start) < window {
                return None;
            }
        }
        let mut quiet = Vec::new();
        self.seen.retain(|key, entry| {
            let keep = now.saturating_duration_since(entry.since) < window;
            if !keep && entry.suppressed > 0 {
                quiet.push((key.clone(), entry.suppressed));
            }
            keep
        });
        for (key, count) in quiet {
            self.drop_into_summary(&key, count);
        }
        self.lines_in_window = 0;
        if self.dropped == 0 {
            self.window_start = None;
            return None;
        }
        // The summary opens the next window, so summaries come at most once
        // per window even when quiet callers expire one by one.
        self.window_start = Some(now);
        let summary = SuppressedSummary {
            what: self.what,
            count: std::mem::take(&mut self.dropped),
            callers: self.dropped_callers.len(),
            callers_capped: self.dropped_callers_capped,
        };
        self.dropped_callers.clear();
        self.dropped_callers_capped = false;
        Some(summary)
    }

    pub(crate) fn check(&mut self, key: &str, now: Instant) -> LogDecision {
        self.window_start.get_or_insert(now);
        let window = self.window;
        let pending = match self.seen.get_mut(key) {
            Some(entry) if now.saturating_duration_since(entry.since) < window => {
                entry.suppressed += 1;
                return LogDecision::Suppress;
            }
            Some(entry) => std::mem::take(&mut entry.suppressed),
            None => {
                self.make_room(now);
                0
            }
        };
        // This caller may print again. Its window restarts either way, so a
        // caller over the global cap stays quiet for a full window too.
        self.seen.insert(
            key.to_string(),
            CallerEntry {
                since: now,
                suppressed: 0,
            },
        );
        if self.lines_in_window >= self.max_lines {
            self.drop_into_summary(key, pending + 1);
            return LogDecision::Suppress;
        }
        self.lines_in_window += 1;
        LogDecision::Log {
            suppressed: pending,
        }
    }

    /// Keep the table under `LOG_LIMIT_MAX_CALLERS`: prune callers whose
    /// window is over, else forget everyone. Pending counts go to the summary.
    fn make_room(&mut self, now: Instant) {
        if self.seen.len() < LOG_LIMIT_MAX_CALLERS {
            return;
        }
        let window = self.window;
        let mut forgotten = Vec::new();
        self.seen.retain(|key, entry| {
            let keep = now.saturating_duration_since(entry.since) < window;
            if !keep && entry.suppressed > 0 {
                forgotten.push((key.clone(), entry.suppressed));
            }
            keep
        });
        if self.seen.len() >= LOG_LIMIT_MAX_CALLERS {
            // Still full of active callers: forget them all rather than grow.
            forgotten.extend(
                self.seen
                    .drain()
                    .filter(|(_, e)| e.suppressed > 0)
                    .map(|(k, e)| (k, e.suppressed)),
            );
        }
        for (key, count) in forgotten {
            self.drop_into_summary(&key, count);
        }
    }

    fn drop_into_summary(&mut self, key: &str, count: u64) {
        self.dropped += count;
        if self.dropped_callers.len() < LOG_LIMIT_MAX_CALLERS {
            self.dropped_callers.insert(key.to_string());
        } else if !self.dropped_callers.contains(key) {
            self.dropped_callers_capped = true;
        }
    }
}

/// The two stream caps: `--max-streams` shared by everyone, and
/// `--max-streams-per-peer` for each peer node id.
#[derive(Clone)]
struct StreamCaps {
    global: Arc<Semaphore>,
    per_peer: PeerSlots,
}

/// The two connection caps: `--max-streams` connections shared by everyone,
/// and `--max-conns-per-peer` for each peer node id.
#[derive(Clone)]
struct ConnCaps {
    global: Arc<Semaphore>,
    per_peer: PeerSlots,
    /// Hello connections being read (`MAX_CONCURRENT_HELLOS`).
    hellos: Arc<Semaphore>,
    /// Pairing offers and claims (only with an allowlist).
    pairing: Option<Arc<Pairing>>,
}

/// Per-peer counts behind `--max-streams-per-peer` (streams) and
/// `--max-conns-per-peer` (connections). An entry exists only while that peer
/// holds at least one slot, so memory is bounded by the global cap.
#[derive(Clone)]
pub(crate) struct PeerSlots {
    max_per_peer: usize,
    open: Arc<StdMutex<HashMap<EndpointId, usize>>>,
}

/// One open stream (or connection) of `peer`; dropping it releases the slot.
pub(crate) struct PeerSlotPermit {
    peer: EndpointId,
    open: Arc<StdMutex<HashMap<EndpointId, usize>>>,
}

impl PeerSlots {
    pub(crate) fn new(max_per_peer: usize) -> Self {
        Self {
            max_per_peer,
            open: Arc::new(StdMutex::new(HashMap::new())),
        }
    }

    /// One more slot for `peer`, or `None` at the per-peer cap.
    pub(crate) fn try_acquire(&self, peer: EndpointId) -> Option<PeerSlotPermit> {
        let mut open = self.open.lock().unwrap_or_else(|e| e.into_inner());
        let count = open.entry(peer).or_insert(0);
        if *count >= self.max_per_peer {
            return None;
        }
        *count += 1;
        Some(PeerSlotPermit {
            peer,
            open: self.open.clone(),
        })
    }

    #[cfg(test)]
    fn open_count(&self, peer: &EndpointId) -> Option<usize> {
        self.open
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(peer)
            .copied()
    }

    #[cfg(test)]
    fn peers(&self) -> usize {
        self.open.lock().unwrap_or_else(|e| e.into_inner()).len()
    }
}

impl Drop for PeerSlotPermit {
    fn drop(&mut self) {
        let mut open = self.open.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(count) = open.get_mut(&self.peer) {
            *count -= 1;
            if *count == 0 {
                open.remove(&self.peer);
            }
        }
    }
}

async fn serve_connection(
    conn: Connection,
    target: SocketAddr,
    streams: StreamCaps,
    allow: Option<Arc<AllowPolicy>>,
    allow_recheck: Duration,
    refusal_log: Arc<StdMutex<LogLimiter>>,
) {
    let peer = conn.remote_id().fmt_short();
    let remote_id = conn.remote_id();
    // A peer removed from the allowlist loses the whole connection (and every
    // stream on it, long-lived ones included): checked before each new stream
    // and every `allow_recheck` while the connection is open. In log mode it
    // stays, and that is logged once per connection.
    let mut would_revoke_logged = false;
    let mut still_allowed = || match allow.as_ref().map(|a| a.recheck(&remote_id)) {
        None | Some(Recheck::Allowed) => true,
        Some(Recheck::Revoke) => false,
        Some(Recheck::WouldRevoke) => {
            if !would_revoke_logged {
                would_revoke_logged = true;
                // Rate-limited like the refusals: a caller reconnecting over
                // and over must not get one line per connection.
                log_limited(
                    &refusal_log,
                    &format!("would-close {remote_id}"),
                    |suppressed| {
                        let more = if suppressed > 0 {
                            format!(" [{suppressed} more like it suppressed since it was last logged or summarized]")
                        } else {
                            String::new()
                        };
                        format!("buzz-host-iroh: would close {remote_id} (not in the allowlist; log-only mode, kept open){more}")
                    },
                );
            }
            true
        }
    };
    let revoke = || {
        eprintln!("buzz-host-iroh: closing {remote_id} (no longer in the allowlist)");
        conn.close(ERR_NOT_ALLOWED.into(), b"not allowed");
    };
    let mut recheck = tokio::time::interval(allow_recheck);
    recheck.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    recheck.tick().await; // the first tick is immediate; the handshake check just ran
    loop {
        let accepted = tokio::select! {
            accepted = conn.accept_bi() => accepted,
            _ = recheck.tick(), if allow.is_some() => {
                if !still_allowed() {
                    revoke();
                    return;
                }
                continue;
            }
        };
        let (mut send, mut recv) = match accepted {
            Ok(pair) => pair,
            Err(_) => return, // connection closed
        };
        if allow.is_some() && !still_allowed() {
            let _ = send.reset(ERR_NOT_ALLOWED.into());
            let _ = recv.stop(ERR_NOT_ALLOWED.into());
            revoke();
            return;
        }
        // Per-peer cap first, so a peer at its own cap never touches the
        // shared one. Both refuse the stream the same way; a per-peer permit
        // taken before a global refusal is dropped with it.
        let permits = match streams.per_peer.try_acquire(remote_id) {
            None => Err(Refusal::PerPeer),
            Some(peer_permit) => match streams.global.clone().try_acquire_owned() {
                Ok(permit) => Ok((permit, peer_permit)),
                Err(_) => Err(Refusal::Global),
            },
        };
        let permits = match permits {
            Ok(permits) => permits,
            Err(refusal) => {
                log_limited(&refusal_log, &refusal.key(&remote_id), |suppressed| {
                    refused_stream_line(&peer, refusal, suppressed)
                });
                let _ = send.reset(ERR_BUSY.into());
                let _ = recv.stop(ERR_BUSY.into());
                continue;
            }
        };
        tokio::spawn(async move {
            let _permits = permits;
            if let Err(e) = proxy_stream(send, recv, target).await {
                eprintln!(
                    "buzz-host-iroh: stream from {peer}: {}",
                    log_safe(&format!("{e:#}"))
                );
            }
        });
    }
}

async fn proxy_stream(
    mut send: SendStream,
    mut recv: RecvStream,
    target: SocketAddr,
) -> Result<()> {
    let tcp = match tokio::time::timeout(TARGET_CONNECT_TIMEOUT, TcpStream::connect(target)).await {
        Ok(Ok(tcp)) => tcp,
        Ok(Err(e)) => {
            let _ = send.reset(ERR_TARGET.into());
            let _ = recv.stop(ERR_TARGET.into());
            return Err(e).with_context(|| format!("connect {target}"));
        }
        Err(_) => {
            let _ = send.reset(ERR_TARGET.into());
            let _ = recv.stop(ERR_TARGET.into());
            bail!("connect {target}: timed out");
        }
    };
    let _ = tcp.set_nodelay(true);
    let mut tcp = tcp;
    let mut quic = tokio::io::join(recv, send);
    tokio::io::copy_bidirectional(&mut quic, &mut tcp).await?;
    Ok(())
}

// ---------- client dial mode (`buzz-host-iroh connect`) ----------

const DIAL_CONNECT_TIMEOUT: Duration = Duration::from_secs(15);

pub struct DialerConfig {
    pub endpoint_addr: EndpointAddr,
    pub expected_node_id: String,
    pub listen: SocketAddr,
    pub relay_mode: RelayMode,
    pub max_streams: usize,
    /// ALPN to dial: `ALPN`, or `GATEWAY_ALPN` for a gateway that uses it.
    pub alpn: Vec<u8>,
}

pub struct Dialer {
    endpoint: Endpoint,
    listener: TcpListener,
    local_addr: SocketAddr,
    endpoint_addr: EndpointAddr,
    alpn: Arc<Vec<u8>>,
    streams: Arc<Semaphore>,
}

impl Dialer {
    /// Verify the pinned node id, bind the loopback TCP listener, and create an
    /// ephemeral Iroh endpoint for dialing the remote peer.
    pub async fn bind(config: DialerConfig) -> Result<Self> {
        let actual_id = config.endpoint_addr.id.to_string();
        if actual_id != config.expected_node_id.trim() {
            bail!(
                "node id mismatch: expected {}, address has {actual_id}",
                config.expected_node_id.trim()
            );
        }
        let listener = TcpListener::bind(config.listen)
            .await
            .with_context(|| format!("bind loopback listener {}", config.listen))?;
        let local_addr = listener.local_addr()?;
        let endpoint = Endpoint::builder(presets::Minimal)
            .secret_key(SecretKey::generate())
            .relay_mode(config.relay_mode)
            .bind()
            .await
            .map_err(|e| anyhow!("bind iroh dialer endpoint: {e}"))?;
        Ok(Self {
            endpoint,
            listener,
            local_addr,
            endpoint_addr: config.endpoint_addr,
            alpn: Arc::new(config.alpn),
            streams: Arc::new(Semaphore::new(config.max_streams)),
        })
    }

    pub fn local_addr(&self) -> SocketAddr {
        self.local_addr
    }

    pub fn node_id(&self) -> String {
        self.endpoint_addr.id.to_string()
    }

    /// Forward each accepted loopback TCP connection over a bi-stream to the
    /// pinned remote Iroh endpoint until `shutdown` resolves.
    pub async fn run(self, shutdown: impl std::future::Future<Output = ()>) -> Result<()> {
        let shared_conn: Arc<Mutex<Option<Connection>>> = Arc::new(Mutex::new(None));
        let forward = async {
            loop {
                let (tcp, _) = match self.listener.accept().await {
                    Ok(pair) => pair,
                    Err(e) => {
                        eprintln!("buzz-host-iroh connect: accept failed: {e}");
                        break;
                    }
                };
                let Ok(permit) = self.streams.clone().try_acquire_owned() else {
                    eprintln!("buzz-host-iroh connect: refusing local socket: max streams reached");
                    drop(tcp);
                    continue;
                };
                let endpoint = self.endpoint.clone();
                let addr = self.endpoint_addr.clone();
                let shared = shared_conn.clone();
                let alpn = self.alpn.clone();
                tokio::spawn(async move {
                    let _permit = permit;
                    if let Err(e) = dial_and_proxy(tcp, endpoint, addr, &alpn, shared).await {
                        eprintln!(
                            "buzz-host-iroh connect: stream failed: {}",
                            log_safe(&format!("{e:#}"))
                        );
                    }
                });
            }
        };
        tokio::select! {
            _ = shutdown => {}
            _ = forward => {}
        }
        if let Some(conn) = shared_conn.lock().await.take() {
            conn.close(0u32.into(), b"shutdown");
        }
        let _ = tokio::time::timeout(Duration::from_secs(3), self.endpoint.close()).await;
        Ok(())
    }
}

async fn get_or_dial(
    endpoint: &Endpoint,
    addr: &EndpointAddr,
    alpn: &[u8],
    shared: &Arc<Mutex<Option<Connection>>>,
) -> Result<Connection> {
    let mut guard = shared.lock().await;
    if let Some(existing) = guard.as_ref() {
        if existing.close_reason().is_none() {
            return Ok(existing.clone());
        }
        *guard = None;
    }
    let conn = tokio::time::timeout(DIAL_CONNECT_TIMEOUT, endpoint.connect(addr.clone(), alpn))
        .await
        .map_err(|_| anyhow!("dial {} timed out", addr.id.fmt_short()))?
        .map_err(|e| anyhow!("dial {}: {e}", addr.id.fmt_short()))?;
    if conn.remote_id() != addr.id {
        conn.close(0u32.into(), b"node id mismatch");
        bail!(
            "node id mismatch after handshake: expected {}, got {}",
            addr.id,
            conn.remote_id()
        );
    }
    *guard = Some(conn.clone());
    Ok(conn)
}

async fn open_pinned_bi(
    endpoint: &Endpoint,
    addr: &EndpointAddr,
    alpn: &[u8],
    shared: &Arc<Mutex<Option<Connection>>>,
) -> Result<(SendStream, RecvStream)> {
    let conn = get_or_dial(endpoint, addr, alpn, shared).await?;
    match conn.open_bi().await {
        Ok(pair) => Ok(pair),
        Err(_) => {
            // Cached connection may have just dropped; clear and retry once.
            {
                let mut guard = shared.lock().await;
                if guard
                    .as_ref()
                    .is_some_and(|c| c.stable_id() == conn.stable_id())
                {
                    *guard = None;
                }
            }
            let fresh = get_or_dial(endpoint, addr, alpn, shared).await?;
            fresh
                .open_bi()
                .await
                .map_err(|e| anyhow!("open bi-stream: {e}"))
        }
    }
}

async fn dial_and_proxy(
    mut tcp: TcpStream,
    endpoint: Endpoint,
    addr: EndpointAddr,
    alpn: &[u8],
    shared: Arc<Mutex<Option<Connection>>>,
) -> Result<()> {
    let _ = tcp.set_nodelay(true);
    let (send, recv) = open_pinned_bi(&endpoint, &addr, alpn, &shared).await?;
    let mut quic = tokio::io::join(recv, send);
    tokio::io::copy_bidirectional(&mut tcp, &mut quic).await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    const W: Duration = Duration::from_secs(60);

    fn secs(n: u64) -> Duration {
        Duration::from_secs(n)
    }

    #[test]
    fn limiter_logs_once_per_window_and_reports_suppressed() {
        let mut l = LogLimiter::new("handshake failures", W, LOG_LIMIT_MAX_LINES);
        let t0 = Instant::now();
        assert_eq!(l.check("ip:a", t0), LogDecision::Log { suppressed: 0 });
        assert_eq!(l.check("ip:a", t0 + secs(1)), LogDecision::Suppress);
        assert_eq!(l.check("ip:a", t0 + secs(59)), LogDecision::Suppress);
        // A different caller is not affected.
        assert_eq!(
            l.check("ip:b", t0 + secs(2)),
            LogDecision::Log { suppressed: 0 }
        );
        assert_eq!(
            l.check("ip:a", t0 + secs(60)),
            LogDecision::Log { suppressed: 2 }
        );
        assert_eq!(
            l.check("ip:a", t0 + secs(200)),
            LogDecision::Log { suppressed: 0 }
        );
    }

    #[test]
    fn limiter_caps_lines_across_callers_and_summarizes_the_rest() {
        let mut l = LogLimiter::new("handshake failures", W, 3);
        let t0 = Instant::now();
        for i in 0..3 {
            assert_eq!(
                l.check(&format!("ip:{i}"), t0),
                LogDecision::Log { suppressed: 0 }
            );
        }
        // New callers over the global cap are dropped into the summary, and
        // so are repeats from a dropped caller once its own window is over.
        for i in 3..10 {
            assert_eq!(l.check(&format!("ip:{i}"), t0), LogDecision::Suppress);
        }
        assert_eq!(l.check("ip:9", t0 + secs(1)), LogDecision::Suppress);
        assert_eq!(l.flush(t0 + secs(59)), None, "window not over yet");
        let summary = l.flush(t0 + secs(60)).expect("summary at window end");
        assert_eq!(
            summary,
            SuppressedSummary {
                what: "handshake failures",
                count: 8,
                callers: 7,
                callers_capped: false
            }
        );
        assert_eq!(
            summary.line(),
            "buzz-host-iroh: 8 more handshake failures from 7 callers suppressed"
        );
        // ip:9's repeat inside its own window went into that summary (its
        // window was over), so its next line has nothing pending.
        assert_eq!(
            l.check("ip:9", t0 + secs(61)),
            LogDecision::Log { suppressed: 0 }
        );
        // Nothing dropped in the new window: no summary.
        assert_eq!(l.flush(t0 + secs(200)), None);
    }

    #[test]
    fn limiter_prunes_stale_callers_and_keeps_their_counts() {
        let mut l = LogLimiter::new("handshake failures", W, u32::MAX);
        let t0 = Instant::now();
        // Fill the table at t0; caller 0 has two suppressed failures pending.
        for i in 0..LOG_LIMIT_MAX_CALLERS {
            l.check(&format!("ip:{i}"), t0);
        }
        l.check("ip:0", t0 + secs(1));
        l.check("ip:0", t0 + secs(2));
        assert_eq!(l.seen.len(), LOG_LIMIT_MAX_CALLERS);

        // Half the callers fail again later, so they stay fresh.
        let t1 = t0 + secs(70);
        for i in (LOG_LIMIT_MAX_CALLERS / 2)..LOG_LIMIT_MAX_CALLERS {
            l.check(&format!("ip:{i}"), t1);
        }
        // A new caller after the first half went stale: `retain` drops only
        // the stale half, and ip:0's pending count moves to the summary.
        let t2 = t0 + secs(100);
        assert_eq!(l.check("ip:new", t2), LogDecision::Log { suppressed: 0 });
        assert_eq!(l.seen.len(), LOG_LIMIT_MAX_CALLERS / 2 + 1);
        assert!(!l.seen.contains_key("ip:0"));
        assert!(l
            .seen
            .contains_key(&format!("ip:{}", LOG_LIMIT_MAX_CALLERS - 1)));
        assert_eq!(
            l.flush(t2),
            Some(SuppressedSummary {
                what: "handshake failures",
                count: 2,
                callers: 1,
                callers_capped: false
            })
        );
    }

    #[test]
    fn limiter_stays_bounded_and_counts_forgotten_callers() {
        let mut l = LogLimiter::new("handshake failures", W, u32::MAX);
        let t0 = Instant::now();
        for i in 0..LOG_LIMIT_MAX_CALLERS {
            l.check(&format!("ip:{i}"), t0);
            l.check(&format!("ip:{i}"), t0); // one suppressed each
        }
        // All active: the next new caller forces a full reset.
        l.check("ip:new", t0);
        assert!(l.seen.len() <= LOG_LIMIT_MAX_CALLERS);
        for i in 0..(LOG_LIMIT_MAX_CALLERS * 3) {
            l.check(&format!("ip:more{i}"), t0);
        }
        assert!(l.seen.len() <= LOG_LIMIT_MAX_CALLERS);
        let summary = l.flush(t0 + W).expect("forgotten counts are reported");
        assert_eq!(summary.count, LOG_LIMIT_MAX_CALLERS as u64);
        assert_eq!(summary.callers, LOG_LIMIT_MAX_CALLERS);
    }

    #[test]
    fn caller_and_line_for_direct_and_relay() {
        let direct =
            Caller::from_incoming_addr(&IncomingAddr::Ip("127.0.0.1:4433".parse().unwrap()), false);
        assert_eq!(direct.key, "ip:127.0.0.1");
        assert_eq!(direct.describe, "direct 127.0.0.1:4433 (unvalidated)");

        let id = SecretKey::generate().public();
        let relay = Caller::from_incoming_addr(
            &IncomingAddr::Relay {
                url: "https://relay.example.org./".parse().unwrap(),
                endpoint_id: id,
            },
            true,
        );
        assert_eq!(relay.key, format!("relay:{}", id.fmt_short()));
        assert_eq!(
            relay.describe,
            format!("relay relay.example.org. from {}", id.fmt_short())
        );
        assert!(
            !relay.describe.contains(&id.to_string()),
            "full endpoint id must not be logged"
        );

        let line = handshake_failed_line(&relay, &"authentication failed", 3);
        assert_eq!(
            line,
            format!(
                "buzz-host-iroh: handshake failed (relay relay.example.org. from {}): authentication failed [3 more from this caller suppressed since it was last logged or summarized]",
                id.fmt_short()
            )
        );
        assert_eq!(
            handshake_failed_line(&direct, &"x", 0),
            "buzz-host-iroh: handshake failed (direct 127.0.0.1:4433 (unvalidated)): x"
        );
    }

    #[test]
    fn late_address_checks_are_counted_once_a_day_and_nothing_else_is() {
        const ERR: &str = "detected an error with protocol compliance that was not covered by more specific error codes: authentication failed";
        let ip = |s: &str| IncomingAddr::Ip(s.parse().unwrap());
        assert!(late_address_check(&ip("192.0.2.7:7842"), false, ERR));
        assert!(late_address_check(&ip("[2001:db8::1]:7842"), false, ERR));
        // Everybody else stays in the log.
        assert!(!late_address_check(&ip("192.0.2.7:4433"), false, ERR));
        assert!(!late_address_check(&ip("192.0.2.7:7842"), true, ERR));
        assert!(!late_address_check(
            &ip("192.0.2.7:7842"),
            false,
            "timed out"
        ));
        let relayed = IncomingAddr::Relay {
            url: "https://relay.example.org./".parse().unwrap(),
            endpoint_id: SecretKey::generate().public(),
        };
        assert!(!late_address_check(&relayed, false, ERR));

        // One every three minutes from two callers: no line, one count a day.
        let mut l = LogLimiter::new("late", LATE_CHECK_LOG_WINDOW, 0);
        let t0 = Instant::now();
        let mut summaries = Vec::new();
        for i in 0..(2 * 480u64) {
            let now = t0 + secs(i * 180);
            summaries.extend(l.flush(now));
            let key = if i % 2 == 0 { "ip:a" } else { "ip:b" };
            assert_eq!(l.check(key, now), LogDecision::Suppress);
        }
        summaries.extend(l.flush(t0 + secs(2 * 86_400)));
        summaries.extend(l.flush(t0 + secs(3 * 86_400)));
        assert!(summaries.len() <= 3, "{summaries:?}");
        assert_eq!(summaries.iter().map(|s| s.count).sum::<u64>(), 960);
    }

    #[test]
    fn ipv6_callers_share_a_key_per_64() {
        let a = Caller::from_incoming_addr(
            &IncomingAddr::Ip("[2001:db8:1:2:aaaa::1]:4433".parse().unwrap()),
            false,
        );
        let b = Caller::from_incoming_addr(
            &IncomingAddr::Ip("[2001:db8:1:2:bbbb::9]:5000".parse().unwrap()),
            true,
        );
        let other = Caller::from_incoming_addr(
            &IncomingAddr::Ip("[2001:db8:1:3::1]:4433".parse().unwrap()),
            false,
        );
        assert_eq!(a.key, "ip:2001:db8:1:2::/64");
        assert_eq!(a.key, b.key);
        assert_ne!(a.key, other.key);
        // The log line still shows the full address.
        assert_eq!(
            a.describe,
            "direct [2001:db8:1:2:aaaa::1]:4433 (unvalidated)"
        );
        // IPv4-mapped IPv6 is keyed as IPv4.
        let mapped = Caller::from_incoming_addr(
            &IncomingAddr::Ip("[::ffff:192.0.2.7]:1".parse().unwrap()),
            false,
        );
        assert_eq!(mapped.key, "ip:192.0.2.7");
    }

    #[test]
    fn peer_streams_cap_each_peer_and_forget_idle_ones() {
        let caps = PeerSlots::new(2);
        let a = SecretKey::generate().public();
        let b = SecretKey::generate().public();
        let a1 = caps.try_acquire(a).expect("a 1");
        let a2 = caps.try_acquire(a).expect("a 2");
        assert!(caps.try_acquire(a).is_none(), "a is at its cap");
        // Another peer is unaffected.
        let b1 = caps.try_acquire(b).expect("b 1");
        assert_eq!(caps.open_count(&a), Some(2));
        drop(a1);
        let a3 = caps.try_acquire(a).expect("a slot freed");
        drop((a2, a3));
        assert_eq!(caps.open_count(&a), None, "entry removed with last stream");
        drop(b1);
        assert_eq!(caps.peers(), 0);
    }

    #[test]
    fn limiter_reports_counts_of_callers_that_go_quiet() {
        let mut l = LogLimiter::new("handshake failures", W, LOG_LIMIT_MAX_LINES);
        let t0 = Instant::now();
        assert_eq!(l.check("ip:a", t0), LogDecision::Log { suppressed: 0 });
        assert_eq!(l.check("ip:a", t0 + secs(30)), LogDecision::Suppress);
        assert_eq!(l.check("ip:a", t0 + secs(40)), LogDecision::Suppress);
        // ip:a never fails again: its count still comes out once its window
        // (and the global one) is over.
        assert_eq!(l.flush(t0 + secs(59)), None);
        assert_eq!(
            l.flush(t0 + secs(60)),
            Some(SuppressedSummary {
                what: "handshake failures",
                count: 2,
                callers: 1,
                callers_capped: false
            })
        );
        assert!(l.seen.is_empty(), "the quiet caller is forgotten");
        assert_eq!(l.flush(t0 + secs(500)), None, "reported once");
    }

    #[test]
    fn limiter_reports_quiet_callers_after_the_global_window_closed() {
        let mut l = LogLimiter::new("handshake failures", W, LOG_LIMIT_MAX_LINES);
        let t0 = Instant::now();
        // ip:a logs late in a window and has one suppressed after it.
        l.check("ip:x", t0);
        assert_eq!(
            l.check("ip:a", t0 + secs(50)),
            LogDecision::Log { suppressed: 0 }
        );
        assert_eq!(l.check("ip:a", t0 + secs(55)), LogDecision::Suppress);
        // The global window ends with nothing dropped: no summary yet, and
        // no window stays open.
        assert_eq!(l.flush(t0 + secs(60)), None);
        assert_eq!(l.window_start, None);
        // ip:a's own window ends later; a periodic flush still reports it.
        assert_eq!(l.flush(t0 + secs(100)), None, "ip:a's window not over");
        let summary = l.flush(t0 + secs(110)).expect("ip:a's count reported");
        assert_eq!((summary.count, summary.callers), (1, 1));
    }

    #[test]
    fn limiter_summaries_come_at_most_once_per_window() {
        let mut l = LogLimiter::new("handshake failures", W, LOG_LIMIT_MAX_LINES);
        let t0 = Instant::now();
        for (i, at) in [0u64, 10, 20].iter().enumerate() {
            let key = format!("ip:{i}");
            l.check(&key, t0 + secs(*at));
            l.check(&key, t0 + secs(*at + 1)); // one pending each
        }
        // ip:0 is quiet from t0+60: its count opens the summary window.
        let first = l.flush(t0 + secs(61)).expect("ip:0 reported");
        assert_eq!(first.count, 1);
        // ip:1 and ip:2 expire within that window: held for the next summary.
        assert_eq!(l.flush(t0 + secs(85)), None);
        let second = l.flush(t0 + secs(121)).expect("the rest reported");
        assert_eq!((second.count, second.callers), (2, 2));
    }

    #[test]
    fn log_safe_strips_control_characters_and_caps_length() {
        assert_eq!(log_safe("plain reason"), "plain reason");
        assert_eq!(
            log_safe("bad\nbuzz-host-iroh: allowed x\r\u{1b}[31m\u{0}"),
            "bad?buzz-host-iroh: allowed x??[31m?"
        );
        assert_eq!(
            log_safe("a\u{2028}b\u{202E}c\u{2066}d\u{FEFF}e\u{85}"),
            "a?b?c?d?e?"
        );
        assert_eq!(log_safe("ünïcödé ok"), "ünïcödé ok");
        let long = "é".repeat(LOG_TEXT_MAX_CHARS + 50);
        let cut = log_safe(&long);
        assert_eq!(cut.chars().count(), LOG_TEXT_MAX_CHARS + 3);
        assert!(cut.ends_with("é..."));
        assert_eq!(
            log_safe(&"x".repeat(LOG_TEXT_MAX_CHARS)),
            "x".repeat(LOG_TEXT_MAX_CHARS)
        );
    }

    #[test]
    fn log_safe_covers_every_control_and_format_character() {
        // Cc, Cf and the line/paragraph separators, including the ones outside
        // the bidi blocks: Arabic letter mark, soft hyphen, Mongolian vowel
        // separator, interlinear annotation and tag characters.
        for ch in [
            '\u{0}',
            '\u{7F}',
            '\u{9F}',
            '\u{00AD}',
            '\u{0600}',
            '\u{061C}',
            '\u{06DD}',
            '\u{070F}',
            '\u{0890}',
            '\u{08E2}',
            '\u{180E}',
            '\u{200B}',
            '\u{200E}',
            '\u{2028}',
            '\u{2029}',
            '\u{202A}',
            '\u{2064}',
            '\u{2066}',
            '\u{206F}',
            '\u{FEFF}',
            '\u{FFF9}',
            '\u{FFFA}',
            '\u{FFFB}',
            '\u{110BD}',
            '\u{110CD}',
            '\u{13430}',
            '\u{1343F}',
            '\u{1BCA0}',
            '\u{1D173}',
            '\u{1D17A}',
            '\u{E0001}',
            '\u{E0020}',
            '\u{E0041}',
            '\u{E007F}',
        ] {
            assert!(log_unsafe_char(ch), "U+{:04X} is unsafe", ch as u32);
            assert_eq!(log_safe(&format!("a{ch}b")), "a?b");
        }
        // Neighbours of the ranges stay (letters, marks, symbols, space).
        for ch in [
            ' ',
            'a',
            '\u{00AC}',
            '\u{00AE}',
            '\u{0606}',
            '\u{061B}',
            '\u{061D}',
            '\u{180D}',
            '\u{180F}',
            '\u{2027}',
            '\u{202F}',
            '\u{FFF8}',
            '\u{FFFC}',
            '\u{FFFD}',
            '\u{E0000}',
            '\u{E0002}',
            '\u{E0080}',
            '\u{E0100}',
            'é',
            '😀',
        ] {
            assert!(!log_unsafe_char(ch), "U+{:04X} is safe", ch as u32);
        }
        // The table is sorted and disjoint (binary search depends on it).
        for pair in FORMAT_CHARS.windows(2) {
            assert!(pair[0].0 <= pair[0].1 && pair[0].1 < pair[1].0, "{pair:?}");
        }
    }

    #[test]
    fn handshake_failed_line_cannot_forge_a_second_line() {
        let direct =
            Caller::from_incoming_addr(&IncomingAddr::Ip("127.0.0.1:4433".parse().unwrap()), true);
        let reason = format!(
            "closed by peer: x\nbuzz-host-iroh: allowed {}{}",
            "a".repeat(64),
            "z".repeat(500)
        );
        let line = handshake_failed_line(&direct, &reason, 2);
        assert_eq!(line.lines().count(), 1, "{line}");
        assert!(line.starts_with("buzz-host-iroh: handshake failed (direct 127.0.0.1:4433): closed by peer: x?buzz-host-iroh: allowed "));
        assert!(line.ends_with(
            "... [2 more from this caller suppressed since it was last logged or summarized]"
        ));
        assert!(line.len() < 400);
    }

    #[test]
    fn refused_connection_lines() {
        assert_eq!(
            refused_connection_line(&"abc", 0),
            "buzz-host-iroh: refusing connection from abc: max connections per peer reached"
        );
        assert_eq!(
            refused_connection_line(&"abc", 4),
            "buzz-host-iroh: refusing connection from abc: max connections per peer reached [4 more like it suppressed since it was last logged or summarized]"
        );
    }

    #[test]
    fn refused_stream_lines_are_limited_per_peer_and_reason() {
        let peer = SecretKey::generate().public();
        let mut l = LogLimiter::new("refused streams", W, LOG_LIMIT_MAX_LINES);
        let t0 = Instant::now();
        let per_peer = Refusal::PerPeer.key(&peer);
        let global = Refusal::Global.key(&peer);
        assert_ne!(per_peer, global);
        assert_eq!(l.check(&per_peer, t0), LogDecision::Log { suppressed: 0 });
        assert_eq!(l.check(&global, t0), LogDecision::Log { suppressed: 0 });
        for _ in 0..100 {
            assert_eq!(l.check(&per_peer, t0 + secs(1)), LogDecision::Suppress);
        }
        let summary = l.flush(t0 + W).expect("summary");
        assert_eq!(
            summary.line(),
            "buzz-host-iroh: 100 more refused streams from 1 callers suppressed"
        );
        assert_eq!(
            refused_stream_line(&"abc", Refusal::PerPeer, 0),
            "buzz-host-iroh: refusing stream from abc: max streams per peer reached"
        );
        assert_eq!(
            refused_stream_line(&"abc", Refusal::Global, 3),
            "buzz-host-iroh: refusing stream from abc: max streams reached [3 more like it suppressed since it was last logged or summarized]"
        );
    }
}
