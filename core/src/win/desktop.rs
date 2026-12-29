//! Windows shows the UAC prompt, the lock screen and the login screen on a separate, protected
//! desktop. Only a SYSTEM process may draw from it or type into it, and only on threads attached
//! to whichever desktop is receiving input at that moment.

use std::cell::RefCell;
use std::sync::atomic::{AtomicBool, Ordering};

use anyhow::{Context, Result};
use windows::Win32::Foundation::HANDLE;
use windows::Win32::System::StationsAndDesktops::*;

const GENERIC_ALL: u32 = 0x1000_0000;
const USER_DESKTOP: &str = "Default";

static FOLLOW: AtomicBool = AtomicBool::new(false);

struct Desk(HDESK);
impl Drop for Desk {
    fn drop(&mut self) {
        let _ = unsafe { CloseDesktop(self.0) };
    }
}

thread_local! {
    static CURRENT: RefCell<Option<(String, Desk)>> = const { RefCell::new(None) };
}

fn open_input(access: u32) -> Result<Desk> {
    let h = unsafe {
        OpenInputDesktop(
            DESKTOP_CONTROL_FLAGS(0),
            false,
            DESKTOP_ACCESS_FLAGS(access),
        )
    }?;
    Ok(Desk(h))
}

fn name(d: &Desk) -> Result<String> {
    let mut buf = [0u16; 128];
    unsafe {
        GetUserObjectInformationW(
            HANDLE(d.0 .0),
            UOI_NAME,
            Some(buf.as_mut_ptr() as *mut _),
            std::mem::size_of_val(&buf) as u32,
            None,
        )
    }?;
    let len = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
    Ok(String::from_utf16_lossy(&buf[..len]))
}

/// Desktop receiving input now. `None` when this process may not even look at it, which is what
/// a normal program sees while the UAC prompt or the lock screen is up.
pub fn input_desktop() -> Option<String> {
    name(&open_input(DESKTOP_READOBJECTS.0).ok()?).ok()
}

/// The protected desktop (or a screen saver) is on, and this process cannot follow it.
pub fn out_of_reach() -> bool {
    !follows() && input_desktop().as_deref() != Some(USER_DESKTOP)
}

/// For the SYSTEM processes: capture and input threads move to the desktop that is in use.
pub fn follow_input_desktop() {
    FOLLOW.store(true, Ordering::Relaxed);
}

pub fn follows() -> bool {
    FOLLOW.load(Ordering::Relaxed)
}

/// Attaches this thread to the desktop in use (no effect unless [`follow_input_desktop`]).
/// The thread must own no windows nor hooks.
pub fn attach() -> Result<()> {
    if !follows() {
        return Ok(());
    }
    let desk = open_input(GENERIC_ALL).context("OpenInputDesktop")?;
    let now = name(&desk)?;
    CURRENT.with_borrow_mut(|cur| {
        if cur.as_ref().is_some_and(|(n, _)| *n == now) {
            return Ok(());
        }
        unsafe { SetThreadDesktop(desk.0) }.context("SetThreadDesktop")?;
        tracing::info!("desktop: {now}");
        *cur = Some((now, desk));
        Ok(())
    })
}
