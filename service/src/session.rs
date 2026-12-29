//! Windows sessions and starting programs inside them.

use std::ffi::c_void;
use std::path::Path;

use anyhow::{Context, Result};
use windows::core::{HSTRING, PWSTR};
use windows::Win32::Foundation::*;
use windows::Win32::Security::*;
use windows::Win32::System::Environment::*;
use windows::Win32::System::JobObjects::*;
use windows::Win32::System::RemoteDesktop::*;
use windows::Win32::System::Threading::*;

pub struct Session {
    pub id: u32,
    /// Someone is logged on (even if the screen is locked).
    pub user: bool,
    /// On screen now, here or over Remote Desktop.
    pub active: bool,
}

pub fn has_user(id: u32) -> bool {
    let mut buf = PWSTR::null();
    let mut len = 0;
    unsafe {
        if WTSQuerySessionInformationW(None, id, WTSUserName, &mut buf, &mut len).is_err() {
            return false;
        }
        let some = !buf.is_null() && *buf.0 != 0;
        WTSFreeMemory(buf.0 as *mut c_void);
        some
    }
}

pub fn list() -> Vec<Session> {
    let mut info = std::ptr::null_mut();
    let mut n = 0;
    unsafe {
        if let Err(e) = WTSEnumerateSessionsW(None, 0, 1, &mut info, &mut n) {
            tracing::warn!("sessões: {e}");
            return vec![];
        }
        let v = std::slice::from_raw_parts(info, n as usize)
            .iter()
            .filter(|s| s.SessionId != 0)
            .map(|s| Session {
                id: s.SessionId,
                user: has_user(s.SessionId),
                active: s.State == WTSActive,
            })
            .collect();
        WTSFreeMemory(info as *mut c_void);
        v
    }
}

/// Session on the computer's own screen.
pub fn console() -> Option<u32> {
    let id = unsafe { WTSGetActiveConsoleSessionId() };
    (id != u32::MAX && id != 0).then_some(id)
}

pub fn current() -> Result<u32> {
    let mut id = 0;
    unsafe { ProcessIdToSessionId(std::process::id(), &mut id) }?;
    Ok(id)
}

pub struct Handle(pub HANDLE);
unsafe impl Send for Handle {}
impl Drop for Handle {
    fn drop(&mut self) {
        let _ = unsafe { CloseHandle(self.0) };
    }
}

pub fn own_token(access: TOKEN_ACCESS_MASK) -> Result<Handle> {
    let mut t = HANDLE::default();
    unsafe { OpenProcessToken(GetCurrentProcess(), access, &mut t) }?;
    Ok(Handle(t))
}

/// Processes of the service in other sessions: they end together with it.
pub struct Job(Handle);

impl Job {
    pub fn new() -> Result<Self> {
        unsafe {
            let job = Handle(CreateJobObjectW(None, None)?);
            let mut info = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
            info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            SetInformationJobObject(
                job.0,
                JobObjectExtendedLimitInformation,
                &info as *const _ as *const c_void,
                std::mem::size_of_val(&info) as u32,
            )?;
            Ok(Self(job))
        }
    }
}

pub struct Child(Handle);

impl Child {
    pub fn running(&self) -> bool {
        unsafe { WaitForSingleObject(self.0 .0, 0) == WAIT_TIMEOUT }
    }
    pub fn kill(&self) {
        let _ = unsafe { TerminateProcess(self.0 .0, 1) };
    }
}

/// `program` is quoted here; `args` go as they are.
fn start(token: HANDLE, env: Option<*const c_void>, program: &Path, args: &str) -> Result<Handle> {
    let line = format!("\"{}\" {args}", program.display());
    let mut line: Vec<u16> = line.encode_utf16().chain([0]).collect();
    let mut desktop: Vec<u16> = r"winsta0\default".encode_utf16().chain([0]).collect();
    let si = STARTUPINFOW {
        cb: std::mem::size_of::<STARTUPINFOW>() as u32,
        lpDesktop: PWSTR(desktop.as_mut_ptr()),
        ..Default::default()
    };
    let mut pi = PROCESS_INFORMATION::default();
    let folder = program.parent().map(|p| HSTRING::from(p.as_os_str()));
    unsafe {
        CreateProcessAsUserW(
            Some(token),
            None,
            Some(PWSTR(line.as_mut_ptr())),
            None,
            None,
            false,
            CREATE_UNICODE_ENVIRONMENT,
            env,
            folder.as_ref().unwrap_or(&HSTRING::new()),
            &si,
            &mut pi,
        )
        .with_context(|| format!("abrir {}", program.display()))?;
        let _ = CloseHandle(pi.hThread);
    }
    Ok(Handle(pi.hProcess))
}

/// Another copy of this program, as SYSTEM, inside `session`.
pub fn start_role(job: &Job, session: u32, role: &str) -> Result<Child> {
    let token = own_token(TOKEN_ALL_ACCESS)?;
    let mut copy = HANDLE::default();
    unsafe {
        DuplicateTokenEx(
            token.0,
            TOKEN_ALL_ACCESS,
            None,
            SecurityIdentification,
            TokenPrimary,
            &mut copy,
        )?;
        let copy = Handle(copy);
        SetTokenInformation(
            copy.0,
            TokenSessionId,
            &session as *const u32 as *const c_void,
            4,
        )
        .context("TokenSessionId")?;
        let p = start(copy.0, None, &std::env::current_exe()?, role)?;
        if let Err(e) = AssignProcessToJobObject(job.0 .0, p.0) {
            tracing::warn!("job: {e}");
        }
        Ok(Child(p))
    }
}

/// A program for the user of `session`, with that user's rights and nothing more.
pub fn start_as_user(session: u32, program: &Path, args: &str) -> Result<()> {
    unsafe {
        let mut token = HANDLE::default();
        WTSQueryUserToken(session, &mut token).context("WTSQueryUserToken")?;
        let token = Handle(token);
        let mut env = std::ptr::null_mut();
        CreateEnvironmentBlock(&mut env, Some(token.0), false).context("ambiente")?;
        let r = start(token.0, Some(env), program, args);
        let _ = DestroyEnvironmentBlock(env);
        r.map(drop)
    }
}
