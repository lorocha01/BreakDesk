//! While a technician works on a remote screen, Win+L must reach that computer and not lock the
//! technician's own. Windows only gives it up through a policy of the user, which the user may not
//! write. It is set while the app keeps its connection open, and every way out puts it back: the
//! app closing or dying, the service stopping, and even a power cut (on the next start).

use std::sync::Mutex;

use anyhow::{Context, Result};
use serde::{Deserialize, Serialize};
use windows::core::{w, HSTRING, PCWSTR, PWSTR};
use windows::Win32::Foundation::*;
use windows::Win32::Security::Authorization::ConvertSidToStringSidW;
use windows::Win32::Security::*;
use windows::Win32::System::Registry::*;
use windows::Win32::System::RemoteDesktop::WTSQueryUserToken;

use crate::session::Handle;
use crate::store;

const POLICY: PCWSTR = w!("DisableLockWorkstation");

#[derive(Clone, Serialize, Deserialize)]
struct Changed {
    /// User the policy was changed for.
    sid: String,
    /// What was there before.
    before: Option<u32>,
    #[serde(skip)]
    holders: usize,
}

static CHANGED: Mutex<Vec<Changed>> = Mutex::new(Vec::new());

fn key(sid: &str) -> HSTRING {
    HSTRING::from(format!(
        r"{sid}\Software\Microsoft\Windows\CurrentVersion\Policies\System"
    ))
}

fn read(sid: &str) -> Option<u32> {
    let (mut v, mut size) = (0u32, 4);
    unsafe {
        RegGetValueW(
            HKEY_USERS,
            &key(sid),
            POLICY,
            RRF_RT_REG_DWORD,
            None,
            Some(&mut v as *mut u32 as *mut _),
            Some(&mut size),
        )
    }
    .is_ok()
    .then_some(v)
}

fn write(sid: &str, value: Option<u32>) -> Result<()> {
    let r = match value {
        Some(v) => unsafe {
            RegSetKeyValueW(
                HKEY_USERS,
                &key(sid),
                POLICY,
                REG_DWORD.0,
                Some(&v as *const u32 as *const _),
                4,
            )
        },
        None => unsafe { RegDeleteKeyValueW(HKEY_USERS, &key(sid), POLICY) },
    };
    r.ok().context("política do Win+L")
}

/// Registry of that user loaded: they are logged on.
fn loaded(sid: &str) -> bool {
    let mut k = HKEY::default();
    unsafe {
        let r = RegOpenKeyExW(HKEY_USERS, &HSTRING::from(sid), None, KEY_READ, &mut k);
        if r.is_ok() {
            let _ = RegCloseKey(k);
        }
        r.is_ok()
    }
}

fn user_of(session: u32) -> Result<String> {
    unsafe {
        let mut token = HANDLE::default();
        WTSQueryUserToken(session, &mut token).context("WTSQueryUserToken")?;
        let token = Handle(token);
        // TOKEN_USER and its SID, aligned.
        let mut buf = [0u64; 32];
        let mut len = 0;
        GetTokenInformation(
            token.0,
            TokenUser,
            Some(buf.as_mut_ptr() as *mut _),
            std::mem::size_of_val(&buf) as u32,
            &mut len,
        )?;
        let user = &*(buf.as_ptr() as *const TOKEN_USER);
        let mut text = PWSTR::null();
        ConvertSidToStringSidW(user.User.Sid, &mut text)?;
        let sid = text.to_string();
        let _ = LocalFree(Some(HLOCAL(text.0 as *mut _)));
        Ok(sid?)
    }
}

/// Lets go when dropped.
pub struct Hold(String);

pub fn hold(session: u32) -> Result<Hold> {
    let sid = user_of(session)?;
    let mut all = CHANGED.lock().unwrap();
    if let Some(c) = all.iter_mut().find(|c| c.sid == sid) {
        c.holders += 1;
        return Ok(Hold(sid));
    }
    let before = read(&sid);
    if before != Some(1) {
        all.push(Changed {
            sid: sid.clone(),
            before,
            holders: 1,
        });
        // On disk before the change: nothing is left behind if the power goes out.
        let r = store::save_win_l(&all).and_then(|_| write(&sid, Some(1)));
        if let Err(e) = r {
            all.pop();
            let _ = store::save_win_l(&all);
            return Err(e);
        }
    }
    Ok(Hold(sid))
}

impl Drop for Hold {
    fn drop(&mut self) {
        {
            let mut all = CHANGED.lock().unwrap();
            if let Some(c) = all.iter_mut().find(|c| c.sid == self.0) {
                c.holders = c.holders.saturating_sub(1);
            }
        }
        restore();
    }
}

/// Changes left by a service that did not end well.
pub fn recover() {
    if let Some(left) = store::win_l::<Vec<Changed>>() {
        *CHANGED.lock().unwrap() = left;
        restore();
    }
}

/// Puts back what nobody holds. Whoever is logged off is left for when they log on again.
pub fn restore() {
    let mut all = CHANGED.lock().unwrap();
    let count = all.len();
    all.retain(|c| {
        if c.holders > 0 || !loaded(&c.sid) {
            return true;
        }
        match write(&c.sid, c.before) {
            Ok(()) => false,
            // Gone already: nothing to put back.
            Err(_) if c.before.is_none() && read(&c.sid).is_none() => false,
            Err(e) => {
                tracing::warn!("{e:#}");
                true
            }
        }
    });
    if all.len() != count {
        if let Err(e) = store::save_win_l(&all) {
            tracing::warn!("{e:#}");
        }
    }
}

/// The service is stopping: even what is in use.
pub fn restore_all() {
    for c in CHANGED.lock().unwrap().iter_mut() {
        c.holders = 0;
    }
    restore();
}
