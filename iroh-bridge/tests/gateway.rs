//! `buzz-host-iroh gateway`: its own ALPN, the peer allowlist, and argument parsing.

use std::{
    fs,
    net::SocketAddr,
    path::{Path, PathBuf},
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use buzz_host_iroh::{
    decode_endpoint_addr, devices::read_book, parse_allowlist, parse_args, parse_command,
    parse_connect_args, parse_gateway_args, peer_allowed, AddrRecord, AllowMode, Bridge,
    BridgeConfig, Command, Dialer, DialerConfig, ALPN, DEFAULT_MAX_CONNS_PER_PEER,
    DEFAULT_MAX_STREAMS, DEFAULT_MAX_STREAMS_PER_PEER, GATEWAY_ALPN, HELLO_ALPN,
};
use iroh::{endpoint::presets, Endpoint, RelayMode, SecretKey};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpListener,
    sync::oneshot,
};

struct TempDir(PathBuf);

impl TempDir {
    fn new(prefix: &str) -> Self {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!(
            "buzz-host-iroh-gw-{prefix}-{}-{nanos}",
            std::process::id()
        ));
        fs::create_dir_all(&dir).expect("create temp dir");
        Self(dir)
    }

    fn path(&self) -> &Path {
        &self.0
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

#[test]
fn gateway_args_parse_with_defaults_and_options() {
    let base = [
        "gateway",
        "--target",
        "127.0.0.1:8443",
        "--key-file",
        "/tmp/gw.key",
        "--addr-file",
        "/tmp/gateway-addr.json",
    ];
    match parse_command(base).expect("valid").expect("some") {
        Command::Gateway(g) => {
            assert_eq!(
                g.serve.target,
                "127.0.0.1:8443".parse::<SocketAddr>().unwrap()
            );
            assert_eq!(g.serve.key_file, PathBuf::from("/tmp/gw.key"));
            assert_eq!(g.serve.addr_file, PathBuf::from("/tmp/gateway-addr.json"));
            assert_eq!(g.serve.max_streams, DEFAULT_MAX_STREAMS);
            // Gateway peers are untrusted: a per-peer share by default.
            assert_eq!(g.serve.max_streams_per_peer, DEFAULT_MAX_STREAMS_PER_PEER);
            assert_eq!(g.serve.max_conns_per_peer, DEFAULT_MAX_CONNS_PER_PEER);
            // Off by default: today's ALPN, no allowlist.
            assert_eq!(g.alpn, ALPN.to_vec());
            assert_eq!(g.allow_file, None);
            assert_eq!(g.allow_mode, AllowMode::Enforce);
            assert_eq!(g.pending_file, None);
        }
        other => panic!("expected Gateway, got {other:?}"),
    }

    let g = parse_gateway_args([
        "--target=[::1]:8443",
        "--key-file=/k",
        "--addr-file=/a",
        "--alpn",
        "buzz-gateway/tls/1",
        "--allow-file",
        "/etc/friends",
        "--max-streams=32",
        "--max-streams-per-peer=8",
    ])
    .expect("valid")
    .expect("some");
    assert_eq!(g.alpn, GATEWAY_ALPN.to_vec());
    assert_eq!(g.allow_file, Some(PathBuf::from("/etc/friends")));
    assert_eq!(g.serve.max_streams, 32);
    assert_eq!(g.serve.max_streams_per_peer, 8);
    // The default share never exceeds a smaller --max-streams.
    let small = parse_gateway_args([
        "--target=127.0.0.1:1",
        "--key-file=/k",
        "--addr-file=/a",
        "--max-streams=8",
    ])
    .expect("valid")
    .expect("some");
    assert_eq!(small.serve.max_streams_per_peer, 8);
    let tiny = parse_gateway_args([
        "--target=127.0.0.1:1",
        "--key-file=/k",
        "--addr-file=/a",
        "--max-streams=2",
    ])
    .expect("valid")
    .expect("some");
    assert_eq!(
        tiny.serve.max_conns_per_peer, 2,
        "default never above --max-streams"
    );

    let ok = [
        "--target",
        "127.0.0.1:1",
        "--key-file",
        "/k",
        "--addr-file",
        "/a",
    ];
    let with = |extra: &[&str]| {
        let mut v: Vec<String> = ok.iter().map(|s| s.to_string()).collect();
        v.extend(extra.iter().map(|s| s.to_string()));
        parse_gateway_args(v)
    };
    assert!(with(&["--alpn", "h2"]).is_err(), "unknown ALPN");
    assert_eq!(
        with(&["--max-conns-per-peer", "2"])
            .unwrap()
            .unwrap()
            .serve
            .max_conns_per_peer,
        2
    );
    for bad in [
        &["--max-conns-per-peer=0"][..],
        &["--max-conns-per-peer=x"],
        &["--max-conns-per-peer=129"],
        &["--max-streams=8", "--max-conns-per-peer=9"],
    ] {
        assert!(with(bad).is_err(), "expected {bad:?} to be rejected");
    }
    assert!(with(&["--allow-file", " "]).is_err(), "empty allow file");
    // --allow-mode / --pending-file: only with an allowlist.
    let g = with(&[
        "--allow-file",
        "/c/allow",
        "--allow-mode",
        "log",
        "--pending-file=/c/p.json",
    ])
    .expect("valid")
    .expect("some");
    assert_eq!(g.allow_mode, AllowMode::Log);
    assert_eq!(g.pending_file, Some(PathBuf::from("/c/p.json")));
    assert_eq!(
        with(&["--allow-file", "/c/allow", "--allow-mode", "enforce"])
            .unwrap()
            .unwrap()
            .allow_mode,
        AllowMode::Enforce
    );
    assert!(with(&["--allow-file", "/c/allow", "--allow-mode", "off"]).is_err());
    assert!(
        with(&["--allow-mode", "log"]).is_err(),
        "log mode needs --allow-file"
    );
    assert!(
        with(&["--pending-file", "/p"]).is_err(),
        "pending file needs --allow-file"
    );
    // The gateway's target is loopback only, like the bridge's.
    assert!(parse_gateway_args([
        "--target",
        "0.0.0.0:443",
        "--key-file",
        "/k",
        "--addr-file",
        "/a"
    ])
    .is_err());
    assert!(parse_gateway_args([
        "--target",
        "100.64.0.1:443",
        "--key-file",
        "/k",
        "--addr-file",
        "/a"
    ])
    .is_err());
    assert!(
        parse_gateway_args(["--target", "127.0.0.1:443", "--addr-file", "/a"]).is_err(),
        "needs its own key file"
    );
    assert_eq!(parse_command(["gateway", "--help"]).expect("help"), None);

    // Gateway-only flags stay out of buzz-host's own serve mode.
    let mut serve: Vec<&str> = ok.to_vec();
    serve.extend(["--allow-file", "/x"]);
    assert!(parse_args(serve).is_err());
    let mut serve: Vec<&str> = ok.to_vec();
    serve.extend(["--allow-mode", "log"]);
    assert!(parse_args(serve).is_err());
    let mut serve: Vec<&str> = ok.to_vec();
    serve.extend(["--alpn", "buzz-gateway/tls/1"]);
    assert!(parse_args(serve).is_err());

    // Dialers can pick the gateway ALPN.
    let c = parse_connect_args([
        "--addr",
        "a",
        "--node-id",
        "b",
        "--alpn",
        "buzz-gateway/tls/1",
    ])
    .expect("valid")
    .expect("some");
    assert_eq!(c.alpn, GATEWAY_ALPN.to_vec());
    assert_eq!(
        parse_connect_args(["--addr", "a", "--node-id", "b"])
            .unwrap()
            .unwrap()
            .alpn,
        ALPN.to_vec()
    );
}

#[test]
fn allowlist_parsing_and_fail_closed() {
    let a = SecretKey::generate().public();
    let b = SecretKey::generate().public();
    let c = SecretKey::generate().public();
    let text = format!("# friends\n{a}\n\n  {b}   # laptop\n");
    let ids = parse_allowlist(&text).expect("valid list");
    assert_eq!(ids.len(), 2);
    assert!(ids.contains(&a) && ids.contains(&b) && !ids.contains(&c));
    assert!(parse_allowlist("").expect("empty ok").is_empty());
    // A typo is an error, not a silently shorter list.
    let err = parse_allowlist(&format!("{a}\nnot-a-node-id\n"))
        .unwrap_err()
        .to_string();
    assert!(err.contains("line 2"), "{err}");

    let dir = TempDir::new("allow");
    let file = dir.path().join("allow");
    // No allowlist configured: everyone may connect (the relay signs people in).
    assert!(peer_allowed(None, &c));
    // Configured but missing: nobody.
    assert!(!peer_allowed(Some(&file), &a));
    fs::write(&file, &text).unwrap();
    assert!(peer_allowed(Some(&file), &a));
    assert!(!peer_allowed(Some(&file), &c));
    // Invalid content: nobody, not even listed ids.
    fs::write(&file, format!("{a}\ngarbage\n")).unwrap();
    assert!(!peer_allowed(Some(&file), &a));
    // Empty file: nobody.
    fs::write(&file, "# nobody yet\n").unwrap();
    assert!(!peer_allowed(Some(&file), &a));
}

async fn wait_for_addr_file(path: &Path) -> AddrRecord {
    for _ in 0..200 {
        if let Ok(text) = fs::read_to_string(path) {
            if let Ok(record) = serde_json::from_str::<AddrRecord>(&text) {
                return record;
            }
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    panic!("addr file {} was not written in time", path.display());
}

async fn echo_server() -> (SocketAddr, tokio::task::JoinHandle<()>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind tcp");
    let addr = listener.local_addr().unwrap();
    let task = tokio::spawn(async move {
        while let Ok((mut sock, _)) = listener.accept().await {
            tokio::spawn(async move {
                let mut buf = [0u8; 4096];
                loop {
                    match sock.read(&mut buf).await {
                        Ok(0) | Err(_) => break,
                        Ok(n) => {
                            if sock.write_all(&buf[..n]).await.is_err() {
                                break;
                            }
                        }
                    }
                }
            });
        }
    });
    (addr, task)
}

async fn client(key: SecretKey) -> Endpoint {
    Endpoint::builder(presets::Minimal)
        .secret_key(key)
        .relay_mode(RelayMode::Disabled)
        .bind()
        .await
        .expect("bind client")
}

/// Open a stream, send `payload`, and return what comes back (or the error).
async fn round_trip(
    endpoint: &Endpoint,
    addr: iroh::EndpointAddr,
    alpn: &[u8],
    payload: &[u8],
) -> Result<Vec<u8>, String> {
    let conn = tokio::time::timeout(Duration::from_secs(10), endpoint.connect(addr, alpn))
        .await
        .map_err(|_| "connect timeout".to_string())?
        .map_err(|e| format!("connect: {e}"))?;
    let result = async {
        let (mut send, mut recv) = conn.open_bi().await.map_err(|e| format!("open: {e}"))?;
        send.write_all(payload)
            .await
            .map_err(|e| format!("write: {e}"))?;
        send.finish().map_err(|e| format!("finish: {e}"))?;
        tokio::time::timeout(Duration::from_secs(5), recv.read_to_end(1024))
            .await
            .map_err(|_| "read timeout".to_string())?
            .map_err(|e| format!("read: {e}"))
    }
    .await;
    let reason = conn.close_reason().map(|r| r.to_string());
    conn.close(0u32.into(), b"done");
    result.map_err(|e| format!("{e} (close: {reason:?})"))
}

#[tokio::test]
async fn gateway_uses_its_alpn_and_admits_only_allowlisted_peers() {
    let dir = TempDir::new("e2e");
    let addr_file = dir.path().join("gateway-addr.json");
    let allow_file = dir.path().join("allow");
    let (target, echo) = echo_server().await;

    let friend_key = SecretKey::generate();
    let stranger_key = SecretKey::generate();
    fs::write(&allow_file, format!("{}\n", friend_key.public())).unwrap();

    let gateway_key = SecretKey::generate();
    let gateway_id = gateway_key.public();
    let mut config = BridgeConfig::new(
        target,
        gateway_key,
        RelayMode::Disabled,
        8,
        addr_file.clone(),
    );
    config.alpn = GATEWAY_ALPN.to_vec();
    config.allow_file = Some(allow_file.clone());
    let bridge = Bridge::bind(config).await.expect("bind gateway");
    let (tx, rx) = oneshot::channel::<()>();
    let task = tokio::spawn(async move {
        bridge
            .run(async {
                let _ = rx.await;
            })
            .await
            .expect("gateway run");
    });

    let record = wait_for_addr_file(&addr_file).await;
    assert_eq!(
        record.node_id,
        gateway_id.to_string(),
        "gateway publishes its own node id"
    );
    let addr = decode_endpoint_addr(&record.endpoint_addr).unwrap();

    let friend = client(friend_key).await;
    let stranger = client(stranger_key).await;

    // 1. Listed peer on the gateway ALPN: bytes pass through unchanged.
    let payload = b"\x16\x03\x01 tls client hello bytes";
    assert_eq!(
        round_trip(&friend, addr.clone(), GATEWAY_ALPN, payload)
            .await
            .unwrap(),
        payload
    );

    // 2. With --alpn buzz-gateway/tls/1, the old ALPN is refused at the handshake.
    assert!(round_trip(&friend, addr.clone(), ALPN, payload)
        .await
        .is_err());

    // 3. Unlisted peer: the connection is closed before any stream reaches the target.
    let err = round_trip(&stranger, addr.clone(), GATEWAY_ALPN, payload)
        .await
        .unwrap_err();
    eprintln!("stranger refused: {err}");
    assert!(err.contains("not allowed"), "{err}");

    // 4. The list is re-read: adding the stranger admits them, no restart.
    fs::write(&allow_file, format!("{}\n{}\n", friend.id(), stranger.id())).unwrap();
    assert_eq!(
        round_trip(&stranger, addr.clone(), GATEWAY_ALPN, payload)
            .await
            .unwrap(),
        payload
    );

    // 5. Removing the file refuses everyone (fail closed).
    fs::remove_file(&allow_file).unwrap();
    assert!(round_trip(&friend, addr.clone(), GATEWAY_ALPN, payload)
        .await
        .is_err());

    friend.close().await;
    stranger.close().await;
    let _ = tx.send(());
    let _ = tokio::time::timeout(Duration::from_secs(5), task).await;
    assert!(
        !addr_file.exists(),
        "gateway removes its addr file on shutdown"
    );
    echo.abort();
}

/// Start a gateway with an allowlist and the given re-check interval.
async fn allowlisted_gateway(
    dir: &TempDir,
    target: SocketAddr,
    allowed: &[iroh::EndpointId],
    recheck: Duration,
) -> (
    iroh::EndpointAddr,
    PathBuf,
    oneshot::Sender<()>,
    tokio::task::JoinHandle<()>,
) {
    sized_allowlisted_gateway(dir, target, allowed, recheck, 8).await
}

/// `allowlisted_gateway` with `max` connections and streams overall.
async fn sized_allowlisted_gateway(
    dir: &TempDir,
    target: SocketAddr,
    allowed: &[iroh::EndpointId],
    recheck: Duration,
    max: usize,
) -> (
    iroh::EndpointAddr,
    PathBuf,
    oneshot::Sender<()>,
    tokio::task::JoinHandle<()>,
) {
    let addr_file = dir.path().join("gateway-addr.json");
    let allow_file = dir.path().join("allow");
    let list: String = allowed.iter().map(|id| format!("{id}\n")).collect();
    fs::write(&allow_file, list).unwrap();
    let mut config = BridgeConfig::new(
        target,
        SecretKey::generate(),
        RelayMode::Disabled,
        max,
        addr_file.clone(),
    );
    config.alpn = GATEWAY_ALPN.to_vec();
    config.allow_file = Some(allow_file.clone());
    config.allow_recheck = recheck;
    let bridge = Bridge::bind(config).await.expect("bind gateway");
    let (tx, rx) = oneshot::channel::<()>();
    let task = tokio::spawn(async move {
        bridge
            .run(async {
                let _ = rx.await;
            })
            .await
            .expect("gateway run");
    });
    let record = wait_for_addr_file(&addr_file).await;
    (
        decode_endpoint_addr(&record.endpoint_addr).unwrap(),
        allow_file,
        tx,
        task,
    )
}

#[tokio::test]
async fn removing_a_peer_closes_its_open_connection_and_long_lived_stream() {
    let dir = TempDir::new("revoke");
    let (target, echo) = echo_server().await;
    let keep_key = SecretKey::generate();
    let drop_key = SecretKey::generate();
    let (keep_id, drop_id) = (keep_key.public(), drop_key.public());
    let (addr, allow_file, tx, task) = allowlisted_gateway(
        &dir,
        target,
        &[keep_id, drop_id],
        Duration::from_millis(100),
    )
    .await;

    // Both peers hold a connection with one long-lived stream (like a websocket).
    let mut open = Vec::new();
    for key in [keep_key, drop_key] {
        let endpoint = client(key).await;
        let conn = endpoint
            .connect(addr.clone(), GATEWAY_ALPN)
            .await
            .expect("connect");
        let (mut send, mut recv) = conn.open_bi().await.expect("open");
        send.write_all(b"ping").await.unwrap();
        let mut buf = [0u8; 4];
        tokio::time::timeout(Duration::from_secs(5), recv.read_exact(&mut buf))
            .await
            .expect("echo timeout")
            .expect("echo");
        assert_eq!(&buf, b"ping");
        open.push((endpoint, conn, send, recv));
    }

    // Remove one peer: its connection (and the stream on it) is closed with
    // "not allowed" within a few re-check intervals, without a restart.
    fs::write(&allow_file, format!("{keep_id}\n")).unwrap();
    let (_, dropped, _, _) = &open[1];
    let reason = tokio::time::timeout(Duration::from_secs(5), dropped.closed())
        .await
        .expect("removed peer's connection was not closed");
    assert!(reason.to_string().contains("not allowed"), "{reason}");

    // The peer still listed keeps its stream.
    let (_, kept, send, recv) = &mut open[0];
    send.write_all(b"pong").await.unwrap();
    let mut buf = [0u8; 4];
    tokio::time::timeout(Duration::from_secs(5), recv.read_exact(&mut buf))
        .await
        .expect("echo timeout")
        .expect("listed peer's stream still works");
    assert_eq!(&buf, b"pong");
    assert!(kept.close_reason().is_none());

    for (endpoint, conn, _, _) in open {
        conn.close(0u32.into(), b"done");
        endpoint.close().await;
    }
    let _ = tx.send(());
    let _ = tokio::time::timeout(Duration::from_secs(5), task).await;
    echo.abort();
}

#[tokio::test]
async fn removed_peer_cannot_open_a_new_stream_on_a_pinned_connection() {
    let dir = TempDir::new("pinned");
    let (target, echo) = echo_server().await;
    let key = SecretKey::generate();
    let id = key.public();
    // A re-check interval far longer than the test: only the per-stream check can act.
    let (addr, allow_file, tx, task) =
        allowlisted_gateway(&dir, target, &[id], Duration::from_secs(3600)).await;

    let endpoint = client(key).await;
    let conn = endpoint
        .connect(addr.clone(), GATEWAY_ALPN)
        .await
        .expect("connect");
    let (mut send, mut recv) = conn.open_bi().await.expect("open");
    send.write_all(b"ok").await.unwrap();
    send.finish().unwrap();
    let echoed = tokio::time::timeout(Duration::from_secs(5), recv.read_to_end(64))
        .await
        .expect("echo timeout")
        .expect("first stream");
    assert_eq!(echoed, b"ok");

    // Removed from the list: the next stream on the same connection is refused
    // and the connection closed, as `buzz-host-iroh connect` would reuse it.
    fs::write(&allow_file, "# nobody\n").unwrap();
    let (mut send, mut recv) = conn.open_bi().await.expect("open second stream");
    let _ = send.write_all(b"again").await;
    let _ = send.finish();
    let second = tokio::time::timeout(Duration::from_secs(5), recv.read_to_end(64))
        .await
        .expect("second stream was neither refused nor answered");
    assert!(
        second.is_err(),
        "second stream must not reach the target: {second:?}"
    );
    let reason = tokio::time::timeout(Duration::from_secs(5), conn.closed())
        .await
        .expect("connection was not closed");
    assert!(reason.to_string().contains("not allowed"), "{reason}");

    endpoint.close().await;
    let _ = tx.send(());
    let _ = tokio::time::timeout(Duration::from_secs(5), task).await;
    echo.abort();
}

#[tokio::test]
async fn connect_mode_dials_a_gateway_alpn() {
    let dir = TempDir::new("dial");
    let addr_file = dir.path().join("gateway-addr.json");
    let (target, echo) = echo_server().await;
    let mut config = BridgeConfig::new(
        target,
        SecretKey::generate(),
        RelayMode::Disabled,
        8,
        addr_file.clone(),
    );
    config.alpn = GATEWAY_ALPN.to_vec();
    let bridge = Bridge::bind(config).await.expect("bind gateway");
    let (tx, rx) = oneshot::channel::<()>();
    let task = tokio::spawn(async move {
        bridge
            .run(async {
                let _ = rx.await;
            })
            .await
            .expect("gateway run");
    });
    let record = wait_for_addr_file(&addr_file).await;

    let dialer = Dialer::bind(DialerConfig {
        endpoint_addr: decode_endpoint_addr(&record.endpoint_addr).unwrap(),
        expected_node_id: record.node_id.clone(),
        listen: "127.0.0.1:0".parse().unwrap(),
        relay_mode: RelayMode::Disabled,
        max_streams: 4,
        alpn: GATEWAY_ALPN.to_vec(),
    })
    .await
    .expect("bind dialer");
    let local = dialer.local_addr();
    let (dtx, drx) = oneshot::channel::<()>();
    let dtask = tokio::spawn(async move {
        dialer
            .run(async {
                let _ = drx.await;
            })
            .await
            .expect("dialer run");
    });

    let mut sock = tokio::net::TcpStream::connect(local)
        .await
        .expect("connect dialer");
    sock.write_all(b"through-the-gateway").await.unwrap();
    sock.shutdown().await.unwrap();
    let mut got = Vec::new();
    tokio::time::timeout(Duration::from_secs(5), sock.read_to_end(&mut got))
        .await
        .expect("read timeout")
        .expect("read");
    assert_eq!(got, b"through-the-gateway");

    let _ = dtx.send(());
    let _ = tokio::time::timeout(Duration::from_secs(5), dtask).await;
    let _ = tx.send(());
    let _ = tokio::time::timeout(Duration::from_secs(5), task).await;
    echo.abort();
}

#[tokio::test]
async fn log_mode_admits_unknown_peers_and_records_them_as_pending() {
    let dir = TempDir::new("log");
    let addr_file = dir.path().join("gateway-addr.json");
    let allow_file = dir.path().join("allow");
    let pending_file = dir.path().join("pending.json");
    let (target, echo) = echo_server().await;
    let friend_key = SecretKey::generate();
    let stranger_key = SecretKey::generate();
    fs::write(
        &allow_file,
        format!("{}  # Laptop · added 2026-12-17\n", friend_key.public()),
    )
    .unwrap();

    let mut config = BridgeConfig::new(
        target,
        SecretKey::generate(),
        RelayMode::Disabled,
        8,
        addr_file.clone(),
    );
    config.alpn = GATEWAY_ALPN.to_vec();
    config.allow_file = Some(allow_file.clone());
    config.allow_mode = AllowMode::Log;
    config.allow_recheck = Duration::from_millis(50);
    let bridge = Bridge::bind(config).await.expect("bind gateway");
    let (tx, rx) = oneshot::channel::<()>();
    let task = tokio::spawn(async move {
        bridge
            .run(async {
                let _ = rx.await;
            })
            .await
            .expect("gateway run");
    });
    let record = wait_for_addr_file(&addr_file).await;
    let addr = decode_endpoint_addr(&record.endpoint_addr).unwrap();
    let friend = client(friend_key).await;
    let stranger = client(stranger_key).await;
    let payload = b"hello";

    // Both get through: log mode never refuses.
    assert_eq!(
        round_trip(&friend, addr.clone(), GATEWAY_ALPN, payload)
            .await
            .unwrap(),
        payload
    );
    assert_eq!(
        round_trip(&stranger, addr.clone(), GATEWAY_ALPN, payload)
            .await
            .unwrap(),
        payload
    );

    // The stranger is pending; the friend's last connection is recorded.
    let book = read_book(&pending_file);
    assert_eq!(book.mode, "log");
    assert_eq!(book.pending.len(), 1, "{book:?}");
    assert_eq!(book.pending[0].node_id, stranger.id().to_string());
    assert!(book.pending[0].refused >= 1);
    assert!(book.seen.contains_key(&friend.id().to_string()));
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = fs::metadata(&pending_file).unwrap().permissions().mode();
        assert_eq!(mode & 0o077, 0, "pending file is private");
    }

    // Approving the stranger (adding its line) clears it from pending on its next connection.
    fs::write(
        &allow_file,
        format!("{}\n{}  # Phone\n", friend.id(), stranger.id()),
    )
    .unwrap();
    assert_eq!(
        round_trip(&stranger, addr.clone(), GATEWAY_ALPN, payload)
            .await
            .unwrap(),
        payload
    );
    let book = read_book(&pending_file);
    assert!(book.pending.is_empty(), "{book:?}");
    assert!(book.seen.contains_key(&stranger.id().to_string()));

    // A missing allow file in log mode still admits everyone.
    fs::remove_file(&allow_file).unwrap();
    assert_eq!(
        round_trip(&friend, addr.clone(), GATEWAY_ALPN, payload)
            .await
            .unwrap(),
        payload
    );

    friend.close().await;
    stranger.close().await;
    let _ = tx.send(());
    let _ = tokio::time::timeout(Duration::from_secs(5), task).await;
    echo.abort();
}

#[tokio::test]
async fn enforce_mode_records_refused_peers_as_pending() {
    let dir = TempDir::new("pending");
    let (target, echo) = echo_server().await;
    let friend_key = SecretKey::generate();
    let (addr, allow_file, tx, task) = allowlisted_gateway(
        &dir,
        target,
        &[friend_key.public()],
        Duration::from_millis(50),
    )
    .await;
    let stranger = client(SecretKey::generate()).await;
    let err = round_trip(&stranger, addr.clone(), GATEWAY_ALPN, b"x")
        .await
        .unwrap_err();
    assert!(err.contains("not allowed"), "{err}");
    let _ = round_trip(&stranger, addr.clone(), GATEWAY_ALPN, b"x").await;
    let book = read_book(&allow_file.with_file_name("pending.json"));
    assert_eq!(book.mode, "enforce");
    assert_eq!(book.pending.len(), 1, "{book:?}");
    assert_eq!(book.pending[0].node_id, stranger.id().to_string());
    // Written at most once a minute per id, so the file may lag the count.
    assert!(book.pending[0].refused >= 1);
    stranger.close().await;
    let _ = tx.send(());
    let _ = tokio::time::timeout(Duration::from_secs(5), task).await;
    echo.abort();
}

/// Send a device hello and wait for the gateway to close the connection.
async fn send_hello(
    endpoint: &Endpoint,
    addr: iroh::EndpointAddr,
    body: &[u8],
) -> Result<(), String> {
    let conn = endpoint
        .connect(addr, HELLO_ALPN)
        .await
        .map_err(|e| e.to_string())?;
    let mut send = conn.open_uni().await.map_err(|e| e.to_string())?;
    send.write_all(body).await.map_err(|e| e.to_string())?;
    send.finish().map_err(|e| e.to_string())?;
    let _ = tokio::time::timeout(Duration::from_secs(5), conn.closed()).await;
    Ok(())
}

#[tokio::test]
async fn a_hello_describes_a_waiting_device_and_never_admits_it() {
    let dir = TempDir::new("hello");
    let (target, echo) = echo_server().await;
    let friend_key = SecretKey::generate();
    let (addr, allow_file, tx, task) = allowlisted_gateway(
        &dir,
        target,
        &[friend_key.public()],
        Duration::from_millis(50),
    )
    .await;
    let pending_file = allow_file.with_file_name("pending.json");
    let stranger = client(SecretKey::generate()).await;
    // The hello first: it makes the pending entry, counting no attempt.
    send_hello(
        &stranger,
        addr.clone(),
        "{\"description\":\"Work\\u202e laptop\\n— macOS\",\"app\":\"1.0.18\"}".as_bytes(),
    )
    .await
    .expect("hello");
    let book = read_book(&pending_file);
    assert_eq!(book.pending.len(), 1, "{book:?}");
    let entry = &book.pending[0];
    assert_eq!(entry.node_id, stranger.id().to_string());
    assert_eq!(entry.description.as_deref(), Some("Work laptop — macOS"));
    assert_eq!(entry.app.as_deref(), Some("1.0.18"));
    assert_eq!(entry.refused, 0);
    // Still not admitted.
    let err = round_trip(&stranger, addr.clone(), GATEWAY_ALPN, b"x")
        .await
        .unwrap_err();
    assert!(err.contains("not allowed"), "{err}");
    // The hello didn't take the refusal's write: it is counted on disk now.
    let book = read_book(&pending_file);
    assert!(book.pending[0].refused >= 1, "{book:?}");
    // A second change within the window is ignored (one per id per window).
    send_hello(&stranger, addr.clone(), br#"{"description":"Desk"}"#)
        .await
        .expect("hello");
    let book = read_book(&pending_file);
    assert_eq!(
        book.pending[0].description.as_deref(),
        Some("Work laptop — macOS")
    );
    // Garbage changes nothing.
    send_hello(&stranger, addr.clone(), b"not json")
        .await
        .expect("hello");
    assert_eq!(
        read_book(&pending_file).pending[0].description.as_deref(),
        Some("Work laptop — macOS")
    );
    // An approved device's hello isn't recorded.
    let friend = client(friend_key).await;
    send_hello(&friend, addr.clone(), br#"{"description":"Friend"}"#)
        .await
        .expect("hello");
    let book = read_book(&pending_file);
    assert!(book
        .pending
        .iter()
        .all(|p| p.node_id != friend.id().to_string()));
    stranger.close().await;
    friend.close().await;
    let _ = tx.send(());
    let _ = tokio::time::timeout(Duration::from_secs(5), task).await;
    echo.abort();
}

#[tokio::test]
async fn a_bridge_without_an_allowlist_refuses_hellos() {
    let dir = TempDir::new("hello-open");
    let (target, echo) = echo_server().await;
    let addr_file = dir.path().join("addr.json");
    let mut config = BridgeConfig::new(
        target,
        SecretKey::generate(),
        RelayMode::Disabled,
        8,
        addr_file.clone(),
    );
    config.alpn = GATEWAY_ALPN.to_vec();
    let bridge = Bridge::bind(config).await.expect("bind gateway");
    let (tx, rx) = oneshot::channel::<()>();
    let task = tokio::spawn(async move {
        bridge
            .run(async {
                let _ = rx.await;
            })
            .await
            .expect("run");
    });
    let record = wait_for_addr_file(&addr_file).await;
    let addr = decode_endpoint_addr(&record.endpoint_addr).unwrap();
    let peer = client(SecretKey::generate()).await;
    assert!(send_hello(&peer, addr, br#"{"description":"x"}"#)
        .await
        .is_err());
    peer.close().await;
    let _ = tx.send(());
    let _ = tokio::time::timeout(Duration::from_secs(5), task).await;
    echo.abort();
}

// ---- Device pairing (PAIR_ALPN) ----

use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
use buzz_host_iroh::{
    pairing::{
        approval_mac, nonce_commit, offer_id, pair_proof, verification_code,
        MAX_PAIR_FAILURES_PER_WINDOW, MAX_PAIR_REQUEST_BYTES, MAX_UNPROVEN_PAIRS,
        PAIR_HANDSHAKE_TIMEOUT,
    },
    PAIR_ALPN,
};
use tokio::io::AsyncBufReadExt;

fn unix_now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}

/// Write `pair-offers.json` the way buzz-host does.
fn write_offers(allow_file: &Path, offers: &[([u8; 32], u64, Option<String>)]) {
    let list: Vec<serde_json::Value> = offers
        .iter()
        .map(|(secret, expires_at, confirmed)| {
            let mut o = serde_json::json!({
                "id": offer_id(secret),
                "secret": URL_SAFE_NO_PAD.encode(secret),
                "expiresAt": expires_at,
            });
            if let Some(c) = confirmed {
                o["confirmed"] = serde_json::Value::from(c.as_str());
            }
            o
        })
        .collect();
    fs::write(
        allow_file.with_file_name("pair-offers.json"),
        serde_json::json!({ "version": 1, "offers": list }).to_string(),
    )
    .unwrap();
}

/// The device's first line, committing to `nonce`.
fn pair_request(
    secret: &[u8; 32],
    gateway: &iroh::EndpointId,
    device: &iroh::EndpointId,
    nonce: &[u8; 32],
) -> Vec<u8> {
    serde_json::json!({
        "offer": offer_id(secret),
        "proof": URL_SAFE_NO_PAD.encode(pair_proof(secret, gateway, device)),
        "commit": URL_SAFE_NO_PAD.encode(nonce_commit(nonce)),
        "description": "Phone — iOS",
        "app": "1.0.20",
    })
    .to_string()
    .into_bytes()
}

type StatusLines = tokio::io::Lines<tokio::io::BufReader<iroh::endpoint::RecvStream>>;

struct PairStream {
    _conn: iroh::endpoint::Connection,
    send: iroh::endpoint::SendStream,
    lines: StatusLines,
}

/// Open a pairing stream and send `line` (plus a newline); the stream stays
/// open for the reveal.
async fn start_pair(endpoint: &Endpoint, addr: iroh::EndpointAddr, line: &[u8]) -> PairStream {
    let conn = endpoint.connect(addr, PAIR_ALPN).await.expect("dial pair");
    let (mut send, recv) = conn.open_bi().await.expect("open bi");
    send.write_all(line).await.expect("write");
    send.write_all(b"\n").await.expect("write");
    PairStream {
        _conn: conn,
        send,
        lines: tokio::io::BufReader::new(recv).lines(),
    }
}

async fn next_status(lines: &mut StatusLines) -> serde_json::Value {
    let line = tokio::time::timeout(Duration::from_secs(10), lines.next_line())
        .await
        .expect("status in time")
        .expect("read status")
        .expect("a status line");
    serde_json::from_str(&line).expect("json status")
}

/// Read the gateway's nonce, then reveal `nonce`. Returns the gateway's nonce.
async fn exchange_nonces(stream: &mut PairStream, nonce: &[u8; 32]) -> [u8; 32] {
    let status = next_status(&mut stream.lines).await;
    assert_eq!(status["status"], "nonce", "{status}");
    let theirs: [u8; 32] = URL_SAFE_NO_PAD
        .decode(status["nonce"].as_str().unwrap())
        .unwrap()
        .try_into()
        .unwrap();
    let reveal = serde_json::json!({ "reveal": URL_SAFE_NO_PAD.encode(nonce) }).to_string();
    stream
        .send
        .write_all(reveal.as_bytes())
        .await
        .expect("reveal");
    stream.send.write_all(b"\n").await.expect("reveal");
    stream.send.finish().expect("finish");
    theirs
}

/// Enforce mode with an empty allowlist: only pairing gets a device in.
async fn enforce_gateway(
    dir: &TempDir,
    target: SocketAddr,
) -> (
    iroh::EndpointAddr,
    PathBuf,
    oneshot::Sender<()>,
    tokio::task::JoinHandle<()>,
) {
    allowlisted_gateway(dir, target, &[], Duration::from_millis(50)).await
}

fn read_claims(allow_file: &Path) -> serde_json::Value {
    serde_json::from_slice(&fs::read(allow_file.with_file_name("pair-claims.json")).unwrap())
        .unwrap()
}

#[tokio::test]
async fn pairing_lists_nothing_until_the_owner_confirms_then_admits_in_enforce_mode() {
    let dir = TempDir::new("pair-ok");
    let (target, echo) = echo_server().await;
    let (addr, allow_file, tx, task) = enforce_gateway(&dir, target).await;
    let gateway = addr.id;
    let secret = [42u8; 32];
    write_offers(&allow_file, &[(secret, unix_now() + 600, None)]);
    let device = client(SecretKey::generate()).await;
    let nonce = [11u8; 32];
    let mut stream = start_pair(
        &device,
        addr.clone(),
        &pair_request(&secret, &gateway, &device.id(), &nonce),
    )
    .await;
    // Held from the commitment on, but no code for buzz-host until the reveal.
    let gateway_nonce = {
        let status = next_status(&mut stream.lines).await;
        assert_eq!(status["status"], "nonce", "{status}");
        let claims = read_claims(&allow_file);
        assert_eq!(claims["claims"][0]["nodeId"], device.id().to_string());
        assert!(claims["claims"][0].get("deviceNonce").is_none());
        let n: [u8; 32] = URL_SAFE_NO_PAD
            .decode(status["nonce"].as_str().unwrap())
            .unwrap()
            .try_into()
            .unwrap();
        let reveal = serde_json::json!({ "reveal": URL_SAFE_NO_PAD.encode(nonce) }).to_string();
        stream.send.write_all(reveal.as_bytes()).await.unwrap();
        stream.send.write_all(b"\n").await.unwrap();
        stream.send.finish().unwrap();
        n
    };
    assert_eq!(next_status(&mut stream.lines).await["status"], "waiting");
    // The claim is on disk for buzz-host; the allow file is untouched.
    let claims = read_claims(&allow_file);
    assert_eq!(claims["claims"][0]["offer"], offer_id(&secret));
    assert_eq!(claims["claims"][0]["description"], "Phone — iOS");
    assert_eq!(
        claims["claims"][0]["gatewayNonce"],
        URL_SAFE_NO_PAD.encode(gateway_nonce)
    );
    assert_eq!(
        claims["claims"][0]["deviceNonce"],
        URL_SAFE_NO_PAD.encode(nonce)
    );
    assert_eq!(fs::read_to_string(&allow_file).unwrap(), "");
    // Not admitted yet (enforce).
    let err = round_trip(&device, addr.clone(), GATEWAY_ALPN, b"x")
        .await
        .unwrap_err();
    assert!(err.contains("not allowed"), "{err}");
    // The owner confirms: buzz-host lists the device, then marks the offer used.
    fs::write(
        &allow_file,
        format!("{}  # Phone · added 2026-12-20\n", device.id()),
    )
    .unwrap();
    write_offers(
        &allow_file,
        &[(secret, unix_now() + 600, Some(device.id().to_string()))],
    );
    let approved = next_status(&mut stream.lines).await;
    assert_eq!(approved["status"], "approved");
    // The gateway shows it knows the secret and both nonces.
    assert_eq!(
        approved["mac"],
        URL_SAFE_NO_PAD.encode(approval_mac(
            &secret,
            &gateway,
            &device.id(),
            &gateway_nonce,
            &nonce
        ))
    );
    let _ = verification_code(&secret, &gateway, &device.id(), &gateway_nonce, &nonce);
    round_trip(&device, addr.clone(), GATEWAY_ALPN, b"in")
        .await
        .expect("admitted after pairing");
    // The device's connection dropped right at approval: it comes back with
    // the same commitment and still gets the approval and its MAC.
    let mut again = start_pair(
        &device,
        addr.clone(),
        &pair_request(&secret, &gateway, &device.id(), &nonce),
    )
    .await;
    assert_eq!(exchange_nonces(&mut again, &nonce).await, gateway_nonce);
    assert_eq!(next_status(&mut again.lines).await["status"], "waiting");
    let approved = next_status(&mut again.lines).await;
    assert_eq!(approved["status"], "approved");
    assert_eq!(
        approved["mac"],
        URL_SAFE_NO_PAD.encode(approval_mac(
            &secret,
            &gateway,
            &device.id(),
            &gateway_nonce,
            &nonce
        ))
    );
    // The used offer can't pair another device.
    let other = client(SecretKey::generate()).await;
    let mut s = start_pair(
        &other,
        addr.clone(),
        &pair_request(&secret, &gateway, &other.id(), &nonce),
    )
    .await;
    let refused = next_status(&mut s.lines).await;
    assert_eq!(refused["status"], "refused");
    assert_eq!(refused["reason"], "used");
    device.close().await;
    other.close().await;
    let _ = tx.send(());
    let _ = tokio::time::timeout(Duration::from_secs(5), task).await;
    echo.abort();
}

#[tokio::test]
async fn pairing_refuses_wrong_expired_unknown_and_claimed_offers() {
    let dir = TempDir::new("pair-refuse");
    let (target, echo) = echo_server().await;
    let (addr, allow_file, tx, task) = enforce_gateway(&dir, target).await;
    let gateway = addr.id;
    let live = [1u8; 32];
    let old = [2u8; 32];
    let nonce = [12u8; 32];
    write_offers(
        &allow_file,
        &[(live, unix_now() + 600, None), (old, unix_now() - 1, None)],
    );
    let device = client(SecretKey::generate()).await;
    let refusal = |body: Vec<u8>| {
        let device = &device;
        let addr = addr.clone();
        async move {
            let mut s = start_pair(device, addr, &body).await;
            let status = next_status(&mut s.lines).await;
            assert_eq!(status["status"], "refused", "{status}");
            status["reason"].as_str().unwrap().to_string()
        }
    };
    // A proof made with another secret (someone who guessed the offer id).
    let mut wrong: serde_json::Value =
        serde_json::from_slice(&pair_request(&live, &gateway, &device.id(), &nonce)).unwrap();
    wrong["proof"] = URL_SAFE_NO_PAD
        .encode(pair_proof(&[9u8; 32], &gateway, &device.id()))
        .into();
    assert_eq!(refusal(wrong.to_string().into_bytes()).await, "wrong");
    // A proof bound to another gateway (a forged address in the link).
    let forged = SecretKey::generate().public();
    let mut relayed: serde_json::Value =
        serde_json::from_slice(&pair_request(&live, &gateway, &device.id(), &nonce)).unwrap();
    relayed["proof"] = URL_SAFE_NO_PAD
        .encode(pair_proof(&live, &forged, &device.id()))
        .into();
    assert_eq!(refusal(relayed.to_string().into_bytes()).await, "wrong");
    assert_eq!(
        refusal(pair_request(&old, &gateway, &device.id(), &nonce)).await,
        "expired"
    );
    assert_eq!(
        refusal(pair_request(&[3u8; 32], &gateway, &device.id(), &nonce)).await,
        "unknown"
    );
    assert_eq!(refusal(b"not json".to_vec()).await, "wrong");
    // An oversized request is refused, not read on.
    assert_eq!(
        refusal(vec![b'a'; MAX_PAIR_REQUEST_BYTES + 10]).await,
        "wrong"
    );
    // Nothing was claimed or listed by any of that.
    assert!(!allow_file.with_file_name("pair-claims.json").exists());
    // A reveal that doesn't match the commitment is refused.
    let liar = client(SecretKey::generate()).await;
    let mut s = start_pair(
        &liar,
        addr.clone(),
        &pair_request(&live, &gateway, &liar.id(), &nonce),
    )
    .await;
    exchange_nonces(&mut s, &[13u8; 32]).await;
    let status = next_status(&mut s.lines).await;
    assert_eq!(status["reason"], "wrong", "{status}");
    // ... and the liar's commitment still holds the offer: nobody else gets it.
    let mut s = start_pair(
        &device,
        addr.clone(),
        &pair_request(&live, &gateway, &device.id(), &nonce),
    )
    .await;
    assert_eq!(next_status(&mut s.lines).await["reason"], "used");
    liar.close().await;
    device.close().await;
    let _ = tx.send(());
    let _ = tokio::time::timeout(Duration::from_secs(5), task).await;
    echo.abort();
}

/// The first claim owns the offer. A second key (say, one ground to hit the
/// first device's digits) is refused, and the same device can come back only
/// with the same commitment, which gets the same gateway nonce.
#[tokio::test]
async fn an_offer_takes_one_claim_and_a_retry_gets_the_same_nonce() {
    let dir = TempDir::new("pair-one");
    let (target, echo) = echo_server().await;
    let (addr, allow_file, tx, task) = enforce_gateway(&dir, target).await;
    let gateway = addr.id;
    let secret = [21u8; 32];
    write_offers(&allow_file, &[(secret, unix_now() + 600, None)]);
    let device = client(SecretKey::generate()).await;
    let nonce = [14u8; 32];
    let request = pair_request(&secret, &gateway, &device.id(), &nonce);
    let mut first = start_pair(&device, addr.clone(), &request).await;
    let gateway_nonce = exchange_nonces(&mut first, &nonce).await;
    assert_eq!(next_status(&mut first.lines).await["status"], "waiting");
    // A second key can't claim the offer.
    let ground = client(SecretKey::generate()).await;
    let mut s = start_pair(
        &ground,
        addr.clone(),
        &pair_request(&secret, &gateway, &ground.id(), &[15u8; 32]),
    )
    .await;
    assert_eq!(next_status(&mut s.lines).await["reason"], "used");
    // The same device with another commitment can't draw a new nonce.
    let mut s = start_pair(
        &device,
        addr.clone(),
        &pair_request(&secret, &gateway, &device.id(), &[16u8; 32]),
    )
    .await;
    assert_eq!(next_status(&mut s.lines).await["reason"], "used");
    // The same commitment again (a dropped connection): the same nonce, and
    // this stream takes over the wait.
    let mut again = start_pair(&device, addr.clone(), &request).await;
    assert_eq!(exchange_nonces(&mut again, &nonce).await, gateway_nonce);
    assert_eq!(next_status(&mut again.lines).await["status"], "waiting");
    // The owner cancels (buzz-host drops the offer): the waiting device hears it.
    write_offers(&allow_file, &[]);
    let status = next_status(&mut again.lines).await;
    assert_eq!(
        (status["status"].as_str(), status["reason"].as_str()),
        (Some("refused"), Some("cancelled"))
    );
    assert_eq!(fs::read_to_string(&allow_file).unwrap(), "");
    device.close().await;
    ground.close().await;
    let _ = tx.send(());
    let _ = tokio::time::timeout(Duration::from_secs(5), task).await;
    echo.abort();
}

/// Silent connections give their slot back after the handshake deadline,
/// a dial with no offer open is turned away at once, and spent failure
/// budget doesn't stop a valid request.
#[tokio::test]
async fn pairing_cant_be_blocked_by_silent_or_junk_connections() {
    let dir = TempDir::new("pair-busy");
    let (target, echo) = echo_server().await;
    // Room for more connections than the unproven pool holds.
    let (addr, allow_file, tx, task) =
        sized_allowlisted_gateway(&dir, target, &[], Duration::from_millis(50), 64).await;
    let gateway = addr.id;
    // No offer open: refused right away, before any request.
    let early = client(SecretKey::generate()).await;
    let conn = early.connect(addr.clone(), PAIR_ALPN).await.expect("dial");
    let closed = tokio::time::timeout(Duration::from_secs(3), conn.closed())
        .await
        .expect("closed at once");
    assert!(closed.to_string().contains("unknown"), "{closed}");
    early.close().await;
    let secret = [31u8; 32];
    write_offers(&allow_file, &[(secret, unix_now() + 600, None)]);
    // Silent connections from throwaway keys fill every unproven slot: the
    // oldest make room, so a real device still gets in.
    let mut squatters = Vec::new();
    for _ in 0..MAX_UNPROVEN_PAIRS {
        let squatter = client(SecretKey::generate()).await;
        let conn = squatter
            .connect(addr.clone(), PAIR_ALPN)
            .await
            .expect("dial");
        squatters.push((squatter, conn));
    }
    let first = client(SecretKey::generate()).await;
    let first_nonce = [19u8; 32];
    let mut s = start_pair(
        &first,
        addr.clone(),
        &pair_request(&secret, &gateway, &first.id(), &first_nonce),
    )
    .await;
    exchange_nonces(&mut s, &first_nonce).await;
    assert_eq!(next_status(&mut s.lines).await["status"], "waiting");
    let (_, oldest) = &squatters[0];
    let closed = tokio::time::timeout(Duration::from_secs(3), oldest.closed())
        .await
        .expect("the oldest squatter is dropped");
    assert!(closed.to_string().contains("busy"), "{closed}");
    for (squatter, _) in squatters {
        squatter.close().await;
    }
    first.close().await;
    // A fresh offer for the rest of the test.
    let secret = [32u8; 32];
    write_offers(&allow_file, &[(secret, unix_now() + 600, None)]);
    // A connection that sends nothing is closed after the deadline.
    let silent = client(SecretKey::generate()).await;
    let conn = silent.connect(addr.clone(), PAIR_ALPN).await.expect("dial");
    let started = std::time::Instant::now();
    tokio::time::timeout(
        PAIR_HANDSHAKE_TIMEOUT + Duration::from_secs(3),
        conn.closed(),
    )
    .await
    .expect("a silent connection is closed");
    assert!(started.elapsed() >= PAIR_HANDSHAKE_TIMEOUT - Duration::from_millis(500));
    silent.close().await;
    // Junk spends the whole failure budget...
    for _ in 0..MAX_PAIR_FAILURES_PER_WINDOW + 2 {
        let junk = client(SecretKey::generate()).await;
        if let Ok(conn) = junk.connect(addr.clone(), PAIR_ALPN).await {
            if let Ok((mut send, recv)) = conn.open_bi().await {
                let _ = send.write_all(b"junk\n").await;
                let _ = send.finish();
                let mut recv = recv;
                let _ = tokio::time::timeout(Duration::from_secs(5), recv.read_to_end(1024)).await;
            }
        }
        junk.close().await;
    }
    // ...but a valid request is never counted or refused for it.
    let device = client(SecretKey::generate()).await;
    let nonce = [17u8; 32];
    let mut s = start_pair(
        &device,
        addr.clone(),
        &pair_request(&secret, &gateway, &device.id(), &nonce),
    )
    .await;
    exchange_nonces(&mut s, &nonce).await;
    assert_eq!(next_status(&mut s.lines).await["status"], "waiting");
    device.close().await;
    let _ = tx.send(());
    let _ = tokio::time::timeout(Duration::from_secs(5), task).await;
    echo.abort();
}

#[tokio::test]
async fn pairing_works_in_log_mode_too() {
    let dir = TempDir::new("pair-log");
    let (target, echo) = echo_server().await;
    let addr_file = dir.path().join("gateway-addr.json");
    let allow_file = dir.path().join("allow");
    fs::write(&allow_file, "").unwrap();
    let mut config = BridgeConfig::new(
        target,
        SecretKey::generate(),
        RelayMode::Disabled,
        8,
        addr_file.clone(),
    );
    config.alpn = GATEWAY_ALPN.to_vec();
    config.allow_file = Some(allow_file.clone());
    config.allow_mode = AllowMode::Log;
    config.allow_recheck = Duration::from_millis(50);
    let bridge = Bridge::bind(config).await.expect("bind");
    let (tx, rx) = oneshot::channel::<()>();
    let task = tokio::spawn(async move {
        bridge
            .run(async {
                let _ = rx.await;
            })
            .await
            .expect("run");
    });
    let addr = decode_endpoint_addr(&wait_for_addr_file(&addr_file).await.endpoint_addr).unwrap();
    let secret = [5u8; 32];
    write_offers(&allow_file, &[(secret, unix_now() + 600, None)]);
    let device = client(SecretKey::generate()).await;
    let nonce = [18u8; 32];
    let mut s = start_pair(
        &device,
        addr.clone(),
        &pair_request(&secret, &addr.id, &device.id(), &nonce),
    )
    .await;
    exchange_nonces(&mut s, &nonce).await;
    assert_eq!(next_status(&mut s.lines).await["status"], "waiting");
    fs::write(&allow_file, format!("{}\n", device.id())).unwrap();
    write_offers(
        &allow_file,
        &[(secret, unix_now() + 600, Some(device.id().to_string()))],
    );
    assert_eq!(next_status(&mut s.lines).await["status"], "approved");
    device.close().await;
    let _ = tx.send(());
    let _ = tokio::time::timeout(Duration::from_secs(5), task).await;
    echo.abort();
}

/// A person offer (buzz-host writes `person`): the reveal must carry the
/// member's signature, which the gateway stores for buzz-host to check.
#[tokio::test]
async fn person_offer_needs_a_signature_in_the_reveal() {
    let dir = TempDir::new("pair-person");
    let (target, echo) = echo_server().await;
    let (addr, allow_file, tx, task) = enforce_gateway(&dir, target).await;
    let gateway = addr.id;
    let unsigned = [51u8; 32];
    let signed = [52u8; 32];
    let person = "a".repeat(64);
    let offers: Vec<serde_json::Value> = [unsigned, signed]
        .iter()
        .map(|secret| {
            serde_json::json!({
                "id": offer_id(secret),
                "secret": URL_SAFE_NO_PAD.encode(secret),
                "expiresAt": unix_now() + 600,
                "person": person,
            })
        })
        .collect();
    fs::write(
        allow_file.with_file_name("pair-offers.json"),
        serde_json::json!({ "version": 1, "offers": offers }).to_string(),
    )
    .unwrap();

    // No signature: refused, and nothing for buzz-host to confirm.
    let device = client(SecretKey::generate()).await;
    let nonce = [12u8; 32];
    let mut stream = start_pair(
        &device,
        addr.clone(),
        &pair_request(&unsigned, &gateway, &device.id(), &nonce),
    )
    .await;
    exchange_nonces(&mut stream, &nonce).await;
    let status = next_status(&mut stream.lines).await;
    assert_eq!(status["status"], "refused", "{status}");
    assert_eq!(status["reason"], "wrong");

    // With one: claimed and waiting, the signature on disk with the nonces.
    let device = client(SecretKey::generate()).await;
    let nonce = [13u8; 32];
    let mut stream = start_pair(
        &device,
        addr.clone(),
        &pair_request(&signed, &gateway, &device.id(), &nonce),
    )
    .await;
    let status = next_status(&mut stream.lines).await;
    assert_eq!(status["status"], "nonce", "{status}");
    let sig = "0f".repeat(64);
    let reveal =
        serde_json::json!({ "reveal": URL_SAFE_NO_PAD.encode(nonce), "sig": sig }).to_string();
    stream.send.write_all(reveal.as_bytes()).await.unwrap();
    stream.send.write_all(b"\n").await.unwrap();
    stream.send.finish().unwrap();
    assert_eq!(next_status(&mut stream.lines).await["status"], "waiting");
    let claims = read_claims(&allow_file);
    let claim = claims["claims"]
        .as_array()
        .unwrap()
        .iter()
        .find(|c| c["offer"] == offer_id(&signed))
        .expect("claim")
        .clone();
    assert_eq!(claim["personSig"], sig);
    assert_eq!(claim["deviceNonce"], URL_SAFE_NO_PAD.encode(nonce));
    // The gateway never writes the allow file itself.
    assert!(!fs::read_to_string(&allow_file)
        .unwrap_or_default()
        .contains(&device.id().to_string()));
    device.close().await;
    let _ = tx.send(());
    let _ = tokio::time::timeout(Duration::from_secs(5), task).await;
    echo.abort();
}

/// An invite offer's reveal must carry the signer (buzz-host reads the
/// member list from the relay itself); the gateway only stores it. A device
/// that doesn't finish its reveal doesn't keep the offer, and a claim
/// buzz-host turns down is dropped while the offer stays open.
#[tokio::test]
async fn invite_offer_needs_the_signer_and_is_not_held_by_an_unfinished_claim() {
    let dir = TempDir::new("pair-invite");
    let (target, echo) = echo_server().await;
    let (addr, allow_file, tx, task) = enforce_gateway(&dir, target).await;
    let gateway = addr.id;
    let secret = [62u8; 32];
    let offers_file = allow_file.with_file_name("pair-offers.json");
    let write_offer = |rejected: &[String]| {
        fs::write(
            &offers_file,
            serde_json::json!({ "version": 1, "offers": [{
                "id": offer_id(&secret),
                "secret": URL_SAFE_NO_PAD.encode(secret),
                "expiresAt": unix_now() + 600,
                "invite": "inv_1",
                "rejected": rejected,
            }] })
            .to_string(),
        )
        .unwrap();
    };
    write_offer(&[]);
    let sig = "0f".repeat(64);
    let signer = "b".repeat(64);
    let claims_for = |offer: &str| -> Vec<serde_json::Value> {
        read_claims(&allow_file)["claims"]
            .as_array()
            .cloned()
            .unwrap_or_default()
            .into_iter()
            .filter(|c| c["offer"] == offer)
            .collect()
    };

    // A signature alone isn't enough, and the refused claim doesn't hold it.
    let device = client(SecretKey::generate()).await;
    let nonce = [14u8; 32];
    let mut stream = start_pair(
        &device,
        addr.clone(),
        &pair_request(&secret, &gateway, &device.id(), &nonce),
    )
    .await;
    assert_eq!(next_status(&mut stream.lines).await["status"], "nonce");
    let reveal =
        serde_json::json!({ "reveal": URL_SAFE_NO_PAD.encode(nonce), "sig": sig }).to_string();
    stream.send.write_all(reveal.as_bytes()).await.unwrap();
    stream.send.write_all(b"\n").await.unwrap();
    let status = next_status(&mut stream.lines).await;
    assert_eq!(status["status"], "refused", "{status}");
    assert_eq!(status["reason"], "wrong");
    assert!(claims_for(&offer_id(&secret)).is_empty());
    device.close().await;

    // A device that proves the secret and then goes quiet doesn't hold it
    // either: its claim goes when the handshake times out.
    let quiet = client(SecretKey::generate()).await;
    let nonce = [16u8; 32];
    let mut stream = start_pair(
        &quiet,
        addr.clone(),
        &pair_request(&secret, &gateway, &quiet.id(), &nonce),
    )
    .await;
    assert_eq!(next_status(&mut stream.lines).await["status"], "nonce");
    assert_eq!(claims_for(&offer_id(&secret)).len(), 1);
    tokio::time::sleep(PAIR_HANDSHAKE_TIMEOUT + Duration::from_millis(500)).await;
    assert!(claims_for(&offer_id(&secret)).is_empty());
    quiet.close().await;

    // With the signer: claimed and waiting, on disk.
    let device = client(SecretKey::generate()).await;
    let nonce = [15u8; 32];
    let mut stream = start_pair(
        &device,
        addr.clone(),
        &pair_request(&secret, &gateway, &device.id(), &nonce),
    )
    .await;
    let status = next_status(&mut stream.lines).await;
    assert_eq!(status["status"], "nonce");
    let gateway_nonce = status["nonce"].as_str().unwrap().to_owned();
    let reveal = serde_json::json!({
        "reveal": URL_SAFE_NO_PAD.encode(nonce),
        "sig": sig,
        "signer": signer,
        "name": "Alex",
    })
    .to_string();
    stream.send.write_all(reveal.as_bytes()).await.unwrap();
    stream.send.write_all(b"\n").await.unwrap();
    stream.send.finish().unwrap();
    assert_eq!(next_status(&mut stream.lines).await["status"], "waiting");
    let claim = claims_for(&offer_id(&secret)).pop().expect("claim");
    assert_eq!(claim["personSig"], sig);
    assert_eq!(claim["personSigner"], signer);
    assert_eq!(claim["personName"], "Alex");
    assert!(claim.get("membership").is_none());

    // buzz-host turns it down: the device hears "wrong", its claim goes, and
    // the offer is still open for the next device.
    write_offer(&[gateway_nonce]);
    let status = next_status(&mut stream.lines).await;
    assert_eq!(status["status"], "refused", "{status}");
    assert_eq!(status["reason"], "wrong");
    device.close().await;
    let next = client(SecretKey::generate()).await;
    let nonce = [19u8; 32];
    let mut stream = start_pair(
        &next,
        addr.clone(),
        &pair_request(&secret, &gateway, &next.id(), &nonce),
    )
    .await;
    assert_eq!(next_status(&mut stream.lines).await["status"], "nonce");
    let claims = claims_for(&offer_id(&secret));
    assert_eq!(claims.len(), 1);
    assert_eq!(claims[0]["nodeId"], next.id().to_string());
    next.close().await;
    let _ = tx.send(());
    let _ = tokio::time::timeout(Duration::from_secs(5), task).await;
    echo.abort();
}
