//! Relay real em UDP local, com o cliente TURN do webrtc-rs.
use std::net::SocketAddr;
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use breakdesk_relay::{rest_password, Relay, RelayConfig};
use tokio::net::UdpSocket;
use tokio::time::timeout;
use turn::client::{Client, ClientConfig};
use webrtc_util::Conn;

const SECRET: &str = "segredo-de-teste-0123456789";
/// Faixa de documentação: nada responde nela, então só o caminho interno pode funcionar.
const PUBLIC_IP: &str = "203.0.113.7";

async fn relay(max_allocations: usize) -> Relay {
    Relay::start(RelayConfig {
        listen: "127.0.0.1:0".parse().unwrap(),
        public_ip: PUBLIC_IP.parse().unwrap(),
        realm: "breakdesk.teste".into(),
        secret: SECRET.into(),
        max_allocations,
        max_per_device: 4,
    })
    .await
    .unwrap()
}

fn username(device: &str, ttl: i64) -> String {
    let now = SystemTime::now().duration_since(UNIX_EPOCH).unwrap();
    format!("{}:{device}", now.as_secs() as i64 + ttl)
}

async fn client(server: SocketAddr, username: String, secret: &str) -> Client {
    let c = Client::new(ClientConfig {
        stun_serv_addr: server.to_string(),
        turn_serv_addr: server.to_string(),
        password: rest_password(secret, &username),
        username,
        realm: String::new(),
        software: String::new(),
        rto_in_ms: 100,
        conn: Arc::new(UdpSocket::bind("127.0.0.1:0").await.unwrap()),
        vnet: None,
    })
    .await
    .unwrap();
    c.listen().await.unwrap();
    c
}

#[tokio::test]
async fn relays_between_two_allocations_without_hairpin_nat() {
    let r = relay(10).await;
    let ca = client(r.local_addr, username("111111111", 60), SECRET).await;
    let cb = client(r.local_addr, username("222222222", 60), SECRET).await;
    let a = ca.allocate().await.unwrap();
    let b = cb.allocate().await.unwrap();
    let (aa, ba) = (a.local_addr().unwrap(), b.local_addr().unwrap());
    assert_eq!(aa.ip().to_string(), PUBLIC_IP);

    // Os dois lados abrem permissão enviando (como o ICE faz); o primeiro pacote pode se perder.
    let mut buf = [0u8; 1500];
    b.send_to(b"abre", aa).await.unwrap();
    for i in 0..20u8 {
        a.send_to(&[i; 1200], ba).await.unwrap();
        let (n, from) = timeout(Duration::from_secs(2), b.recv_from(&mut buf))
            .await
            .expect("pacote não chegou")
            .unwrap();
        assert_eq!((n, buf[0], from), (1200, i, aa));
        b.send_to(&[i], aa).await.unwrap();
        let (n, from) = loop {
            let r = timeout(Duration::from_secs(2), a.recv_from(&mut buf))
                .await
                .expect("resposta não chegou")
                .unwrap();
            if &buf[..r.0] != b"abre" {
                break r;
            }
        };
        assert_eq!((n, buf[0], from), (1, i, ba));
    }
}

#[tokio::test]
async fn rejects_wrong_secret_and_expired_credentials() {
    let r = relay(10).await;
    let wrong = client(
        r.local_addr,
        username("111111111", 60),
        "outro-segredo-qualquer",
    )
    .await;
    assert!(wrong.allocate().await.is_err());
    let expired = client(r.local_addr, username("111111111", -1), SECRET).await;
    assert!(expired.allocate().await.is_err());
    assert_eq!(r.allocations(), 0);
}

#[tokio::test]
async fn reaches_nothing_but_other_allocations() {
    let r = relay(10).await;
    let c = client(r.local_addr, username("111111111", 60), SECRET).await;
    let conn = c.allocate().await.unwrap();
    // Um terceiro alcançável de verdade por este computador (endereço da interface de rede).
    let outside = {
        let probe = UdpSocket::bind("0.0.0.0:0").await.unwrap();
        probe.connect("192.0.2.1:9").await.unwrap();
        UdpSocket::bind((probe.local_addr().unwrap().ip(), 0))
            .await
            .unwrap()
    };
    // Serviço UDP interno do PC, que o relay não pode alcançar por nenhum dos dois endereços.
    let internal = UdpSocket::bind("127.0.0.1:0").await.unwrap();
    let port = internal.local_addr().unwrap().port();
    for _ in 0..3 {
        conn.send_to(b"ssrf", format!("127.0.0.1:{port}").parse().unwrap())
            .await
            .unwrap();
        conn.send_to(b"ssrf", format!("{PUBLIC_IP}:{port}").parse().unwrap())
            .await
            .unwrap();
        conn.send_to(b"ataque", outside.local_addr().unwrap())
            .await
            .unwrap();
    }
    let mut buf = [0u8; 16];
    let got = timeout(Duration::from_millis(500), internal.recv_from(&mut buf)).await;
    assert!(got.is_err(), "o relay alcançou um serviço interno");
    assert!(
        outside.try_recv_from(&mut buf).is_err(),
        "o relay mandou tráfego a terceiros"
    );
}

#[tokio::test]
async fn survives_oversized_and_garbage_datagrams() {
    let r = relay(10).await;
    let s = UdpSocket::bind("127.0.0.1:0").await.unwrap();
    for len in [0usize, 1, 3, 19, 20, 1500, 9000, 60_000] {
        for fill in [0u8, 0x40, 0xff] {
            s.send_to(&vec![fill; len], r.local_addr).await.unwrap();
        }
    }
    let c = client(r.local_addr, username("111111111", 60), SECRET).await;
    assert!(c.allocate().await.is_ok());
}

#[tokio::test]
async fn enforces_total_and_per_device_limits_and_frees_ports() {
    let r = relay(6).await;
    let mut clients = Vec::new();
    // Sockets diferentes com a mesma credencial, acima da cota de 4 por dispositivo.
    let user = username("111111111", 60);
    for _ in 0..6 {
        let c = client(r.local_addr, user.clone(), SECRET).await;
        c.allocate().await.map(|_| ()).unwrap();
        clients.push(c);
    }
    let extra = client(r.local_addr, username("222222222", 60), SECRET).await;
    assert!(extra.allocate().await.is_err(), "passou do limite total");
    // A cota derruba o excedente e as portas voltam a ficar livres.
    timeout(Duration::from_secs(8), async {
        while r.allocations() > 4 {
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    })
    .await
    .expect("cota não aplicada");
}
