//! buzz-host-iroh: an Iroh QUIC endpoint that proxies each bi-stream on ALPN
//! `buzz-host/ws/1` raw and bidirectionally to buzz-host's token listener
//! (`127.0.0.1:<guestPort>`).
//!
//! The bridge adds no authentication of its own: the guest listener already
//! requires an access token (`bha_` / `bhg_`) or a single-use desktop ticket on
//! every socket, never trusts Tailscale headers, and enforces idle timeouts and
//! fragment caps. The bridge only bounds its own resource use (`--max-streams`).
//!
//! `buzz-host-iroh gateway` runs the same byte pipe as a separate process with
//! its own key (so its own node id), meant for a loopback TLS front door rather
//! than buzz-host's guest listener. It can accept a separate ALPN
//! (`buzz-gateway/tls/1`) and can refuse every peer whose node id is not in an
//! allowlist file. It is never started by buzz-host; see docs/iroh-gateway.md.

use std::{
    collections::{HashMap, HashSet},
    fs,
    io::Write,
    net::SocketAddr,
    path::{Path, PathBuf},
    sync::{Arc, Mutex as StdMutex},
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

use anyhow::{anyhow, bail, Context, Result};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
use iroh::{
    endpoint::{presets, Connection, IncomingAddr, RecvStream, SendStream},
    Endpoint, EndpointAddr, EndpointId, RelayMode, RelayUrl, SecretKey, Watcher,
};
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
/// Relay policy, shared with buzz-app's mesh transport.
pub const RELAYS_ENV: &str = "BUZZ_MESH_IROH_RELAYS";
pub const DEFAULT_MAX_STREAMS: usize = 128;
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
/// At most one `handshake failed` line per caller per this window.
pub const HANDSHAKE_LOG_WINDOW: Duration = Duration::from_secs(60);
/// Callers tracked by `HandshakeLogLimiter` before stale ones are pruned.
const HANDSHAKE_LOG_MAX_CALLERS: usize = 1024;

pub const USAGE: &str = "\
usage:
  buzz-host-iroh --target <127.0.0.1:port|[::1]:port> --key-file <path> --addr-file <path> [--max-streams <n>]
  buzz-host-iroh connect --addr <endpointAddr> --node-id <id> [--listen 127.0.0.1:0] [--max-streams <n>] [--alpn <alpn>]
  buzz-host-iroh gateway --target <127.0.0.1:port|[::1]:port> --key-file <path> --addr-file <path> [--max-streams <n>] [--alpn <alpn>] [--allow-file <path>]

Proxies Iroh QUIC bi-streams on ALPN buzz-host/ws/1 between loopback TCP and a peer endpoint.
gateway: same pipe with its own key; --alpn buzz-gateway/tls/1 accepts only that ALPN instead;
--allow-file accepts only the node ids listed in that file (one per line, # comments, re-read
for every connection and stream and every 5 s, so a removed peer is disconnected; a missing or unreadable file refuses everyone).
Relays: BUZZ_MESH_IROH_RELAYS=0 (direct only) | unset/1/default (n0 relays) | https://a,https://b (custom)";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Args {
    pub target: SocketAddr,
    pub key_file: PathBuf,
    pub addr_file: PathBuf,
    pub max_streams: usize,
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
    let mut target = None;
    let mut key_file = None;
    let mut addr_file = None;
    let mut max_streams = DEFAULT_MAX_STREAMS;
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
    Ok(Some(GatewayArgs {
        serve: Args {
            target: target.ok_or_else(|| anyhow!("--target is required"))?,
            key_file: key_file.ok_or_else(|| anyhow!("--key-file is required"))?,
            addr_file: addr_file.ok_or_else(|| anyhow!("--addr-file is required"))?,
            max_streams,
        },
        alpn,
        allow_file,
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
    let nanos = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().subsec_nanos();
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
                anyhow!("{} must hold exactly 32 bytes, found {}", path.display(), bytes.len())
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
        updated_at: SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_secs(),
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
    pub addr_file: PathBuf,
    /// The one ALPN to accept: `ALPN`, or `GATEWAY_ALPN` for a gateway.
    pub alpn: Vec<u8>,
    /// Gateway allowlist (`peer_allowed`). `None` admits every peer.
    pub allow_file: Option<PathBuf>,
    /// How often open connections re-check `allow_file` (`ALLOW_RECHECK_INTERVAL`).
    pub allow_recheck: Duration,
}

impl BridgeConfig {
    /// buzz-host's own bridge: `ALPN`, no allowlist.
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
            addr_file,
            alpn: ALPN.to_vec(),
            allow_file: None,
            allow_recheck: ALLOW_RECHECK_INTERVAL,
        }
    }
}

pub struct Bridge {
    endpoint: Endpoint,
    target: SocketAddr,
    relay_disabled: bool,
    addr_file: PathBuf,
    alpn: Arc<Vec<u8>>,
    allow_file: Option<Arc<PathBuf>>,
    allow_recheck: Duration,
    streams: Arc<Semaphore>,
    connections: Arc<Semaphore>,
}

impl Bridge {
    /// Bind the endpoint. No address lookup service is configured: the
    /// endpoint address travels to clients in `iroh-addr.json`, so nothing is
    /// published to third-party DNS.
    pub async fn bind(config: BridgeConfig) -> Result<Self> {
        let relay_disabled = matches!(config.relay_mode, RelayMode::Disabled);
        let endpoint = Endpoint::builder(presets::Minimal)
            .secret_key(config.secret_key)
            .alpns(vec![config.alpn.clone()])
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
            allow_file: config.allow_file.map(Arc::new),
            allow_recheck: config.allow_recheck.max(Duration::from_millis(10)),
            streams: Arc::new(Semaphore::new(config.max_streams)),
            // Idle connections are cheap but not free: cap them like streams.
            connections: Arc::new(Semaphore::new(config.max_streams)),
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
            self.allow_file.clone(),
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
    if !relay_disabled && tokio::time::timeout(ONLINE_TIMEOUT, endpoint.online()).await.is_err() {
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
    allow_file: Option<Arc<PathBuf>>,
    allow_recheck: Duration,
    streams: Arc<Semaphore>,
    connections: Arc<Semaphore>,
) {
    let handshake_log = Arc::new(StdMutex::new(HandshakeLogLimiter::new(
        HANDSHAKE_LOG_WINDOW,
    )));
    while let Some(incoming) = endpoint.accept().await {
        let Ok(permit) = connections.clone().try_acquire_owned() else {
            incoming.refuse();
            continue;
        };
        let streams = streams.clone();
        let alpn = alpn.clone();
        let allow_file = allow_file.clone();
        let handshake_log = handshake_log.clone();
        // Read before awaiting: on failure only the transport path is left to
        // tell callers apart (the TLS client certificate may never arrive).
        let caller =
            Caller::from_incoming_addr(&incoming.remote_addr(), incoming.remote_addr_validated());
        tokio::spawn(async move {
            let _permit = permit;
            let conn = match incoming.await {
                Ok(conn) => conn,
                Err(e) => {
                    let decision = handshake_log
                        .lock()
                        .map(|mut l| l.check(&caller.key, Instant::now()))
                        .unwrap_or(LogDecision::Log { suppressed: 0 });
                    if let LogDecision::Log { suppressed } = decision {
                        eprintln!("{}", handshake_failed_line(&caller, &e, suppressed));
                    }
                    return;
                }
            };
            if conn.alpn() != alpn.as_slice() {
                conn.close(0u32.into(), b"unsupported alpn");
                return;
            }
            // The peer's node id is proven by the handshake; check it before any stream.
            if !peer_allowed(
                allow_file.as_deref().map(PathBuf::as_path),
                &conn.remote_id(),
            ) {
                eprintln!(
                    "buzz-host-iroh: refused {} (not in the allowlist)",
                    conn.remote_id()
                );
                conn.close(ERR_NOT_ALLOWED.into(), b"not allowed");
                return;
            }
            serve_connection(conn, target, streams, allow_file, allow_recheck).await;
        });
    }
}

/// Who an incoming connection came from, as far as the transport knows.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Caller {
    /// Rate-limit key: the caller's IP (not port: retries pick new ports) or
    /// relayed endpoint id.
    pub key: String,
    /// Log text, e.g. `direct <ip:port> (unvalidated)` or `relay <host> from <id>`.
    pub describe: String,
}

impl Caller {
    pub fn from_incoming_addr(addr: &IncomingAddr, validated: bool) -> Self {
        let validated = if validated { "" } else { " (unvalidated)" };
        match addr {
            IncomingAddr::Ip(sock) => Self {
                key: format!("ip:{}", sock.ip()),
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

pub fn handshake_failed_line(
    caller: &Caller,
    err: &dyn std::fmt::Display,
    suppressed: u64,
) -> String {
    let mut line = format!(
        "buzz-host-iroh: handshake failed ({}): {err}",
        caller.describe
    );
    if suppressed > 0 {
        line.push_str(&format!(
            " [{suppressed} more from this caller suppressed in the last {}s]",
            HANDSHAKE_LOG_WINDOW.as_secs()
        ));
    }
    line
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LogDecision {
    /// Print, noting how many lines were dropped since the last one printed.
    Log {
        suppressed: u64,
    },
    Suppress,
}

/// At most one log line per key per `window`; the next printed line carries
/// the count of dropped ones.
pub struct HandshakeLogLimiter {
    window: Duration,
    seen: HashMap<String, (Instant, u64)>,
}

impl HandshakeLogLimiter {
    pub fn new(window: Duration) -> Self {
        Self {
            window,
            seen: HashMap::new(),
        }
    }

    pub fn check(&mut self, key: &str, now: Instant) -> LogDecision {
        if let Some((last, suppressed)) = self.seen.get_mut(key) {
            if now.saturating_duration_since(*last) < self.window {
                *suppressed += 1;
                return LogDecision::Suppress;
            }
            let dropped = std::mem::take(suppressed);
            *last = now;
            return LogDecision::Log {
                suppressed: dropped,
            };
        }
        if self.seen.len() >= HANDSHAKE_LOG_MAX_CALLERS {
            let window = self.window;
            self.seen
                .retain(|_, (last, _)| now.saturating_duration_since(*last) < window);
            if self.seen.len() >= HANDSHAKE_LOG_MAX_CALLERS {
                // Still full of active callers: forget them all rather than grow.
                self.seen.clear();
            }
        }
        self.seen.insert(key.to_string(), (now, 0));
        LogDecision::Log { suppressed: 0 }
    }
}

async fn serve_connection(
    conn: Connection,
    target: SocketAddr,
    streams: Arc<Semaphore>,
    allow_file: Option<Arc<PathBuf>>,
    allow_recheck: Duration,
) {
    let peer = conn.remote_id().fmt_short();
    let remote_id = conn.remote_id();
    // A peer removed from the allowlist loses the whole connection (and every
    // stream on it, long-lived ones included): checked before each new stream
    // and every `allow_recheck` while the connection is open.
    let still_allowed = || peer_allowed(allow_file.as_deref().map(PathBuf::as_path), &remote_id);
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
            _ = recheck.tick(), if allow_file.is_some() => {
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
        if allow_file.is_some() && !still_allowed() {
            let _ = send.reset(ERR_NOT_ALLOWED.into());
            let _ = recv.stop(ERR_NOT_ALLOWED.into());
            revoke();
            return;
        }
        let Ok(permit) = streams.clone().try_acquire_owned() else {
            eprintln!("buzz-host-iroh: refusing stream from {peer}: max streams reached");
            let _ = send.reset(ERR_BUSY.into());
            let _ = recv.stop(ERR_BUSY.into());
            continue;
        };
        let peer = peer.clone();
        tokio::spawn(async move {
            let _permit = permit;
            if let Err(e) = proxy_stream(send, recv, target).await {
                eprintln!("buzz-host-iroh: stream from {peer}: {e:#}");
            }
        });
    }
}

async fn proxy_stream(mut send: SendStream, mut recv: RecvStream, target: SocketAddr) -> Result<()> {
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
                        eprintln!("buzz-host-iroh connect: stream failed: {e:#}");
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
                if guard.as_ref().is_some_and(|c| c.stable_id() == conn.stable_id()) {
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

    #[test]
    fn limiter_logs_once_per_window_and_reports_suppressed() {
        let mut l = HandshakeLogLimiter::new(Duration::from_secs(60));
        let t0 = Instant::now();
        assert_eq!(l.check("ip:a", t0), LogDecision::Log { suppressed: 0 });
        assert_eq!(
            l.check("ip:a", t0 + Duration::from_secs(1)),
            LogDecision::Suppress
        );
        assert_eq!(
            l.check("ip:a", t0 + Duration::from_secs(59)),
            LogDecision::Suppress
        );
        // A different caller is not affected.
        assert_eq!(
            l.check("ip:b", t0 + Duration::from_secs(2)),
            LogDecision::Log { suppressed: 0 }
        );
        assert_eq!(
            l.check("ip:a", t0 + Duration::from_secs(60)),
            LogDecision::Log { suppressed: 2 }
        );
        assert_eq!(
            l.check("ip:a", t0 + Duration::from_secs(200)),
            LogDecision::Log { suppressed: 0 }
        );
    }

    #[test]
    fn limiter_stays_bounded() {
        let mut l = HandshakeLogLimiter::new(Duration::from_secs(60));
        let t0 = Instant::now();
        for i in 0..(HANDSHAKE_LOG_MAX_CALLERS * 3) {
            l.check(&format!("ip:{i}"), t0);
        }
        assert!(l.seen.len() <= HANDSHAKE_LOG_MAX_CALLERS);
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
                "buzz-host-iroh: handshake failed (relay relay.example.org. from {}): authentication failed [3 more from this caller suppressed in the last 60s]",
                id.fmt_short()
            )
        );
        assert_eq!(
            handshake_failed_line(&direct, &"x", 0),
            "buzz-host-iroh: handshake failed (direct 127.0.0.1:4433 (unvalidated)): x"
        );
    }
}
