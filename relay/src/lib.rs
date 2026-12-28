//! Relay TURN/UDP para quando o servidor do BreakDesk roda num PC comum, atrás do roteador.
//!
//! O protocolo é o do crate `turn` (webrtc-rs). Este crate acrescenta o que falta para expor
//! o relay na internet a partir de uma rede doméstica:
//!
//! - **Uma porta só no roteador.** Os endereços de relay anunciados usam o IP público, mas o
//!   tráfego entre duas alocações deste relay é entregue internamente (loopback). Não depende
//!   de *hairpin NAT* nem de encaminhar uma faixa de portas.
//! - **Sem acesso à rede interna.** Destinos privados, loopback e o próprio IP público (fora
//!   das alocações ativas) são descartados.
//! - **Robustez.** Erros transitórios de UDP (no Windows, `WSAECONNRESET` e `WSAEMSGSIZE`)
//!   encerrariam o laço de leitura do crate; aqui são ignorados.
//! - **Limites** de alocações (total e por dispositivo) e de requisições.

use std::any::Any;
use std::collections::{HashMap, HashSet};
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use async_trait::async_trait;
use base64::prelude::{Engine, BASE64_STANDARD};
use parking_lot::Mutex;
use ring::hmac;
use tokio::net::UdpSocket;
use turn::auth::{generate_auth_key, AuthHandler};
use turn::relay::RelayAddressGenerator;
use turn::server::config::{ConnConfig, ServerConfig};
use turn::server::Server;
use webrtc_util::Conn;

type UtilResult<T> = webrtc_util::Result<T>;
type Ports = Arc<Mutex<HashSet<u16>>>;

pub struct RelayConfig {
    /// Onde escutar (ex.: `0.0.0.0:3478`).
    pub listen: SocketAddr,
    /// IP público anunciado nos endereços de relay.
    pub public_ip: Ipv4Addr,
    pub realm: String,
    /// Mesmo `TURN_SECRET` do servidor BreakDesk.
    pub secret: String,
    pub max_allocations: usize,
    pub max_per_device: usize,
}

/// Credencial do esquema "TURN REST API" (igual à do coturn e a `server/src/turn.ts`).
pub fn rest_password(secret: &str, username: &str) -> String {
    let key = hmac::Key::new(hmac::HMAC_SHA1_FOR_LEGACY_USE_ONLY, secret.as_bytes());
    BASE64_STANDARD.encode(hmac::sign(&key, username.as_bytes()))
}

/// Valida `"<expiração-unix>:<deviceId>"` e devolve o deviceId.
fn parse_username(username: &str, now: u64) -> Option<&str> {
    let (expiry, device) = username.split_once(':')?;
    (expiry.parse::<u64>().ok()? > now && !device.is_empty()).then_some(device)
}

struct RestAuth {
    realm: String,
    secret: String,
}

impl AuthHandler for RestAuth {
    fn auth_handle(
        &self,
        username: &str,
        _realm: &str,
        _src: SocketAddr,
    ) -> Result<Vec<u8>, turn::Error> {
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(u64::MAX, |d| d.as_secs());
        parse_username(username, now)
            .ok_or_else(|| turn::Error::Other("credencial inválida ou expirada".into()))?;
        let password = rest_password(&self.secret, username);
        Ok(generate_auth_key(username, &self.realm, &password))
    }
}

/// Só endereços roteáveis na internet (mesmas faixas negadas em `infra/coturn/turnserver.conf`).
pub fn is_public_ipv4(ip: Ipv4Addr) -> bool {
    let [a, b, c, _] = ip.octets();
    !(a == 0
        || a == 10
        || a == 127
        || (a == 100 && (64..128).contains(&b))
        || (a == 169 && b == 254)
        || (a == 172 && (16..32).contains(&b))
        || (a == 192 && b == 0 && (c == 0 || c == 2))
        || (a == 192 && b == 88 && c == 99)
        || (a == 192 && b == 168)
        || (a == 198 && (b == 18 || b == 19))
        || (a == 198 && b == 51 && c == 100)
        || (a == 203 && b == 0 && c == 113)
        || a >= 224)
}

/// Recebe ignorando erros transitórios (ver documentação do módulo).
async fn recv_resilient(sock: &UdpSocket, buf: &mut [u8]) -> (usize, SocketAddr) {
    loop {
        match sock.recv_from(buf).await {
            Ok(r) => return r,
            Err(_) => tokio::time::sleep(Duration::from_millis(1)).await,
        }
    }
}

/// O que um socket UDP não conectado realmente faz.
#[async_trait]
trait Datagrams: Send + Sync + 'static {
    async fn recv_from(&self, buf: &mut [u8]) -> (usize, SocketAddr);
    async fn send_to(&self, buf: &[u8], target: SocketAddr) -> std::io::Result<usize>;
    fn local_addr(&self) -> std::io::Result<SocketAddr>;
}

/// Adapta para o `Conn` do webrtc-rs, cujos métodos de socket conectado não se aplicam aqui.
struct Unconnected<T>(T);

fn unsupported<T>() -> UtilResult<T> {
    Err(std::io::Error::from(std::io::ErrorKind::Unsupported).into())
}

#[async_trait]
impl<T: Datagrams> Conn for Unconnected<T> {
    async fn connect(&self, _addr: SocketAddr) -> UtilResult<()> {
        unsupported()
    }
    async fn recv(&self, _buf: &mut [u8]) -> UtilResult<usize> {
        unsupported()
    }
    async fn recv_from(&self, buf: &mut [u8]) -> UtilResult<(usize, SocketAddr)> {
        Ok(self.0.recv_from(buf).await)
    }
    async fn send(&self, _buf: &[u8]) -> UtilResult<usize> {
        unsupported()
    }
    async fn send_to(&self, buf: &[u8], target: SocketAddr) -> UtilResult<usize> {
        Ok(self.0.send_to(buf, target).await?)
    }
    fn local_addr(&self) -> UtilResult<SocketAddr> {
        Ok(self.0.local_addr()?)
    }
    fn remote_addr(&self) -> Option<SocketAddr> {
        None
    }
    async fn close(&self) -> UtilResult<()> {
        Ok(())
    }
    fn as_any(&self) -> &(dyn Any + Send + Sync) {
        self
    }
}

/// Socket público (3478): entrega ao crate só o que passa no limite de requisições.
struct Listener {
    sock: UdpSocket,
    local: SocketAddr,
    bucket: Mutex<Bucket>,
    errors_sent: Arc<AtomicU64>,
}

/// Requisições STUN/TURN de controle (exceto Binding); dados não contam.
const REQUESTS_PER_SEC: f64 = 100.0;
const REQUESTS_BURST: f64 = 400.0;

struct Bucket {
    tokens: f64,
    at: Instant,
}

impl Bucket {
    fn take(&mut self, now: Instant) -> bool {
        let dt = now.saturating_duration_since(self.at).as_secs_f64();
        self.at = now;
        self.tokens = (self.tokens + dt * REQUESTS_PER_SEC).min(REQUESTS_BURST);
        let ok = self.tokens >= 1.0;
        if ok {
            self.tokens -= 1.0;
        }
        ok
    }
}

/// Tipo de uma mensagem STUN (os 2 primeiros bits são 0); `None` para ChannelData.
fn stun_type(pkt: &[u8]) -> Option<u16> {
    (pkt.len() >= 20 && pkt[0] & 0xC0 == 0).then(|| u16::from_be_bytes([pkt[0], pkt[1]]))
}
const STUN_CLASS: u16 = 0x0110;
const STUN_BINDING_REQUEST: u16 = 0x0001;

#[async_trait]
impl Datagrams for Listener {
    async fn recv_from(&self, buf: &mut [u8]) -> (usize, SocketAddr) {
        loop {
            let (n, from) = recv_resilient(&self.sock, buf).await;
            let is_control = stun_type(&buf[..n])
                .is_some_and(|t| t & STUN_CLASS == 0 && t != STUN_BINDING_REQUEST);
            if !is_control || self.bucket.lock().take(Instant::now()) {
                return (n, from);
            }
        }
    }

    async fn send_to(&self, buf: &[u8], target: SocketAddr) -> std::io::Result<usize> {
        // Cada erro de autenticação (401/438) cria um nonce que o crate nunca descarta.
        if stun_type(buf).is_some_and(|t| t & STUN_CLASS == STUN_CLASS) {
            self.errors_sent.fetch_add(1, Ordering::Relaxed);
        }
        self.sock.send_to(buf, target).await
    }

    fn local_addr(&self) -> std::io::Result<SocketAddr> {
        Ok(self.local)
    }
}

/// Socket de uma alocação: filtra destinos e curto-circuita relay <-> relay.
struct RelaySocket {
    sock: UdpSocket,
    port: u16,
    public_ip: Ipv4Addr,
    active: Ports,
}

impl Drop for RelaySocket {
    fn drop(&mut self) {
        self.active.lock().remove(&self.port);
    }
}

impl RelaySocket {
    /// Destino real de um pacote, ou `None` se for proibido.
    fn route(&self, target: SocketAddr) -> Option<SocketAddr> {
        let IpAddr::V4(ip) = target.ip() else {
            return None;
        };
        if ip == self.public_ip {
            return self
                .active
                .lock()
                .contains(&target.port())
                .then(|| SocketAddr::from((Ipv4Addr::LOCALHOST, target.port())));
        }
        (is_public_ipv4(ip) && target.port() != 0).then_some(target)
    }

    /// Origem como o par a conhece, ou `None` se o pacote deve ser descartado.
    fn source(&self, from: SocketAddr) -> Option<SocketAddr> {
        if from.ip().is_loopback() {
            return self
                .active
                .lock()
                .contains(&from.port())
                .then(|| SocketAddr::from((self.public_ip, from.port())));
        }
        Some(from)
    }
}

#[async_trait]
impl Datagrams for RelaySocket {
    async fn recv_from(&self, buf: &mut [u8]) -> (usize, SocketAddr) {
        loop {
            let (n, from) = recv_resilient(&self.sock, buf).await;
            if let Some(src) = self.source(from) {
                return (n, src);
            }
        }
    }

    async fn send_to(&self, buf: &[u8], target: SocketAddr) -> std::io::Result<usize> {
        // Destino proibido: descarta em silêncio, como uma perda de pacote.
        match self.route(target) {
            Some(to) => self.sock.send_to(buf, to).await,
            None => Ok(buf.len()),
        }
    }

    fn local_addr(&self) -> std::io::Result<SocketAddr> {
        self.sock.local_addr()
    }
}

struct Generator {
    public_ip: Ipv4Addr,
    active: Ports,
    max: usize,
}

#[async_trait]
impl RelayAddressGenerator for Generator {
    fn validate(&self) -> Result<(), turn::Error> {
        Ok(())
    }

    async fn allocate_conn(
        &self,
        use_ipv4: bool,
        requested_port: u16,
    ) -> Result<(Arc<dyn Conn + Send + Sync>, SocketAddr), turn::Error> {
        if !use_ipv4 {
            return Err(turn::Error::Other("somente IPv4".into()));
        }
        let sock = UdpSocket::bind((Ipv4Addr::UNSPECIFIED, requested_port)).await?;
        let port = sock.local_addr()?.port();
        {
            let mut active = self.active.lock();
            if active.len() >= self.max {
                return Err(turn::Error::Other("limite de alocações atingido".into()));
            }
            active.insert(port);
        }
        let conn = RelaySocket {
            sock,
            port,
            public_ip: self.public_ip,
            active: Arc::clone(&self.active),
        };
        Ok((
            Arc::new(Unconnected(conn)),
            SocketAddr::from((self.public_ip, port)),
        ))
    }
}

pub struct Relay {
    pub local_addr: SocketAddr,
    active: Ports,
    errors_sent: Arc<AtomicU64>,
    /// Também mantém o servidor vivo: abortar a tarefa o encerra.
    quota: tokio::task::JoinHandle<()>,
}

impl Relay {
    pub async fn start(cfg: RelayConfig) -> anyhow::Result<Relay> {
        anyhow::ensure!(cfg.secret.len() >= 16, "TURN_SECRET ausente ou curto");
        let sock = UdpSocket::bind(cfg.listen).await?;
        let local_addr = sock.local_addr()?;
        let active = Ports::default();
        let errors_sent = Arc::new(AtomicU64::new(0));
        let listener = Listener {
            sock,
            local: local_addr,
            bucket: Mutex::new(Bucket {
                tokens: REQUESTS_BURST,
                at: Instant::now(),
            }),
            errors_sent: Arc::clone(&errors_sent),
        };
        let server = Server::new(ServerConfig {
            conn_configs: vec![ConnConfig {
                conn: Arc::new(Unconnected(listener)),
                relay_addr_generator: Box::new(Generator {
                    public_ip: cfg.public_ip,
                    active: Arc::clone(&active),
                    max: cfg.max_allocations,
                }),
            }],
            realm: cfg.realm.clone(),
            auth_handler: Arc::new(RestAuth {
                realm: cfg.realm,
                secret: cfg.secret,
            }),
            channel_bind_timeout: Duration::ZERO, // padrão do crate (10 min)
            alloc_close_notify: None,
        })
        .await?;
        let quota = tokio::spawn(enforce_quota(server, cfg.max_per_device));
        Ok(Relay {
            local_addr,
            active,
            errors_sent,
            quota,
        })
    }

    pub fn allocations(&self) -> usize {
        self.active.lock().len()
    }

    /// Nonces acumulados pelo crate (aproximação por cima): o processo reinicia ao passar do teto.
    pub fn nonces_issued(&self) -> u64 {
        self.errors_sent.load(Ordering::Relaxed)
    }
}

impl Drop for Relay {
    fn drop(&mut self) {
        self.quota.abort();
    }
}

/// O crate não tem cota por usuário: confere a cada 2 s e encerra o excedente mais novo.
async fn enforce_quota(server: Server, max_per_device: usize) {
    let mut tick = tokio::time::interval(Duration::from_secs(2));
    loop {
        tick.tick().await;
        let Ok(infos) = server.get_allocations_info(None).await else {
            continue;
        };
        let names = infos.into_values().map(|i| i.username);
        for name in over_quota(names, max_per_device) {
            let _ = server.delete_allocations_by_username(name).await;
        }
    }
}

/// Usernames a encerrar. Cada sessão tem o seu (`expiração:deviceId`): caem os mais recentes.
fn over_quota(usernames: impl Iterator<Item = String>, max: usize) -> Vec<String> {
    let mut by_device: HashMap<String, HashMap<String, usize>> = HashMap::new();
    for u in usernames {
        let device = u.split_once(':').map_or("", |(_, d)| d).to_string();
        *by_device.entry(device).or_default().entry(u).or_default() += 1;
    }
    let mut out = Vec::new();
    for names in by_device.into_values() {
        let mut total: usize = names.values().sum();
        let mut names: Vec<_> = names.into_iter().collect();
        names.sort(); // mesma quantidade de dígitos na expiração: ordem cronológica
        while total > max {
            let Some((name, n)) = names.pop() else { break };
            total -= n;
            out.push(name);
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rest_password_matches_openssl_vector() {
        // printf '1700000000:123456789' | openssl dgst -sha1 -hmac segredo-de-teste -binary | base64
        assert_eq!(
            rest_password("segredo-de-teste", "1700000000:123456789"),
            "h24anu23rggdjWuUf0j+2GZHqaA="
        );
    }

    #[test]
    fn username_requires_future_expiry_and_device() {
        assert_eq!(parse_username("100:123456789", 99), Some("123456789"));
        for bad in ["100:123456789", "101:", "101", "x:123456789", ""] {
            assert_eq!(parse_username(bad, 100), None, "{bad}");
        }
    }

    #[test]
    fn private_ranges_are_not_public() {
        for ip in [
            "0.0.0.0",
            "10.1.2.3",
            "100.64.0.1",
            "127.0.0.1",
            "169.254.169.254",
            "172.16.0.1",
            "172.31.255.255",
            "192.168.0.1",
            "198.18.0.1",
            "224.0.0.1",
            "255.255.255.255",
        ] {
            assert!(!is_public_ipv4(ip.parse().unwrap()), "{ip}");
        }
        for ip in [
            "1.1.1.1",
            "100.63.0.1",
            "100.128.0.1",
            "172.32.0.1",
            "177.10.20.30",
        ] {
            assert!(is_public_ipv4(ip.parse().unwrap()), "{ip}");
        }
    }

    #[test]
    fn request_bucket_limits_and_refills() {
        let t = Instant::now();
        let mut b = Bucket {
            tokens: REQUESTS_BURST,
            at: t,
        };
        assert_eq!((0..1000).filter(|_| b.take(t)).count(), 400);
        assert_eq!(
            (0..1000)
                .filter(|_| b.take(t + Duration::from_secs(1)))
                .count(),
            100
        );
    }

    #[test]
    fn quota_drops_newest_sessions_of_the_abusing_device_only() {
        let mut v = vec!["200:B".to_string(); 3];
        v.extend(vec!["100:A".to_string(); 3]);
        v.extend(vec!["300:A".to_string(); 3]);
        assert_eq!(over_quota(v.into_iter(), 4), vec!["300:A".to_string()]);
    }
}
