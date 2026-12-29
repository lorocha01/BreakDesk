//! Files of the service. They live in the profile of SYSTEM, which normal users cannot open:
//! the device key is among them.

use std::path::PathBuf;
use std::sync::Mutex;

use crate::block::Blocked;
use anyhow::{Context, Result};
use breakdesk_core::auth::COMEBACK_FOR;
use breakdesk_core::ipc::{Comeback, Unattended};
use breakdesk_core::protocol::now_ms;
use serde::{de::DeserializeOwned, Serialize};

pub fn dir() -> PathBuf {
    let root = std::env::var_os("SystemRoot").unwrap_or_else(|| r"C:\Windows".into());
    PathBuf::from(root).join(r"System32\config\systemprofile\AppData\Local\BreakDesk")
}

/// Folder of the installed programs.
pub fn programs() -> Result<PathBuf> {
    let exe = std::env::current_exe()?;
    Ok(exe.parent().context("sem pasta")?.to_path_buf())
}

/// This computer also runs the BreakDesk server.
pub fn server_script() -> Option<PathBuf> {
    let p = programs()
        .ok()?
        .join(r"Servidor\Iniciar servidor BreakDesk.bat");
    p.exists().then_some(p)
}

pub fn read<T: DeserializeOwned>(name: &str) -> Option<T> {
    serde_json::from_slice(&std::fs::read(dir().join(name)).ok()?).ok()
}

pub fn write<T: Serialize>(name: &str, value: &T) -> Result<()> {
    let path = dir().join(name);
    std::fs::create_dir_all(path.parent().context("sem pasta")?)?;
    let tmp = dir().join(format!("{name}.novo"));
    std::fs::write(&tmp, serde_json::to_vec(value)?)?;
    std::fs::rename(&tmp, path).with_context(|| format!("gravar {name}"))
}

fn remove(name: &str) {
    let _ = std::fs::remove_file(dir().join(name));
}

const UNATTENDED: &str = "computador.json";
const COMEBACK: &str = "retorno.json";
const REOPEN: &str = "reabrir.json";
const WIN_L: &str = "win-l.json";
const TRACKING: &str = "registrar-uso.json";
const BLOCKED: &str = "sites-bloqueados.json";
const SITES: &str = "registrar-sites.json";

pub fn unattended() -> Option<Unattended> {
    read(UNATTENDED)
}
pub fn save_unattended(u: &Unattended) -> Result<()> {
    write(UNATTENDED, u)
}

/// Ticket still valid of the technician who may come back.
pub fn comeback() -> Option<Comeback> {
    read(COMEBACK).filter(Comeback::is_valid)
}
pub fn save_comeback(c: Comeback) -> Result<()> {
    // The one who asks does not choose for how long.
    let limit = now_ms() + COMEBACK_FOR.as_millis() as i64;
    write(
        COMEBACK,
        &Comeback {
            expires_ms: c.expires_ms.min(limit),
            ..c
        },
    )
}
pub fn forget_comeback() {
    remove(COMEBACK);
}

/// Policies to put back (see `win_l`).
pub fn win_l<T: DeserializeOwned>() -> Option<T> {
    read(WIN_L)
}
pub fn save_win_l<T: Serialize>(all: &[T]) -> Result<()> {
    if all.is_empty() {
        remove(WIN_L);
        return Ok(());
    }
    write(WIN_L, &all)
}

/// The time of use is being recorded.
pub fn tracking() -> bool {
    read(TRACKING).unwrap_or(false)
}
pub fn set_tracking(on: bool) -> Result<()> {
    write(TRACKING, &on)?;
    // Turning the time of use on again later does not bring the sites back by surprise.
    if !on {
        remove(SITES);
    }
    Ok(())
}

/// The sites are being recorded too.
pub fn sites() -> bool {
    tracking() && read(SITES).unwrap_or(false)
}
pub fn set_sites(on: bool) -> Result<()> {
    anyhow::ensure!(!on || tracking(), "ligue antes o registro do tempo de uso");
    write(SITES, &on)
}

/// Sites this computer does not open (see `block`).
pub fn blocked() -> Blocked {
    read(BLOCKED).unwrap_or_default()
}
pub fn save_blocked(b: &Blocked) -> Result<()> {
    write(BLOCKED, b)
}

/// After an update: session whose programs must be opened again.
pub fn reopen_in(session: u32) -> Result<()> {
    write(REOPEN, &session)
}
pub fn take_reopen() -> Option<u32> {
    let s = read(REOPEN);
    remove(REOPEN);
    s
}

pub fn start_log(role: &str) {
    let path = dir().join("servico.log");
    if !matches!(role, "run" | "helper" | "login") || std::fs::create_dir_all(dir()).is_err() {
        return;
    }
    if role == "run" && std::fs::metadata(&path).is_ok_and(|m| m.len() > 2 << 20) {
        let _ = std::fs::rename(&path, dir().join("servico.anterior.log"));
    }
    let Ok(f) = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(path)
    else {
        return;
    };
    tracing_subscriber::fmt()
        .with_env_filter(tracing_subscriber::EnvFilter::new(
            "info,webrtc=warn,webrtc_ice=error,webrtc_sctp=warn,webrtc_dtls=warn",
        ))
        .with_ansi(false)
        .with_writer(Mutex::new(f))
        .init();
}
