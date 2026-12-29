//! Requests from the app to the service (see `ServiceMsg`): a closed list, on purpose. Nothing
//! here runs a command or opens a file chosen by the caller.

use std::fs::File;
use std::io::Read;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use anyhow::{bail, ensure, Context, Result};
use breakdesk_core::ipc::*;
use breakdesk_core::win::pipe;
use windows::core::{s, w, BOOL, HSTRING, PCWSTR};
use windows::Win32::Foundation::*;
use windows::Win32::Security::*;
use windows::Win32::System::LibraryLoader::*;
use windows::Win32::System::Registry::*;
use windows::Win32::System::Shutdown::*;

use crate::{block, session, store, update, usage, win_l};

const VERSION: &str = env!("CARGO_PKG_VERSION");
const MAX_INSTALLER: u64 = 512 << 20;

pub fn listen() -> Result<()> {
    let mut listener = pipe::Listener::new(SERVICE_PIPE, pipe::SYSTEM_SDDL)?;
    std::thread::spawn(move || loop {
        match listener.accept() {
            Ok(conn) => {
                std::thread::spawn(move || {
                    if let Err(e) = serve(conn) {
                        tracing::warn!("pedido: {e:#}");
                    }
                });
            }
            Err(e) => {
                tracing::warn!("{e:#}");
                std::thread::sleep(Duration::from_millis(500));
            }
        }
    });
    Ok(())
}

fn serve(mut conn: File) -> Result<()> {
    let peer = pipe::check_client(&conn, &["BreakDesk.exe", "BreakDeskService.exe"])?;
    let msg: ServiceMsg = read_msg(&mut conn)?;
    let mut reply = ServiceReply {
        version: VERSION.into(),
        is_server: store::server_script().is_some(),
        tracking: store::tracking(),
        sites: store::sites(),
        ..Default::default()
    };
    let mut held = None;
    let r = match msg {
        ServiceMsg::Status => Ok(()),
        ServiceMsg::Configure(u) => store::save_unattended(&u),
        ServiceMsg::SecureAttention => secure_attention(),
        ServiceMsg::Restart(ticket) => store::save_comeback(ticket).and_then(|_| restart()),
        ServiceMsg::Comeback => {
            reply.comeback = store::comeback();
            Ok(())
        }
        ServiceMsg::ForgetComeback => {
            store::forget_comeback();
            Ok(())
        }
        ServiceMsg::Usage(until) => {
            reply.usage = Some(usage::report(until.as_deref()));
            Ok(())
        }
        ServiceMsg::TrackUsage(on) => {
            tracing::info!("registro do tempo de uso: {on}");
            store::set_tracking(on)
        }
        ServiceMsg::TrackSites(on) => {
            tracing::info!("registro dos sites: {on}");
            store::set_sites(on)
        }
        ServiceMsg::BlockSites { block, allow } => {
            block::change(&block, &allow).map(|all| reply.blocked = all)
        }
        ServiceMsg::HoldWinL => win_l::hold(peer.session).map(|h| held = Some(h)),
        ServiceMsg::Update { signature, len } => install(&mut conn, &signature, len, peer.session),
    };
    if let Err(e) = r {
        tracing::warn!("{e:#}");
        reply.error = Some(format!("{e:#}"));
    }
    write_msg(&mut conn, &reply)?;
    if held.is_some() {
        // Until the other side closes the connection, or dies.
        let _ = conn.read(&mut [0]);
    }
    Ok(())
}

fn install(conn: &mut File, signature: &str, len: u64, session: u32) -> Result<()> {
    ensure!(len <= MAX_INSTALLER, "instalador grande demais");
    let mut bytes = Vec::new();
    conn.take(len).read_to_end(&mut bytes)?;
    ensure!(bytes.len() as u64 == len, "instalador incompleto");
    let version = update::check(&bytes, signature, &update::public_key()?, VERSION)?;
    let dir = store::dir().join("atualizacao");
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir)?;
    let file = dir.join(format!("BreakDesk-Setup-{version}.exe"));
    std::fs::write(&file, &bytes)?;
    store::reopen_in(session)?;
    tracing::info!("instalando a versão {version}");
    let opened = std::process::Command::new(&file)
        .args(["/S", "/UPDATE", "/SERVICE"])
        .current_dir(&dir)
        .spawn()
        .context("abrir o instalador")
        .and_then(|mut p| {
            // It stops this service in a moment: only one that could not even start ends first.
            std::thread::sleep(Duration::from_millis(600));
            match p.try_wait()? {
                Some(status) => bail!("o instalador fechou sem instalar ({status})"),
                None => Ok(()),
            }
        });
    if opened.is_err() {
        store::take_reopen();
    }
    opened
}

fn enable_shutdown_privilege() -> Result<()> {
    let token = session::own_token(TOKEN_ADJUST_PRIVILEGES | TOKEN_QUERY)?;
    let mut tp = TOKEN_PRIVILEGES {
        PrivilegeCount: 1,
        ..Default::default()
    };
    unsafe {
        LookupPrivilegeValueW(None, w!("SeShutdownPrivilege"), &mut tp.Privileges[0].Luid)?;
        tp.Privileges[0].Attributes = SE_PRIVILEGE_ENABLED;
        AdjustTokenPrivileges(token.0, false, Some(&tp), 0, None, None)?;
    }
    Ok(())
}

static RESTART_ASKED: Mutex<Option<Instant>> = Mutex::new(None);

/// Windows is going down: the login screen host waits for the next start. Expires in case someone
/// cancels the restart.
pub fn restarting() -> bool {
    let asked = *RESTART_ASKED.lock().unwrap();
    asked.is_some_and(|t| t.elapsed() < Duration::from_secs(300))
}

fn restart() -> Result<()> {
    enable_shutdown_privilege()?;
    let text = HSTRING::from(
        "O BreakDesk vai reiniciar este computador, a pedido de quem está prestando o suporte.",
    );
    unsafe {
        InitiateSystemShutdownExW(
            None,
            &text,
            5,
            true,
            true,
            SHTDN_REASON_MAJOR_OTHER | SHTDN_REASON_FLAG_PLANNED,
        )
    }
    .context("reiniciar")?;
    *RESTART_ASKED.lock().unwrap() = Some(Instant::now());
    tracing::info!("reiniciando o Windows");
    Ok(())
}

const POLICY_KEY: PCWSTR = w!(r"SOFTWARE\Microsoft\Windows\CurrentVersion\Policies\System");
const POLICY: PCWSTR = w!("SoftwareSASGeneration");

/// Windows only takes Ctrl+Alt+Del from a service, and only if this policy allows it: allowed for
/// the moment of the call, and then put back as it was.
fn secure_attention() -> Result<()> {
    let mut old = 0u32;
    let mut size = 4;
    let found = unsafe {
        RegGetValueW(
            HKEY_LOCAL_MACHINE,
            POLICY_KEY,
            POLICY,
            RRF_RT_REG_DWORD,
            None,
            Some(&mut old as *mut u32 as *mut _),
            Some(&mut size),
        )
    }
    .is_ok();
    let set = |v: u32| unsafe {
        RegSetKeyValueW(
            HKEY_LOCAL_MACHINE,
            POLICY_KEY,
            POLICY,
            REG_DWORD.0,
            Some(&v as *const u32 as *const _),
            4,
        )
        .ok()
    };
    let allowed = found && old & 1 == 1;
    if !allowed {
        set(1).context("política do Ctrl+Alt+Del")?;
    }
    let r = send_sas();
    if !allowed {
        std::thread::sleep(Duration::from_millis(300));
        let back = if found {
            set(old)
        } else {
            unsafe { RegDeleteKeyValueW(HKEY_LOCAL_MACHINE, POLICY_KEY, POLICY) }.ok()
        };
        if let Err(e) = back {
            tracing::warn!("política do Ctrl+Alt+Del: {e}");
        }
    }
    r
}

fn send_sas() -> Result<()> {
    unsafe {
        let lib =
            LoadLibraryExW(w!("sas.dll"), None, LOAD_LIBRARY_SEARCH_SYSTEM32).context("sas.dll")?;
        let f = GetProcAddress(lib, s!("SendSAS")).context("SendSAS")?;
        let f: unsafe extern "system" fn(BOOL) = std::mem::transmute(f);
        f(FALSE);
        let _ = FreeLibrary(lib);
    }
    Ok(())
}
