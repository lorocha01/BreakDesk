//! Finds BreakDesk servers on the local network (UDP broadcast).

use serde::Serialize;
use std::time::{Duration, Instant};

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Server {
    pub url: String,
    pub id: String,
    pub public_url: Option<String>,
}

pub fn find(timeout: Duration) -> anyhow::Result<Vec<Server>> {
    use std::net::{Ipv4Addr, SocketAddrV4, UdpSocket};
    const PORT: u16 = 41234;
    let sock = UdpSocket::bind((Ipv4Addr::UNSPECIFIED, 0))?;
    sock.set_broadcast(true)?;
    let probe = b"BREAKDESK_DISCOVER_V1";
    let mut targets: Vec<Ipv4Addr> = vec![Ipv4Addr::LOCALHOST, Ipv4Addr::BROADCAST];
    if let Ok(ifaces) = if_addrs::get_if_addrs() {
        for i in ifaces {
            if let if_addrs::IfAddr::V4(v4) = i.addr {
                if v4.ip.is_loopback() {
                    continue;
                }
                let b = v4
                    .broadcast
                    .unwrap_or_else(|| Ipv4Addr::from(u32::from(v4.ip) | !u32::from(v4.netmask)));
                if !targets.contains(&b) {
                    targets.push(b);
                }
            }
        }
    }
    for t in &targets {
        let _ = sock.send_to(probe, SocketAddrV4::new(*t, PORT));
    }
    let deadline = Instant::now() + timeout;
    // (id do servidor, url, é_localhost, endereço público)
    let mut found: Vec<(String, String, bool, Option<String>)> = Vec::new();
    let mut buf = [0u8; 512];
    loop {
        let left = deadline.saturating_duration_since(Instant::now());
        if left.is_zero() {
            break;
        }
        sock.set_read_timeout(Some(left.max(Duration::from_millis(5))))?;
        let (n, from) = match sock.recv_from(&mut buf) {
            Ok(r) => r,
            // No Windows, a procura enviada a uma porta fechada (ex.: 127.0.0.1 sem servidor)
            // volta como WSAECONNRESET; isso não pode encerrar a escuta das respostas da rede.
            Err(e)
                if matches!(
                    e.kind(),
                    std::io::ErrorKind::ConnectionReset
                        | std::io::ErrorKind::ConnectionRefused
                        | std::io::ErrorKind::Interrupted
                ) =>
            {
                continue
            }
            Err(_) => break,
        };
        let Ok(v) = serde_json::from_slice::<serde_json::Value>(&buf[..n]) else {
            continue;
        };
        if v.get("breakdesk").and_then(|x| x.as_u64()) != Some(1) {
            continue;
        }
        let Some(port) = v.get("port").and_then(|x| x.as_u64()) else {
            continue;
        };
        let id = v
            .get("id")
            .and_then(|x| x.as_str())
            .unwrap_or("")
            .to_string();
        let local = from.ip().is_loopback();
        let host = if local {
            "localhost".to_string()
        } else {
            from.ip().to_string()
        };
        let url = format!("http://{host}:{port}");
        // Só aceita endereço público https:// (anunciado pelo PC servidor com acesso pela internet).
        let public_url = v
            .get("publicUrl")
            .and_then(|x| x.as_str())
            .filter(|u| u.starts_with("https://") && u.len() < 256)
            .map(str::to_string);
        if !found.iter().any(|f| f.1 == url) {
            found.push((id, url, local, public_url));
        }
    }
    // Ordem canônica: menor id primeiro (todos os computadores escolhem o mesmo servidor);
    // para o mesmo servidor, o endereço localhost vem antes. Um endereço por servidor.
    found.sort_by(|a, b| a.0.cmp(&b.0).then(b.2.cmp(&a.2)));
    let mut out: Vec<Server> = Vec::new();
    let mut seen: Vec<String> = Vec::new();
    for (id, url, _, public_url) in found {
        if !id.is_empty() && seen.contains(&id) {
            continue;
        }
        seen.push(id.clone());
        out.push(Server {
            url,
            id,
            public_url,
        });
    }
    Ok(out)
}
