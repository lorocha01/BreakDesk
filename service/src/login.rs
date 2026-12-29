//! Host of the login screen: answers for this computer while nobody is logged on (after a
//! restart, for instance). Accepts the permanent password, or the ticket of whoever asked for the
//! restart. No files nor chat: there is no user yet, and this process is SYSTEM.

use std::sync::Arc;
use std::time::Duration;

use anyhow::{Context, Result};
use breakdesk_core::agent::{Agent, AgentConfig};
use breakdesk_core::auth::AccessKeys;
use breakdesk_core::identity::Identity;
use breakdesk_core::ipc::Comeback;
use breakdesk_core::protocol::Permissions;
use breakdesk_core::settings::Store;

use crate::{helper, session, store};

/// There is something to answer with.
pub fn wanted() -> bool {
    store::unattended().is_some_and(|u| u.permanent_hash.is_some() || store::comeback().is_some())
}

pub fn run() -> Result<()> {
    helper::prepare_process();
    let session = session::current()?;
    let u = store::unattended().context("computador não configurado")?;
    let access = AccessKeys::default();
    access.configure(false, true, 8);
    access.set_permanent_hash(u.permanent_hash);
    access.set_comeback(store::comeback());
    let access = Arc::new(access);
    let keys = access.clone();
    let agent = Agent::new(AgentConfig {
        server: u.server_url,
        discover: true,
        identity: Arc::new(Identity::import(&u.key)?),
        store: Arc::new(Store::new(store::dir())?),
        access,
        name: u.name,
        allowed_device_ids: u.allowed_device_ids,
        permissions: Permissions {
            input: true,
            files: false,
            chat: false,
        },
        receive_dir: store::dir(),
        fps: u.fps,
        force_relay: u.force_relay,
        login_screen: true,
        // Once someone logs on, the app takes over and this session ends: the ticket brings the
        // technician back to it.
        on_authorized: Some(Arc::new(move |viewer| {
            let (ticket, record) = Comeback::issue(viewer);
            if let Err(e) = store::save_comeback(record.clone()) {
                tracing::warn!("retorno: {e:#}");
                return None;
            }
            keys.set_comeback(Some(record));
            Some(ticket)
        })),
    })?;
    let rt = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()?;
    tracing::info!("atendendo na tela de login, sessão {session}");
    rt.block_on(async {
        let (tx, rx) = tokio::sync::watch::channel(None);
        tokio::spawn(async move {
            while !session::has_user(session) {
                tokio::time::sleep(Duration::from_millis(500)).await;
            }
            tracing::info!("alguém entrou: o aplicativo assume");
            let _ = tx.send(Some("handover"));
            // `tx` must outlive the agent.
            std::future::pending::<()>().await;
        });
        agent.run(rx).await
    })
}
