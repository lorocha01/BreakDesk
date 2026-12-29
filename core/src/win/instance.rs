//! Opening the app while a copy of it is already running **as administrator**. Windows denies the
//! normal copy access to the other one's lock and messages, so without this it would try to start
//! a second time over the same data and die without a word.

use windows::core::{w, HSTRING};
use windows::Win32::Foundation::*;
use windows::Win32::System::DataExchange::COPYDATASTRUCT;
use windows::Win32::System::Threading::{OpenMutexW, MUTEX_ALL_ACCESS};
use windows::Win32::UI::WindowsAndMessaging::*;

/// What `tauri-plugin-single-instance` expects: folder and arguments separated by NUL.
const PLUGIN_MESSAGE: usize = 1543;

#[derive(Debug, PartialEq, Eq)]
pub enum Running {
    /// No copy out of our reach: start normally (the plugin handles a copy like this one).
    No,
    /// The administrator copy was told to show its window.
    Shown,
    /// It exists but does not take messages from us (versions before 0.6.1).
    Unreachable,
}

/// The plugin's message window in the running copy.
fn window(id: &str) -> Option<HWND> {
    let class = HSTRING::from(format!("{id}-sic"));
    let name = HSTRING::from(format!("{id}-siw"));
    unsafe { FindWindowW(&class, &name) }.ok()
}

/// Call before starting. `id` is the app identifier.
pub fn show_elevated(id: &str) -> Running {
    let mutex = HSTRING::from(format!("{id}-sim"));
    match unsafe { OpenMutexW(MUTEX_ALL_ACCESS, false, &mutex) } {
        Ok(h) => {
            let _ = unsafe { CloseHandle(h) };
            return Running::No;
        }
        Err(e) if e.code() != ERROR_ACCESS_DENIED.to_hresult() => return Running::No,
        Err(_) => {}
    }
    let Some(hwnd) = window(id) else {
        return Running::Unreachable;
    };
    let payload = b"\0breakdesk";
    let data = COPYDATASTRUCT {
        dwData: PLUGIN_MESSAGE,
        cbData: payload.len() as u32,
        lpData: payload.as_ptr() as *mut _,
    };
    let sent = unsafe {
        let mut pid = 0;
        GetWindowThreadProcessId(hwnd, Some(&mut pid));
        let _ = AllowSetForegroundWindow(pid);
        SendMessageTimeoutW(
            hwnd,
            WM_COPYDATA,
            WPARAM(0),
            LPARAM(&data as *const _ as isize),
            SMTO_NORMAL,
            5000,
            None,
        )
    };
    if sent.0 == 0 {
        Running::Unreachable
    } else {
        Running::Shown
    }
}

/// Lets a normal copy ask this one, possibly running as administrator, to show its window. That is
/// all the message can do: its contents are ignored.
pub fn accept_requests(id: &str) {
    if let Some(hwnd) = window(id) {
        if let Err(e) =
            unsafe { ChangeWindowMessageFilterEx(hwnd, WM_COPYDATA, MSGFLT_ALLOW, None) }
        {
            tracing::warn!("message filter: {e}");
        }
    }
}

pub fn alert(text: &str) {
    let text = HSTRING::from(text);
    unsafe {
        MessageBoxW(
            None,
            &text,
            w!("BreakDesk"),
            MB_OK | MB_ICONWARNING | MB_SETFOREGROUND,
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicBool, Ordering};
    use windows::core::PCWSTR;
    use windows::Win32::Security::*;
    use windows::Win32::System::Threading::CreateMutexW;

    static ASKED: AtomicBool = AtomicBool::new(false);

    unsafe extern "system" fn proc(h: HWND, m: u32, w: WPARAM, l: LPARAM) -> LRESULT {
        if m == WM_COPYDATA {
            ASKED.store(
                (*(l.0 as *const COPYDATASTRUCT)).dwData == PLUGIN_MESSAGE,
                Ordering::SeqCst,
            );
            return LRESULT(1);
        }
        DefWindowProcW(h, m, w, l)
    }

    /// A lock that nobody may open, like the administrator copy's seen from a normal one.
    fn denied_mutex(id: &str) -> HANDLE {
        unsafe {
            let mut acl = ACL::default();
            InitializeAcl(&mut acl, std::mem::size_of::<ACL>() as u32, ACL_REVISION).unwrap();
            let mut sd = SECURITY_DESCRIPTOR::default();
            let psd = PSECURITY_DESCRIPTOR(&mut sd as *mut _ as *mut _);
            InitializeSecurityDescriptor(psd, 1).unwrap();
            SetSecurityDescriptorDacl(psd, true, Some(&acl), false).unwrap();
            let sa = SECURITY_ATTRIBUTES {
                nLength: std::mem::size_of::<SECURITY_ATTRIBUTES>() as u32,
                lpSecurityDescriptor: psd.0,
                bInheritHandle: false.into(),
            };
            CreateMutexW(Some(&sa), true, &HSTRING::from(format!("{id}-sim"))).unwrap()
        }
    }

    #[test]
    fn starts_when_there_is_no_other_copy_or_it_is_like_this_one() {
        let id = "breakdesk-test-same";
        assert_eq!(show_elevated(id), Running::No);
        let name = HSTRING::from(format!("{id}-sim"));
        let _m = unsafe { CreateMutexW(None, true, &name) }.unwrap();
        assert_eq!(show_elevated(id), Running::No);
    }

    #[test]
    fn asks_the_administrator_copy_to_show_itself() {
        let id = "breakdesk-test-admin";
        let _m = denied_mutex(id);
        assert_eq!(show_elevated(id), Running::Unreachable);
        std::thread::spawn(move || unsafe {
            let class = HSTRING::from(format!("{id}-sic"));
            RegisterClassW(&WNDCLASSW {
                lpfnWndProc: Some(proc),
                lpszClassName: PCWSTR(class.as_ptr()),
                ..Default::default()
            });
            let name = HSTRING::from(format!("{id}-siw"));
            let (ex, style) = (WINDOW_EX_STYLE(0), WS_OVERLAPPED);
            CreateWindowExW(ex, &class, &name, style, 0, 0, 0, 0, None, None, None, None).unwrap();
            let mut msg = MSG::default();
            while GetMessageW(&mut msg, None, 0, 0).as_bool() {
                DispatchMessageW(&msg);
            }
        });
        while window(id).is_none() {
            std::thread::sleep(std::time::Duration::from_millis(10));
        }
        accept_requests(id);
        assert_eq!(show_elevated(id), Running::Shown);
        assert!(ASKED.load(Ordering::SeqCst));
    }
}
