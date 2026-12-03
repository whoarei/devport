use super::*;
use russh::{server, Channel};
use std::sync::atomic::{AtomicBool, Ordering};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;

struct Server(Arc<AtomicBool>);

impl server::Handler for Server {
    type Error = russh::Error;

    async fn auth_password(
        &mut self,
        _: &str,
        _: &str,
    ) -> std::result::Result<server::Auth, Self::Error> {
        Ok(server::Auth::Accept)
    }

    async fn channel_open_direct_tcpip(
        &mut self,
        channel: Channel<server::Msg>,
        host: &str,
        port: u32,
        source: &str,
        source_port: u32,
        reply: server::ChannelOpenHandle,
        _session: &mut server::Session,
    ) -> std::result::Result<(), Self::Error> {
        assert_eq!((host, port, source), (LOOPBACK, 8000, LOOPBACK));
        assert!(source_port > 0);
        if !self.0.load(Ordering::SeqCst) {
            reply.reject(ChannelOpenFailure::ConnectFailed).await;
            return Ok(());
        }
        reply.accept().await;
        tokio::spawn(async move {
            let mut stream = channel.into_stream();
            let mut data = Vec::new();
            stream.read_to_end(&mut data).await.unwrap();
            stream.write_all(&data).await.unwrap();
            stream.shutdown().await.unwrap();
        });
        Ok(())
    }
}

fn device(ssh_port: u16) -> DeviceProfile {
    serde_json::from_value(serde_json::json!({
        "id": "fixture", "name": "SSH test", "host": LOOPBACK, "port": ssh_port,
        "username": "fixture", "auth": { "type": "password", "password": "fixture" }
    }))
    .unwrap()
}

fn rule(port: Option<u16>) -> Rule {
    Rule {
        id: uuid::Uuid::new_v4().to_string(),
        device_id: "fixture".into(),
        remote_port: 8000,
        local_port: port,
    }
}

async fn wait_for(mut condition: impl FnMut() -> bool) {
    tokio::time::timeout(Duration::from_secs(6), async {
        while !condition() {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("forwarding state did not settle");
}

async fn round_trip(port: u16, payload: &[u8]) {
    let mut client = TcpStream::connect((Ipv4Addr::LOCALHOST, port))
        .await
        .unwrap();
    client.write_all(payload).await.unwrap();
    client.shutdown().await.unwrap();
    let mut received = Vec::new();
    client.read_to_end(&mut received).await.unwrap();
    assert_eq!(received, payload);
}

#[tokio::test]
async fn relays_concurrent_tcp_clients_and_recovers_when_remote_service_starts() {
    tokio::time::timeout(Duration::from_secs(15), async {
        let root = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        let ssh = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
        let profile = device(ssh.local_addr().unwrap().port());
        let available = Arc::new(AtomicBool::new(false));
        let fixture = available.clone();
        let (server_tx, server_rx) = oneshot::channel();
        let server = tokio::spawn(async move {
            let key = russh::keys::PrivateKey::new(
                russh::keys::ssh_key::private::Ed25519Keypair::from_seed(&[48; 32]).into(),
                "forwarding test",
            )
            .unwrap();
            let config = Arc::new(server::Config {
                keys: vec![key],
                ..Default::default()
            });
            let (socket, _) = ssh.accept().await.unwrap();
            let session = server::run_stream(config, socket, Server(fixture))
                .await
                .unwrap();
            server_tx.send(session.handle()).ok().unwrap();
            let _ = session.await;
        });
        let manager = Manager::default();
        let rule = rule(None);
        let ready = manager
            .start(rule.clone(), profile, root.clone(), None)
            .unwrap()
            .await
            .unwrap()
            .unwrap();
        let port = ready.bound_port.unwrap();
        assert_eq!(manager.remove_inactive(&rule.id), Err(Fault::Busy));
        let server_handle = server_rx.await.unwrap();
        let client = TcpStream::connect((Ipv4Addr::LOCALHOST, port))
            .await
            .unwrap();
        wait_for(|| manager.snapshot()[0].problem == Some(Fault::RemoteUnavailable)).await;
        assert_eq!(manager.snapshot()[0].phase, Phase::Listening);
        drop(client);

        available.store(true, Ordering::SeqCst);
        tokio::join!(
            round_trip(port, b"first\x00\xff"),
            round_trip(port, &[42; 90_000])
        );
        assert!(manager.snapshot()[0].problem.is_none());

        server_handle
            .disconnect(
                russh::Disconnect::ByApplication,
                "fixture shutdown".into(),
                String::new(),
            )
            .await
            .unwrap();
        wait_for(|| manager.snapshot()[0].phase == Phase::Disconnected).await;
        let row = &manager.snapshot()[0];
        assert_eq!(row.bound_port, None);
        assert_eq!(row.problem, Some(Fault::Disconnected));
        TcpListener::bind((Ipv4Addr::LOCALHOST, port))
            .await
            .unwrap();
        manager.remove_inactive(&rule.id).unwrap();
        assert!(manager.snapshot().is_empty());
        manager.remove_inactive(&rule.id).unwrap();
        server.await.unwrap();
        std::fs::remove_dir_all(root).unwrap();
    })
    .await
    .unwrap();
}

#[tokio::test]
async fn occupied_port_and_canceled_handshake_release_the_listener() {
    let manager = Manager::default();
    let stall = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
    let profile = device(stall.local_addr().unwrap().port());
    let occupied = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
    let port = occupied.local_addr().unwrap().port();
    let rule = rule(Some(port));
    let entry = manager
        .start(rule.clone(), profile.clone(), PathBuf::new(), None)
        .unwrap();
    assert!(matches!(entry.await.unwrap(), Err(Fault::PortInUse)));
    assert!(manager.snapshot().is_empty());
    drop(occupied);

    let entry = manager.start(rule, profile, PathBuf::new(), None).unwrap();
    let (mut socket, _) = tokio::time::timeout(Duration::from_secs(5), stall.accept())
        .await
        .unwrap()
        .unwrap();
    manager.stop_all().await;
    assert!(matches!(entry.await.unwrap(), Err(Fault::Canceled)));
    assert!(manager.snapshot().is_empty());
    TcpListener::bind((Ipv4Addr::LOCALHOST, port))
        .await
        .unwrap();
    let mut handshake = Vec::new();
    let result = tokio::time::timeout(Duration::from_secs(5), socket.read_to_end(&mut handshake))
        .await
        .unwrap();
    assert!(result.is_ok() || result.unwrap_err().kind() == std::io::ErrorKind::ConnectionReset);
}
