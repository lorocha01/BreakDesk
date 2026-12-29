//! breakdesk-relay: processo de relay TURN iniciado pelo servidor BreakDesk no Windows (relay.mjs).
//!
//! Configuração só por ambiente, para o segredo não aparecer na lista de processos:
//! `TURN_SECRET`, `BREAKDESK_RELAY_PUBLIC_IP`, `BREAKDESK_RELAY_REALM`, `BREAKDESK_RELAY_LISTEN` (0.0.0.0:3478).
//! Com `BREAKDESK_RELAY_PARENT=1`, encerra quando a entrada padrão fecha (o servidor parou).

use std::time::Duration;

use anyhow::Context;
use breakdesk_relay::{Relay, RelayConfig};
use tokio::io::AsyncReadExt;

/// Teto de memória gasta com nonces (~60 MB). Ao atingir, sai e o servidor reinicia o relay.
const MAX_NONCES: u64 = 500_000;

fn var(name: &str) -> anyhow::Result<String> {
    std::env::var(name).with_context(|| format!("defina {name}"))
}

async fn parent_gone() {
    if std::env::var("BREAKDESK_RELAY_PARENT").as_deref() != Ok("1") {
        return std::future::pending().await;
    }
    let mut buf = [0u8; 64];
    let mut stdin = tokio::io::stdin();
    while matches!(stdin.read(&mut buf).await, Ok(n) if n > 0) {}
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    // Um pânico numa tarefa deixaria o relay mudo: melhor sair e ser reiniciado.
    let default_hook = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        default_hook(info);
        std::process::exit(101);
    }));

    let listen = std::env::var("BREAKDESK_RELAY_LISTEN").unwrap_or_else(|_| "0.0.0.0:3478".into());
    let relay = Relay::start(RelayConfig {
        listen: listen.parse().context("BREAKDESK_RELAY_LISTEN inválido")?,
        public_ip: var("BREAKDESK_RELAY_PUBLIC_IP")?
            .parse()
            .context("BREAKDESK_RELAY_PUBLIC_IP inválido (IPv4)")?,
        realm: var("BREAKDESK_RELAY_REALM")?,
        secret: var("TURN_SECRET")?,
        max_allocations: 400,
        // Cada conexão abre uma alocação por placa de rede; o monitoramento usa quatro conexões.
        max_per_device: 48,
    })
    .await
    .with_context(|| format!("não foi possível abrir a porta UDP {listen}"))?;
    println!("READY {}", relay.local_addr);

    let watchdog = async {
        while relay.nonces_issued() < MAX_NONCES {
            tokio::time::sleep(Duration::from_secs(1)).await;
        }
    };
    tokio::select! {
        _ = parent_gone() => {}
        _ = watchdog => eprintln!("reiniciando: excesso de tentativas sem autenticação"),
    }
    // A leitura de stdin do tokio usa uma thread bloqueante: sai sem esperar por ela.
    std::process::exit(0);
}
