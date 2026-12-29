//! Registration with Windows and the supervisor: which role runs in which session.

use std::collections::{HashMap, HashSet};
use std::ffi::{OsStr, OsString};
use std::sync::mpsc;
use std::time::{Duration, Instant};

use anyhow::{bail, Result};
use windows_service::service::*;
use windows_service::service_control_handler::{self, ServiceControlHandlerResult};
use windows_service::service_manager::{ServiceManager, ServiceManagerAccess};
use windows_service::{define_windows_service, service_dispatcher};

use crate::session::{self, Child, Job};
use crate::{block, control, login, store, usage, win_l};

const NAME: &str = "BreakDesk";
const TICK: Duration = Duration::from_secs(1);

fn info() -> Result<ServiceInfo> {
    Ok(ServiceInfo {
        name: OsString::from(NAME),
        display_name: OsString::from("BreakDesk"),
        service_type: ServiceType::OWN_PROCESS,
        start_type: ServiceStartType::AutoStart,
        error_control: ServiceErrorControl::Normal,
        executable_path: std::env::current_exe()?,
        launch_arguments: vec![OsString::from("run")],
        dependencies: vec![],
        account_name: None,
        account_password: None,
    })
}

pub fn install() -> Result<()> {
    let manager = ServiceManager::local_computer(
        None::<&OsStr>,
        ServiceManagerAccess::CONNECT | ServiceManagerAccess::CREATE_SERVICE,
    )?;
    let access = ServiceAccess::CHANGE_CONFIG | ServiceAccess::START | ServiceAccess::QUERY_STATUS;
    let info = info()?;
    let s = match manager.open_service(NAME, access) {
        Ok(s) => {
            s.change_config(&info)?;
            s
        }
        Err(_) => manager.create_service(&info, access)?,
    };
    s.set_description(
        "Mostra ao suporte autorizado as telas de administrador, de bloqueio e de login, e atualiza o BreakDesk.",
    )?;
    let again = |secs| ServiceAction {
        action_type: ServiceActionType::Restart,
        delay: Duration::from_secs(secs),
    };
    s.update_failure_actions(ServiceFailureActions {
        reset_period: ServiceFailureResetPeriod::After(Duration::from_secs(24 * 3600)),
        reboot_msg: None,
        command: None,
        actions: Some(vec![again(2), again(10), again(60)]),
    })?;
    if s.query_status()?.current_state != ServiceState::Running {
        s.start::<&OsStr>(&[])?;
    }
    Ok(())
}

fn open(access: ServiceAccess) -> Result<Option<Service>> {
    let manager = ServiceManager::local_computer(None::<&OsStr>, ServiceManagerAccess::CONNECT)?;
    const DOES_NOT_EXIST: i32 = 1060;
    match manager.open_service(NAME, access) {
        Ok(s) => Ok(Some(s)),
        Err(windows_service::Error::Winapi(e)) if e.raw_os_error() == Some(DOES_NOT_EXIST) => {
            Ok(None)
        }
        Err(e) => Err(e.into()),
    }
}

/// Returns only after the process is gone, so its files can be replaced.
pub fn stop() -> Result<()> {
    let Some(s) = open(ServiceAccess::STOP | ServiceAccess::QUERY_STATUS)? else {
        return Ok(());
    };
    let limit = Instant::now() + Duration::from_secs(20);
    while s.query_status()?.current_state != ServiceState::Stopped {
        // Refused while it is still starting: ask again.
        let _ = s.stop();
        if Instant::now() > limit {
            bail!("o serviço não parou");
        }
        std::thread::sleep(Duration::from_millis(200));
    }
    std::thread::sleep(Duration::from_millis(500));
    Ok(())
}

pub fn uninstall() -> Result<()> {
    let stopped = stop();
    if let Some(s) = open(ServiceAccess::DELETE)? {
        s.delete()?;
    }
    // The sites open again. What is left to do does not depend on it.
    if let Err(e) = block::clear() {
        eprintln!("{e:#}");
    }
    // Device key and passwords' hashes included.
    let dir = store::dir();
    if dir.exists() {
        std::fs::remove_dir_all(dir)?;
    }
    stopped
}

define_windows_service!(ffi_main, service_main);

pub fn dispatch() -> Result<()> {
    Ok(service_dispatcher::start(NAME, ffi_main)?)
}

fn service_main(_: Vec<OsString>) {
    if let Err(e) = serve() {
        tracing::error!("{e:#}");
        // Not reported as a clean stop: Windows starts it again.
        std::process::exit(1);
    }
}

fn serve() -> Result<()> {
    let (tx, stop) = mpsc::channel();
    let status = service_control_handler::register(NAME, move |c| match c {
        ServiceControl::Stop | ServiceControl::Shutdown => {
            let _ = tx.send(());
            ServiceControlHandlerResult::NoError
        }
        ServiceControl::Interrogate => ServiceControlHandlerResult::NoError,
        _ => ServiceControlHandlerResult::NotImplemented,
    })?;
    let set = |state| {
        status.set_service_status(ServiceStatus {
            service_type: ServiceType::OWN_PROCESS,
            current_state: state,
            controls_accepted: match state {
                ServiceState::Running => {
                    ServiceControlAccept::STOP | ServiceControlAccept::SHUTDOWN
                }
                _ => ServiceControlAccept::empty(),
            },
            exit_code: ServiceExitCode::Win32(0),
            checkpoint: 0,
            wait_hint: Duration::ZERO,
            process_id: None,
        })
    };
    win_l::recover();
    block::restore();
    control::listen()?;
    let mut supervisor = Supervisor::new()?;
    let mut power = usage::Power::default();
    set(ServiceState::Running)?;
    tracing::info!("serviço {} iniciado", env!("CARGO_PKG_VERSION"));
    while let Err(mpsc::RecvTimeoutError::Timeout) = stop.recv_timeout(TICK) {
        supervisor.tick();
        power.tick();
    }
    tracing::info!("serviço parado");
    win_l::restore_all();
    drop(supervisor);
    set(ServiceState::Stopped)?;
    Ok(())
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum Role {
    Helper,
    Login,
}

struct Running {
    role: Role,
    child: Child,
    started: Instant,
    /// Another role is due here; the login host leaves by itself, saying goodbye to the viewer.
    leaving: Option<Instant>,
}

struct Supervisor {
    running: HashMap<u32, Running>,
    /// Sessions already seen with someone logged on.
    known: HashSet<u32>,
    /// App to open for the user of a session, from a moment on.
    open_app: HashMap<u32, OpenApp>,
    // Last: closing it ends the processes above.
    job: Job,
}

struct OpenApp {
    after: Instant,
    until: Instant,
    /// The user was looking at it when the update started.
    updated: bool,
}

impl Supervisor {
    fn new() -> Result<Self> {
        let mut s = Self {
            running: HashMap::new(),
            known: HashSet::new(),
            open_app: HashMap::new(),
            job: Job::new()?,
        };
        if let Some(session) = store::take_reopen() {
            s.schedule(session, Duration::ZERO, true);
        }
        Ok(s)
    }

    fn schedule(&mut self, session: u32, delay: Duration, updated: bool) {
        let after = Instant::now() + delay;
        self.open_app.entry(session).or_insert(OpenApp {
            after,
            until: after + Duration::from_secs(60),
            updated,
        });
    }

    fn tick(&mut self) {
        let sessions = session::list();
        let console = session::console();
        let anyone = sessions.iter().any(|s| s.user);
        self.known
            .retain(|id| sessions.iter().any(|s| s.id == *id && s.user));
        for s in &sessions {
            let role = if s.user {
                s.active.then_some(Role::Helper)
            } else if !anyone && console == Some(s.id) && !control::restarting() && login::wanted()
            {
                Some(Role::Login)
            } else {
                None
            };
            self.apply(s.id, role);
            if s.user && self.known.insert(s.id) && store::comeback().is_some() {
                // A technician is waiting to come back: open the app even if the user does not
                // have it opening with Windows. The delay lets the desktop appear first.
                self.schedule(s.id, Duration::from_secs(4), false);
            }
        }
        self.running
            .retain(|id, r| sessions.iter().any(|s| s.id == *id) || r.child.running());
        self.open_apps();
        win_l::restore();
    }

    fn apply(&mut self, id: u32, role: Option<Role>) {
        if let Some(r) = self.running.get_mut(&id) {
            let alive = r.child.running();
            if alive && role == Some(r.role) {
                r.leaving = None;
                return;
            }
            if alive {
                let since = *r.leaving.get_or_insert_with(Instant::now);
                if r.role == Role::Login && since.elapsed() < Duration::from_secs(8) {
                    return;
                }
                r.child.kill();
            } else if role == Some(r.role) && r.started.elapsed() < Duration::from_secs(5) {
                return; // it keeps failing: not in a tight loop
            }
            self.running.remove(&id);
        }
        let Some(role) = role else { return };
        let name = match role {
            Role::Helper => "helper",
            Role::Login => "login",
        };
        match session::start_role(&self.job, id, name) {
            Ok(child) => {
                tracing::info!("sessão {id}: {name}");
                self.running.insert(
                    id,
                    Running {
                        role,
                        child,
                        started: Instant::now(),
                        leaving: None,
                    },
                );
            }
            Err(e) => tracing::warn!("sessão {id}: {name}: {e:#}"),
        }
    }

    fn open_apps(&mut self) {
        let now = Instant::now();
        self.open_app.retain(|id, o| {
            if now < o.after {
                return true;
            }
            match open_programs(*id, o.updated) {
                Ok(()) => false,
                Err(e) => {
                    tracing::info!("abrir o aplicativo na sessão {id}: {e:#}");
                    now < o.until
                }
            }
        });
    }
}

fn open_programs(session: u32, updated: bool) -> Result<()> {
    let app = store::programs()?.join("BreakDesk.exe");
    let args = if updated { "" } else { "--minimized" };
    session::start_as_user(session, &app, args)?;
    tracing::info!("aplicativo aberto na sessão {session}");
    if updated {
        if let Some(server) = store::server_script() {
            // The update closed the server too. It belongs to the user, as in the Startup folder.
            let root = std::env::var_os("SystemRoot").unwrap_or_else(|| r"C:\Windows".into());
            let cmd = std::path::Path::new(&root).join(r"System32\cmd.exe");
            let line = format!(
                "/c start \"Servidor BreakDesk\" /min \"{}\"",
                server.display()
            );
            if let Err(e) = session::start_as_user(session, &cmd, &line) {
                tracing::warn!("servidor: {e:#}");
            }
        }
    }
    Ok(())
}
