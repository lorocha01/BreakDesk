//! BreakDeskService: a normal program cannot see nor touch the UAC prompt, the lock screen and
//! the login screen, restart into a session nobody opened, or update itself without asking for an
//! administrator. This service can, and does only that. See docs/SERVICO.md.
//!
//! One executable, three roles: the service itself (`run`), the helper it keeps in each session
//! with someone logged on (`helper`) and the host of the login screen (`login`).
#![windows_subsystem = "windows"]
#![cfg_attr(not(windows), allow(dead_code))]

mod update;

#[cfg(windows)]
mod block;
#[cfg(windows)]
mod control;
#[cfg(windows)]
mod helper;
#[cfg(windows)]
mod login;
#[cfg(windows)]
mod scm;
#[cfg(windows)]
mod session;
#[cfg(windows)]
mod sites;
#[cfg(windows)]
mod store;
#[cfg(windows)]
mod usage;
#[cfg(windows)]
mod win_l;

#[cfg(windows)]
fn main() {
    let role = std::env::args().nth(1).unwrap_or_default();
    store::start_log(&role);
    let r = match role.as_str() {
        "run" => scm::dispatch(),
        "helper" => helper::run(),
        "login" => login::run(),
        "install" => scm::install(),
        "uninstall" => scm::uninstall(),
        "stop" => scm::stop(),
        _ => Err(anyhow::anyhow!("uso: install | uninstall | stop")),
    };
    if let Err(e) = r {
        tracing::error!("{role}: {e:#}");
        eprintln!("{e:#}");
        std::process::exit(1);
    }
}

#[cfg(not(windows))]
fn main() {
    eprintln!("O serviço do BreakDesk existe só no Windows.");
    std::process::exit(1);
}
