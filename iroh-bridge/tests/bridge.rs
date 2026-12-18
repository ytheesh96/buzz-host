use std::{
    fs,
    net::SocketAddr,
    path::PathBuf,
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use buzz_host_iroh::{
    decode_endpoint_addr, encode_endpoint_addr, load_or_create_key, parse_args, parse_command,
    parse_connect_args, parse_listen, parse_target, relay_mode_from, write_addr_file, AddrRecord,
    Bridge, BridgeConfig, Command, Dialer, DialerConfig, ALLOW_RECHECK_INTERVAL, ALPN,
    DEFAULT_MAX_STREAMS,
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
            "buzz-host-iroh-test-{prefix}-{}-{nanos}",
            std::process::id()
        ));
        fs::create_dir_all(&dir).expect("create temp dir");
        Self(dir)
    }

    fn path(&self) -> &std::path::Path {
        &self.0
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

#[test]
fn parse_args_valid_and_defaults() {
    let args = parse_args([
        "--target",
        "127.0.0.1:8458",
        "--key-file",
        "/tmp/iroh.key",
        "--addr-file=/tmp/iroh-addr.json",
    ])
    .expect("valid args")
    .expect("some args");
    assert_eq!(args.target, "127.0.0.1:8458".parse::<SocketAddr>().unwrap());
    assert_eq!(args.key_file, PathBuf::from("/tmp/iroh.key"));
    assert_eq!(args.addr_file, PathBuf::from("/tmp/iroh-addr.json"));
    assert_eq!(args.max_streams, DEFAULT_MAX_STREAMS);
    // buzz-host's own bridge: no per-peer share by default (see the gateway test).
    assert_eq!(args.max_streams_per_peer, DEFAULT_MAX_STREAMS);
    assert_eq!(args.max_conns_per_peer, DEFAULT_MAX_STREAMS);

    let custom = parse_args([
        "--target=[::1]:9000",
        "--key-file",
        "/tmp/k",
        "--addr-file",
        "/tmp/a",
        "--max-streams",
        "32",
    ])
    .expect("valid ipv6 args")
    .expect("some args");
    assert_eq!(custom.target, "[::1]:9000".parse::<SocketAddr>().unwrap());
    assert_eq!(custom.max_streams, 32);
    assert_eq!(custom.max_streams_per_peer, 32);

    // The default per-peer cap follows --max-streams.
    let small = parse_args([
        "--target=127.0.0.1:9000",
        "--key-file=/tmp/k",
        "--addr-file=/tmp/a",
        "--max-streams=8",
    ])
    .expect("valid args")
    .expect("some args");
    assert_eq!(small.max_streams_per_peer, 8);

    // Explicit per-peer cap, in either flag order.
    let per_peer = parse_args([
        "--max-streams-per-peer",
        "4",
        "--target=127.0.0.1:9000",
        "--key-file=/tmp/k",
        "--addr-file=/tmp/a",
        "--max-streams=8",
    ])
    .expect("valid per-peer args")
    .expect("some args");
    assert_eq!(per_peer.max_streams, 8);
    assert_eq!(per_peer.max_streams_per_peer, 4);
    assert_eq!(per_peer.max_conns_per_peer, 8);
    let conns = parse_args([
        "--target=127.0.0.1:9000",
        "--key-file=/tmp/k",
        "--addr-file=/tmp/a",
        "--max-conns-per-peer=3",
    ])
    .expect("valid per-peer conns")
    .expect("some args");
    assert_eq!(conns.max_conns_per_peer, 3);

    assert_eq!(parse_args(["--help"]).expect("help"), None);
    assert_eq!(parse_args(["-h"]).expect("short help"), None);
}

#[test]
fn parse_args_rejects_invalid_inputs() {
    assert!(parse_args(["--target", "127.0.0.1:8458"]).is_err());
    assert!(parse_args([
        "--target",
        "127.0.0.1:8458",
        "--key-file",
        "/tmp/k",
        "--addr-file",
        "/tmp/a",
        "--max-streams",
        "0",
    ])
    .is_err());
    assert!(parse_args([
        "--target",
        "127.0.0.1:8458",
        "--key-file",
        "/tmp/k",
        "--addr-file",
        "/tmp/a",
        "--unknown",
    ])
    .is_err());
    let base = [
        "--target=127.0.0.1:8458",
        "--key-file=/tmp/k",
        "--addr-file=/tmp/a",
    ];
    for bad in [
        vec!["--max-streams-per-peer=0"],
        vec!["--max-streams-per-peer=x"],
        vec!["--max-streams-per-peer=9", "--max-streams=8"],
        vec!["--max-streams-per-peer=129"],
        vec!["--max-conns-per-peer=0"],
        vec!["--max-conns-per-peer=9", "--max-streams=8"],
    ] {
        let mut argv = base.to_vec();
        argv.extend(bad.iter().copied());
        assert!(parse_args(argv).is_err(), "expected {bad:?} to be rejected");
    }
}

#[test]
fn parse_target_enforces_loopback_only() {
    assert!(parse_target("127.0.0.1:8458").is_ok());
    assert!(parse_target("[::1]:8458").is_ok());

    for bad in [
        "0.0.0.0:8458",
        "192.168.1.10:8458",
        "10.0.0.1:8458",
        "127.0.0.2:8458",
        "[::]:8458",
        "127.0.0.1:0",
        "[::1]:0",
        "localhost:8458",
        "not-an-addr",
    ] {
        assert!(
            parse_target(bad).is_err(),
            "expected {bad:?} to be rejected"
        );
    }
}

#[test]
fn relay_mode_policy_matches_contract() {
    assert!(matches!(
        relay_mode_from(Some("0")).unwrap(),
        RelayMode::Disabled
    ));
    assert!(matches!(
        relay_mode_from(Some(" 0 ")).unwrap(),
        RelayMode::Disabled
    ));
    assert!(matches!(relay_mode_from(None).unwrap(), RelayMode::Default));
    assert!(matches!(
        relay_mode_from(Some("")).unwrap(),
        RelayMode::Default
    ));
    assert!(matches!(
        relay_mode_from(Some("1")).unwrap(),
        RelayMode::Default
    ));
    assert!(matches!(
        relay_mode_from(Some("default")).unwrap(),
        RelayMode::Default
    ));

    let custom = relay_mode_from(Some(
        "https://relay-a.example.com, https://relay-b.example.com/",
    ))
    .expect("valid custom https relays");
    assert!(matches!(custom, RelayMode::Custom(_)));

    let local_http = relay_mode_from(Some("http://127.0.0.1:3340")).expect("loopback http allowed");
    assert!(matches!(local_http, RelayMode::Custom(_)));

    for bad in [
        "http://relay.example.com",
        "https://user:pass@relay.example.com",
        "https://relay.example.com/path",
        "https://relay.example.com/?q=1",
        "https://relay.example.com/#frag",
        " , ",
    ] {
        assert!(
            relay_mode_from(Some(bad)).is_err(),
            "expected {bad:?} to be rejected"
        );
    }
}

#[test]
fn load_or_create_key_persists_with_0600_and_rejects_bad_perms() {
    let dir = TempDir::new("key");
    let key_path = dir.path().join("nested").join("iroh.key");

    let first = load_or_create_key(&key_path).expect("generate key");
    let second = load_or_create_key(&key_path).expect("reload key");
    assert_eq!(first.to_bytes(), second.to_bytes());

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = fs::metadata(&key_path).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600);

        fs::set_permissions(&key_path, fs::Permissions::from_mode(0o644)).unwrap();
        assert!(load_or_create_key(&key_path).is_err());
    }

    let short_path = dir.path().join("short.key");
    fs::write(&short_path, b"too-short").unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&short_path, fs::Permissions::from_mode(0o600)).unwrap();
    }
    assert!(load_or_create_key(&short_path).is_err());
}

#[tokio::test]
async fn addr_file_and_endpoint_addr_roundtrip() {
    let dir = TempDir::new("addr");
    let addr_file = dir.path().join("iroh-addr.json");
    let endpoint = Endpoint::builder(presets::Minimal)
        .secret_key(SecretKey::generate())
        .relay_mode(RelayMode::Disabled)
        .bind()
        .await
        .expect("bind endpoint");
    let addr = endpoint.addr();

    let encoded = encode_endpoint_addr(&addr).expect("encode addr");
    assert!(!encoded.contains('='));
    assert_eq!(decode_endpoint_addr(&encoded).expect("decode addr"), addr);

    let record = write_addr_file(&addr_file, &addr).expect("write addr file");
    assert_eq!(record.node_id, addr.id.to_string());
    assert_eq!(record.endpoint_addr, encoded);
    assert!(record.updated_at > 0);

    let raw: serde_json::Value =
        serde_json::from_slice(&fs::read(&addr_file).expect("read addr file")).expect("parse json");
    assert_eq!(raw["nodeId"], record.node_id);
    assert_eq!(raw["endpointAddr"], record.endpoint_addr);
    assert_eq!(raw["updatedAt"], record.updated_at);

    endpoint.close().await;
}

async fn wait_for_addr_file(path: &std::path::Path) -> AddrRecord {
    for _ in 0..100 {
        if let Ok(bytes) = fs::read(path) {
            if let Ok(record) = serde_json::from_slice::<AddrRecord>(&bytes) {
                return record;
            }
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    panic!("addr file {} was not written in time", path.display());
}

#[tokio::test]
async fn bridge_proxies_bi_stream_to_loopback_tcp_and_cleans_up_addr_file() {
    let dir = TempDir::new("e2e");
    let addr_file = dir.path().join("iroh-addr.json");

    // Loopback echo TCP server (simulating buzz-host guestPort).
    let tcp_listener = TcpListener::bind("127.0.0.1:0").await.expect("bind tcp");
    let tcp_addr = tcp_listener.local_addr().unwrap();
    let echo_task = tokio::spawn(async move {
        loop {
            let Ok((mut sock, _)) = tcp_listener.accept().await else {
                break;
            };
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

    let bridge = Bridge::bind(BridgeConfig {
        target: tcp_addr,
        secret_key: SecretKey::generate(),
        relay_mode: RelayMode::Disabled,
        max_streams: 4,
        max_streams_per_peer: 4,
        max_conns_per_peer: 4,
        addr_file: addr_file.clone(),
        alpn: ALPN.to_vec(),
        allow_file: None,
        allow_recheck: ALLOW_RECHECK_INTERVAL,
        allow_mode: Default::default(),
        pending_file: None,
    })
    .await
    .expect("bind bridge");

    let (shutdown_tx, shutdown_rx) = oneshot::channel::<()>();
    let bridge_task = tokio::spawn(async move {
        bridge
            .run(async {
                let _ = shutdown_rx.await;
            })
            .await
            .expect("bridge run");
    });

    let record = wait_for_addr_file(&addr_file).await;
    let endpoint_addr = decode_endpoint_addr(&record.endpoint_addr).expect("decode addr");

    let client = Endpoint::builder(presets::Minimal)
        .secret_key(SecretKey::generate())
        .relay_mode(RelayMode::Disabled)
        .bind()
        .await
        .expect("bind client");

    // 1. Valid ALPN proxies bytes bidirectionally.
    let conn = tokio::time::timeout(
        Duration::from_secs(10),
        client.connect(endpoint_addr.clone(), ALPN),
    )
    .await
    .expect("connect timeout")
    .expect("connect");

    let (mut send, mut recv) = conn.open_bi().await.expect("open bi");
    let payload = b"GET / HTTP/1.1\r\nHost: localhost\r\n\r\nhello-iroh-bridge";
    send.write_all(payload).await.expect("write");
    send.finish().expect("finish");
    let echoed = recv.read_to_end(1024).await.expect("read");
    assert_eq!(echoed, payload);
    conn.close(0u32.into(), b"done");

    // 2. Wrong ALPN is rejected during handshake.
    let wrong_alpn = tokio::time::timeout(
        Duration::from_secs(5),
        client.connect(endpoint_addr, b"wrong/alpn/1"),
    )
    .await
    .expect("wrong alpn timeout");
    assert!(wrong_alpn.is_err(), "wrong ALPN should fail handshake");

    client.close().await;

    // 3. Shutdown removes addr_file cleanly.
    let _ = shutdown_tx.send(());
    tokio::time::timeout(Duration::from_secs(5), bridge_task)
        .await
        .expect("bridge shutdown timeout")
        .expect("bridge join");
    assert!(
        !addr_file.exists(),
        "addr_file should be removed on shutdown"
    );

    echo_task.abort();
}

#[tokio::test]
async fn bridge_enforces_max_streams_cap() {
    let dir = TempDir::new("cap");
    let addr_file = dir.path().join("iroh-addr.json");

    // TCP server that holds connections open until the client closes.
    let tcp_listener = TcpListener::bind("127.0.0.1:0").await.expect("bind tcp");
    let tcp_addr = tcp_listener.local_addr().unwrap();
    let hold_task = tokio::spawn(async move {
        loop {
            let Ok((mut sock, _)) = tcp_listener.accept().await else {
                break;
            };
            tokio::spawn(async move {
                let mut buf = [0u8; 64];
                if let Ok(n) = sock.read(&mut buf).await {
                    if n > 0 {
                        let _ = sock.write_all(&buf[..n]).await;
                        // Hold open until peer finishes.
                        let _ = sock.read(&mut buf).await;
                    }
                }
            });
        }
    });

    let bridge = Bridge::bind(BridgeConfig {
        target: tcp_addr,
        secret_key: SecretKey::generate(),
        relay_mode: RelayMode::Disabled,
        max_streams: 1,
        max_streams_per_peer: 1,
        max_conns_per_peer: 1,
        addr_file: addr_file.clone(),
        alpn: ALPN.to_vec(),
        allow_file: None,
        allow_recheck: ALLOW_RECHECK_INTERVAL,
        allow_mode: Default::default(),
        pending_file: None,
    })
    .await
    .expect("bind bridge");

    let (shutdown_tx, shutdown_rx) = oneshot::channel::<()>();
    let bridge_task = tokio::spawn(async move {
        bridge
            .run(async {
                let _ = shutdown_rx.await;
            })
            .await
            .expect("bridge run");
    });

    let record = wait_for_addr_file(&addr_file).await;
    let endpoint_addr = decode_endpoint_addr(&record.endpoint_addr).expect("decode addr");

    let client = Endpoint::builder(presets::Minimal)
        .secret_key(SecretKey::generate())
        .relay_mode(RelayMode::Disabled)
        .bind()
        .await
        .expect("bind client");

    let conn = client.connect(endpoint_addr, ALPN).await.expect("connect");

    // First stream occupies the single permit.
    let (mut s1, mut r1) = conn.open_bi().await.expect("open stream 1");
    s1.write_all(b"ping").await.expect("write s1");
    let mut reply = [0u8; 4];
    r1.read_exact(&mut reply).await.expect("read s1");
    assert_eq!(&reply, b"ping");

    // Second concurrent stream should be refused (reset/stopped).
    let (mut s2, mut r2) = conn.open_bi().await.expect("open stream 2");
    let _ = s2.write_all(b"over-cap").await;
    let mut buf = [0u8; 16];
    let second_res = tokio::time::timeout(Duration::from_secs(3), r2.read(&mut buf))
        .await
        .expect("second stream should terminate promptly");
    assert!(
        second_res.is_err(),
        "expected second stream to be reset/stopped when max_streams=1"
    );

    let _ = s1.finish();
    conn.close(0u32.into(), b"done");
    client.close().await;
    let _ = shutdown_tx.send(());
    let _ = tokio::time::timeout(Duration::from_secs(5), bridge_task).await;
    hold_task.abort();
}

/// A stream that is either served (echoes `ping`) or refused (reset/stopped).
async fn try_stream(conn: &iroh::endpoint::Connection) -> (bool, iroh::endpoint::SendStream) {
    let (mut send, mut recv) = conn.open_bi().await.expect("open stream");
    let _ = send.write_all(b"ping").await;
    let mut reply = [0u8; 4];
    let served = tokio::time::timeout(Duration::from_secs(3), recv.read_exact(&mut reply))
        .await
        .expect("stream should be served or refused promptly")
        .is_ok();
    assert!(!served || &reply == b"ping");
    (served, send)
}

#[tokio::test]
async fn bridge_enforces_per_peer_stream_cap() {
    let dir = TempDir::new("peer-cap");
    let addr_file = dir.path().join("iroh-addr.json");

    // TCP server that echoes once, then holds the connection until the client closes.
    let tcp_listener = TcpListener::bind("127.0.0.1:0").await.expect("bind tcp");
    let tcp_addr = tcp_listener.local_addr().unwrap();
    let hold_task = tokio::spawn(async move {
        loop {
            let Ok((mut sock, _)) = tcp_listener.accept().await else {
                break;
            };
            tokio::spawn(async move {
                let mut buf = [0u8; 64];
                if let Ok(n) = sock.read(&mut buf).await {
                    if n > 0 {
                        let _ = sock.write_all(&buf[..n]).await;
                        let _ = sock.read(&mut buf).await;
                    }
                }
            });
        }
    });

    let bridge = Bridge::bind(BridgeConfig {
        target: tcp_addr,
        secret_key: SecretKey::generate(),
        relay_mode: RelayMode::Disabled,
        max_streams: 8,
        max_streams_per_peer: 2,
        max_conns_per_peer: 8,
        addr_file: addr_file.clone(),
        alpn: ALPN.to_vec(),
        allow_file: None,
        allow_recheck: ALLOW_RECHECK_INTERVAL,
        allow_mode: Default::default(),
        pending_file: None,
    })
    .await
    .expect("bind bridge");

    let (shutdown_tx, shutdown_rx) = oneshot::channel::<()>();
    let bridge_task = tokio::spawn(async move {
        bridge
            .run(async {
                let _ = shutdown_rx.await;
            })
            .await
            .expect("bridge run");
    });

    let record = wait_for_addr_file(&addr_file).await;
    let endpoint_addr = decode_endpoint_addr(&record.endpoint_addr).expect("decode addr");

    let client = |key: SecretKey| async move {
        Endpoint::builder(presets::Minimal)
            .secret_key(key)
            .relay_mode(RelayMode::Disabled)
            .bind()
            .await
            .expect("bind client")
    };
    let greedy = client(SecretKey::generate()).await;
    let conn_a = greedy
        .connect(endpoint_addr.clone(), ALPN)
        .await
        .expect("connect a");

    // Peer A gets its two streams, then is refused although the global cap has room.
    let (ok1, s1) = try_stream(&conn_a).await;
    let (ok2, s2) = try_stream(&conn_a).await;
    assert!(ok1 && ok2, "first two streams of peer A are served");
    let (over, _) = try_stream(&conn_a).await;
    assert!(!over, "third concurrent stream of peer A is refused");

    // The cap is per node id, not per connection: a second connection from A is capped too.
    let conn_a2 = greedy
        .connect(endpoint_addr.clone(), ALPN)
        .await
        .expect("connect a again");
    let (over2, _) = try_stream(&conn_a2).await;
    assert!(!over2, "peer A's second connection shares its cap");

    // Another peer is unaffected.
    let other = client(SecretKey::generate()).await;
    let conn_b = other
        .connect(endpoint_addr.clone(), ALPN)
        .await
        .expect("connect b");
    let (ok_b, sb) = try_stream(&conn_b).await;
    assert!(ok_b, "peer B is served while A is at its cap");

    // When one of A's streams ends, A gets a slot back.
    let mut s1 = s1;
    let _ = s1.finish();
    drop(s1);
    let mut freed = false;
    for _ in 0..50 {
        let (ok, s) = try_stream(&conn_a).await;
        if ok {
            freed = true;
            drop(s);
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    assert!(freed, "peer A can open a stream again after one ends");

    drop((s2, sb));
    conn_a.close(0u32.into(), b"done");
    conn_a2.close(0u32.into(), b"done");
    conn_b.close(0u32.into(), b"done");
    greedy.close().await;
    other.close().await;
    let _ = shutdown_tx.send(());
    let _ = tokio::time::timeout(Duration::from_secs(5), bridge_task).await;
    hold_task.abort();
}

#[tokio::test]
async fn bridge_enforces_per_peer_connection_cap() {
    let dir = TempDir::new("conn-cap");
    let addr_file = dir.path().join("iroh-addr.json");
    let tcp_listener = TcpListener::bind("127.0.0.1:0").await.expect("bind tcp");
    let tcp_addr = tcp_listener.local_addr().unwrap();
    let echo_task = tokio::spawn(async move {
        loop {
            let Ok((mut sock, _)) = tcp_listener.accept().await else {
                break;
            };
            tokio::spawn(async move {
                let mut buf = [0u8; 64];
                if let Ok(n) = sock.read(&mut buf).await {
                    if n > 0 {
                        let _ = sock.write_all(&buf[..n]).await;
                        let _ = sock.read(&mut buf).await;
                    }
                }
            });
        }
    });
    let mut config = BridgeConfig::new(
        tcp_addr,
        SecretKey::generate(),
        RelayMode::Disabled,
        16,
        addr_file.clone(),
    );
    config.max_conns_per_peer = 2;
    let bridge = Bridge::bind(config).await.expect("bind bridge");
    let (shutdown_tx, shutdown_rx) = oneshot::channel::<()>();
    let bridge_task = tokio::spawn(async move {
        bridge
            .run(async {
                let _ = shutdown_rx.await;
            })
            .await
            .expect("bridge run");
    });
    let record = wait_for_addr_file(&addr_file).await;
    let endpoint_addr = decode_endpoint_addr(&record.endpoint_addr).expect("decode addr");
    let client = |key: SecretKey| async move {
        Endpoint::builder(presets::Minimal)
            .secret_key(key)
            .relay_mode(RelayMode::Disabled)
            .bind()
            .await
            .expect("bind client")
    };

    // Peer A: two connections are served, the third is closed as busy.
    let greedy = client(SecretKey::generate()).await;
    let a1 = greedy
        .connect(endpoint_addr.clone(), ALPN)
        .await
        .expect("a1");
    let a2 = greedy
        .connect(endpoint_addr.clone(), ALPN)
        .await
        .expect("a2");
    let (ok1, s1) = try_stream(&a1).await;
    let (ok2, s2) = try_stream(&a2).await;
    assert!(ok1 && ok2, "peer A's first two connections are served");
    let a3 = greedy
        .connect(endpoint_addr.clone(), ALPN)
        .await
        .expect("a3 handshake");
    let closed = tokio::time::timeout(Duration::from_secs(5), a3.closed())
        .await
        .expect("third connection of peer A is closed promptly");
    match closed {
        iroh::endpoint::ConnectionError::ApplicationClosed(close) => {
            assert_eq!(close.error_code, 1u32.into(), "closed as busy");
            assert_eq!(&close.reason[..], b"too many connections");
        }
        other => panic!("expected an application close, got {other:?}"),
    }

    // Another peer is unaffected.
    let other = client(SecretKey::generate()).await;
    let b1 = other
        .connect(endpoint_addr.clone(), ALPN)
        .await
        .expect("b1");
    let (ok_b, sb) = try_stream(&b1).await;
    assert!(ok_b, "peer B is served while A is at its cap");

    // When one of A's connections closes, A can connect again.
    drop(s1);
    a1.close(0u32.into(), b"done");
    let mut reconnected = false;
    for _ in 0..50 {
        tokio::time::sleep(Duration::from_millis(100)).await;
        let again = greedy
            .connect(endpoint_addr.clone(), ALPN)
            .await
            .expect("a again");
        let (ok, s) = try_stream_or_closed(&again).await;
        if ok {
            reconnected = true;
            drop(s);
            again.close(0u32.into(), b"done");
            break;
        }
    }
    assert!(reconnected, "peer A gets a connection slot back");

    drop((s2, sb));
    a2.close(0u32.into(), b"done");
    b1.close(0u32.into(), b"done");
    greedy.close().await;
    other.close().await;
    let _ = shutdown_tx.send(());
    let _ = tokio::time::timeout(Duration::from_secs(5), bridge_task).await;
    echo_task.abort();
}

/// Like `try_stream`, but a connection the bridge already closed counts as
/// not served instead of panicking.
async fn try_stream_or_closed(
    conn: &iroh::endpoint::Connection,
) -> (bool, Option<iroh::endpoint::SendStream>) {
    let Ok(Ok((mut send, mut recv))) =
        tokio::time::timeout(Duration::from_secs(3), conn.open_bi()).await
    else {
        return (false, None);
    };
    let _ = send.write_all(b"ping").await;
    let mut reply = [0u8; 4];
    let served = matches!(
        tokio::time::timeout(Duration::from_secs(3), recv.read_exact(&mut reply)).await,
        Ok(Ok(()))
    ) && &reply == b"ping";
    (served, Some(send))
}

/// A bridge in front of a TCP server that echoes once, then holds each
/// connection until the client closes. Dropping it shuts everything down.
struct HoldBridge {
    addr: iroh::EndpointAddr,
    shutdown: Option<oneshot::Sender<()>>,
    bridge_task: Option<tokio::task::JoinHandle<()>>,
    hold_task: tokio::task::JoinHandle<()>,
    _dir: TempDir,
}

impl HoldBridge {
    async fn start(name: &str, max_streams: usize, max_streams_per_peer: usize) -> Self {
        let dir = TempDir::new(name);
        let addr_file = dir.path().join("iroh-addr.json");
        let tcp_listener = TcpListener::bind("127.0.0.1:0").await.expect("bind tcp");
        let tcp_addr = tcp_listener.local_addr().unwrap();
        let hold_task = tokio::spawn(async move {
            loop {
                let Ok((mut sock, _)) = tcp_listener.accept().await else {
                    break;
                };
                tokio::spawn(async move {
                    let mut buf = [0u8; 64];
                    if let Ok(n) = sock.read(&mut buf).await {
                        if n > 0 {
                            let _ = sock.write_all(&buf[..n]).await;
                            let _ = sock.read(&mut buf).await;
                        }
                    }
                });
            }
        });
        let bridge = Bridge::bind(BridgeConfig {
            target: tcp_addr,
            secret_key: SecretKey::generate(),
            relay_mode: RelayMode::Disabled,
            max_streams,
            max_streams_per_peer,
            max_conns_per_peer: max_streams,
            addr_file: addr_file.clone(),
            alpn: ALPN.to_vec(),
            allow_file: None,
            allow_recheck: ALLOW_RECHECK_INTERVAL,
            allow_mode: Default::default(),
            pending_file: None,
        })
        .await
        .expect("bind bridge");
        let (shutdown_tx, shutdown_rx) = oneshot::channel::<()>();
        let bridge_task = tokio::spawn(async move {
            bridge
                .run(async {
                    let _ = shutdown_rx.await;
                })
                .await
                .expect("bridge run");
        });
        let record = wait_for_addr_file(&addr_file).await;
        let addr = decode_endpoint_addr(&record.endpoint_addr).expect("decode addr");
        Self {
            addr,
            shutdown: Some(shutdown_tx),
            bridge_task: Some(bridge_task),
            hold_task,
            _dir: dir,
        }
    }

    async fn client(&self) -> (Endpoint, iroh::endpoint::Connection) {
        let ep = Endpoint::builder(presets::Minimal)
            .secret_key(SecretKey::generate())
            .relay_mode(RelayMode::Disabled)
            .bind()
            .await
            .expect("bind client");
        let conn = ep.connect(self.addr.clone(), ALPN).await.expect("connect");
        (ep, conn)
    }

    async fn stop(mut self) {
        if let Some(tx) = self.shutdown.take() {
            let _ = tx.send(());
        }
        if let Some(task) = self.bridge_task.take() {
            let _ = tokio::time::timeout(Duration::from_secs(5), task).await;
        }
        self.hold_task.abort();
    }
}

/// Retry `try_stream` until one is served (a freed slot is released by a
/// spawned task, so it can take a moment).
async fn served_eventually(
    conn: &iroh::endpoint::Connection,
) -> Option<iroh::endpoint::SendStream> {
    for _ in 0..50 {
        let (ok, s) = try_stream(conn).await;
        if ok {
            return Some(s);
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    None
}

#[tokio::test]
async fn per_peer_slot_is_released_when_the_global_cap_refuses() {
    // Two global slots, two per peer: B's second stream passes its own cap
    // (taking a per-peer slot) and is then refused by the global one.
    let bridge = HoldBridge::start("peer-cap-global", 2, 2).await;
    let (ep_a, conn_a) = bridge.client().await;
    let (ep_b, conn_b) = bridge.client().await;
    let (ok_a, sa) = try_stream(&conn_a).await;
    let (ok_b, sb) = try_stream(&conn_b).await;
    assert!(ok_a && ok_b, "one stream each fills the global cap");
    for _ in 0..3 {
        let (refused, _) = try_stream(&conn_b).await;
        assert!(!refused, "global cap refuses B's second stream");
    }
    // A frees the global slot. If the refusals had leaked B's per-peer slots,
    // B (holding one stream) would now be at its cap of 2 and refused.
    let mut sa = sa;
    let _ = sa.finish();
    drop(sa);
    let sb2 = served_eventually(&conn_b)
        .await
        .expect("B gets its second stream once a global slot is free");
    drop((sb, sb2));
    conn_a.close(0u32.into(), b"done");
    conn_b.close(0u32.into(), b"done");
    ep_a.close().await;
    ep_b.close().await;
    bridge.stop().await;
}

#[tokio::test]
async fn per_peer_slots_are_released_when_a_connection_closes_with_streams_open() {
    let bridge = HoldBridge::start("peer-cap-close", 8, 2).await;
    let ep = Endpoint::builder(presets::Minimal)
        .secret_key(SecretKey::generate())
        .relay_mode(RelayMode::Disabled)
        .bind()
        .await
        .expect("bind client");
    let conn = ep
        .connect(bridge.addr.clone(), ALPN)
        .await
        .expect("connect");
    let (ok1, s1) = try_stream(&conn).await;
    let (ok2, s2) = try_stream(&conn).await;
    assert!(ok1 && ok2);
    let (over, _) = try_stream(&conn).await;
    assert!(!over, "peer is at its cap");
    // Close the connection with both streams still open (never finished).
    conn.close(0u32.into(), b"bye");
    drop((s1, s2));
    // Same node id, new connection: both slots come back.
    let conn2 = ep
        .connect(bridge.addr.clone(), ALPN)
        .await
        .expect("reconnect");
    let a = served_eventually(&conn2).await.expect("first slot freed");
    let b = served_eventually(&conn2).await.expect("second slot freed");
    drop((a, b));
    conn2.close(0u32.into(), b"done");
    ep.close().await;
    bridge.stop().await;
}

#[test]
fn parse_connect_args_and_loopback_listen() {
    let cmd = parse_command(["connect", "--addr", "eyJpZCI6ImFiYyJ9", "--node-id=node123"])
        .expect("valid connect args")
        .expect("some command");
    match cmd {
        Command::Connect(c) => {
            assert_eq!(c.addr, "eyJpZCI6ImFiYyJ9");
            assert_eq!(c.node_id, "node123");
            assert_eq!(c.listen, "127.0.0.1:0".parse::<SocketAddr>().unwrap());
            assert_eq!(c.max_streams, DEFAULT_MAX_STREAMS);
        }
        other => panic!("expected Connect, got {other:?}"),
    }

    let custom = parse_connect_args([
        "--addr",
        "abc",
        "--node-id",
        "def",
        "--listen",
        "[::1]:0",
        "--max-streams",
        "16",
    ])
    .expect("valid ipv6 listen")
    .expect("some args");
    assert_eq!(custom.listen, "[::1]:0".parse::<SocketAddr>().unwrap());
    assert_eq!(custom.max_streams, 16);

    assert_eq!(parse_command(["connect", "--help"]).expect("help"), None);
    assert!(
        parse_connect_args(["--addr", "abc"]).is_err(),
        "missing node-id"
    );
    assert!(
        parse_connect_args(["--node-id", "def"]).is_err(),
        "missing addr"
    );
    assert!(parse_listen("0.0.0.0:0").is_err(), "non-loopback rejected");
    assert!(
        parse_listen("127.0.0.1:0").is_ok(),
        "ephemeral loopback allowed"
    );
}

#[tokio::test]
async fn dialer_forwards_loopback_tcp_through_bridge_and_enforces_pinned_node_id() {
    let dir = TempDir::new("dialer");
    let addr_file = dir.path().join("iroh-addr.json");

    // Loopback echo TCP server behind the bridge.
    let tcp_listener = TcpListener::bind("127.0.0.1:0").await.expect("bind tcp");
    let tcp_addr = tcp_listener.local_addr().unwrap();
    let echo_task = tokio::spawn(async move {
        loop {
            let Ok((mut sock, _)) = tcp_listener.accept().await else {
                break;
            };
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

    let bridge = Bridge::bind(BridgeConfig {
        target: tcp_addr,
        secret_key: SecretKey::generate(),
        relay_mode: RelayMode::Disabled,
        max_streams: 8,
        max_streams_per_peer: 8,
        max_conns_per_peer: 8,
        addr_file: addr_file.clone(),
        alpn: ALPN.to_vec(),
        allow_file: None,
        allow_recheck: ALLOW_RECHECK_INTERVAL,
        allow_mode: Default::default(),
        pending_file: None,
    })
    .await
    .expect("bind bridge");

    let (bridge_tx, bridge_rx) = oneshot::channel::<()>();
    let bridge_task = tokio::spawn(async move {
        bridge
            .run(async {
                let _ = bridge_rx.await;
            })
            .await
            .expect("bridge run");
    });

    let record = wait_for_addr_file(&addr_file).await;
    let endpoint_addr = decode_endpoint_addr(&record.endpoint_addr).expect("decode addr");

    // 1. Wrong pinned node id is rejected before binding.
    let wrong_id = SecretKey::generate().public().to_string();
    let mismatch = Dialer::bind(DialerConfig {
        endpoint_addr: endpoint_addr.clone(),
        expected_node_id: wrong_id,
        listen: "127.0.0.1:0".parse().unwrap(),
        relay_mode: RelayMode::Disabled,
        max_streams: 4,
        alpn: ALPN.to_vec(),
    })
    .await;
    assert!(mismatch.is_err(), "mismatched pinned node id must fail");
    assert!(mismatch
        .err()
        .unwrap()
        .to_string()
        .contains("node id mismatch"));

    // 2. Correct pinned node id forwards loopback TCP -> QUIC -> loopback TCP.
    let dialer = Dialer::bind(DialerConfig {
        endpoint_addr,
        expected_node_id: record.node_id.clone(),
        listen: "127.0.0.1:0".parse().unwrap(),
        relay_mode: RelayMode::Disabled,
        max_streams: 4,
        alpn: ALPN.to_vec(),
    })
    .await
    .expect("bind dialer");
    let local_listen = dialer.local_addr();
    assert_ne!(local_listen.port(), 0);

    let (dialer_tx, dialer_rx) = oneshot::channel::<()>();
    let dialer_task = tokio::spawn(async move {
        dialer
            .run(async {
                let _ = dialer_rx.await;
            })
            .await
            .expect("dialer run");
    });

    let mut client = tokio::net::TcpStream::connect(local_listen)
        .await
        .expect("connect to dialer");
    let payload = b"delegate-over-iroh-connect";
    client.write_all(payload).await.expect("write");
    client.shutdown().await.expect("shutdown write");
    let mut got = Vec::new();
    tokio::time::timeout(Duration::from_secs(5), client.read_to_end(&mut got))
        .await
        .expect("read timeout")
        .expect("read");
    assert_eq!(got, payload);

    let _ = dialer_tx.send(());
    let _ = tokio::time::timeout(Duration::from_secs(5), dialer_task).await;
    let _ = bridge_tx.send(());
    let _ = tokio::time::timeout(Duration::from_secs(5), bridge_task).await;
    echo_task.abort();
}
