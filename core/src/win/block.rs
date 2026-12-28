//! Blocks the physical mouse and keyboard with low-level hooks. Injected events (the remote
//! input, sent with `SendInput`) carry a flag and pass through. Needs no administrator rights,
//! but Windows does not call the hooks while a window of a program running as administrator
//! has the focus.

use std::cell::RefCell;
use std::sync::mpsc;

use anyhow::{anyhow, Context, Result};
use windows::Win32::Foundation::{LPARAM, LRESULT, WPARAM};
use windows::Win32::System::LibraryLoader::GetModuleHandleW;
use windows::Win32::System::Threading::GetCurrentThreadId;
use windows::Win32::UI::WindowsAndMessaging::*;

use crate::local_control::{BlockFilter, BlockGuard, OnLocalRelease, Verdict};

thread_local! {
    // Low-level hooks run on the thread that installed them.
    static FILTER: RefCell<BlockFilter> = RefCell::new(BlockFilter::default());
}

/// Posted to the hook thread when the local user asks to unblock.
const MSG_LOCAL_RELEASE: u32 = WM_APP + 1;

struct Guard {
    thread_id: u32,
    thread: Option<std::thread::JoinHandle<()>>,
}

impl Drop for Guard {
    fn drop(&mut self) {
        if let Some(t) = self.thread.take() {
            // Already finished after a local release: its id may belong to another thread now.
            if !t.is_finished() {
                unsafe {
                    let _ = PostThreadMessageW(self.thread_id, WM_QUIT, WPARAM(0), LPARAM(0));
                }
            }
            let _ = t.join();
        }
    }
}

pub fn start(on_local_release: OnLocalRelease) -> Result<BlockGuard> {
    let (tx, rx) = mpsc::channel::<Result<u32>>();
    let thread = std::thread::Builder::new()
        .name("breakdesk-block".into())
        .spawn(move || run(tx, on_local_release))
        .context("thread de bloqueio")?;
    let thread_id = rx.recv().map_err(|_| anyhow!("thread de bloqueio"))??;
    Ok(Box::new(Guard {
        thread_id,
        thread: Some(thread),
    }))
}

fn install() -> Result<(HHOOK, HHOOK)> {
    unsafe {
        let module = GetModuleHandleW(None)?;
        let k = SetWindowsHookExW(WH_KEYBOARD_LL, Some(on_key), Some(module.into()), 0)?;
        match SetWindowsHookExW(WH_MOUSE_LL, Some(on_mouse), Some(module.into()), 0) {
            Ok(m) => Ok((k, m)),
            Err(e) => {
                let _ = UnhookWindowsHookEx(k);
                Err(e.into())
            }
        }
    }
}

fn run(tx: mpsc::Sender<Result<u32>>, on_local_release: OnLocalRelease) {
    let mut msg = MSG::default();
    let mut local = false;
    unsafe {
        // Creates the message queue before anyone can post to it.
        let _ = PeekMessageW(&mut msg, None, WM_USER, WM_USER, PM_NOREMOVE);
        let (k, m) = match install() {
            Ok(h) => h,
            Err(e) => {
                let _ = tx.send(Err(e));
                return;
            }
        };
        let _ = tx.send(Ok(GetCurrentThreadId()));
        // GetMessage returns 0 on WM_QUIT and -1 on error: both end the block.
        while GetMessageW(&mut msg, None, 0, 0).0 > 0 {
            if msg.message == MSG_LOCAL_RELEASE {
                local = true;
                break;
            }
        }
        let _ = UnhookWindowsHookEx(k);
        let _ = UnhookWindowsHookEx(m);
    }
    if local {
        on_local_release();
    }
}

unsafe extern "system" fn on_key(code: i32, wp: WPARAM, lp: LPARAM) -> LRESULT {
    if code == HC_ACTION as i32 {
        let e = unsafe { &*(lp.0 as *const KBDLLHOOKSTRUCT) };
        let down = matches!(wp.0 as u32, WM_KEYDOWN | WM_SYSKEYDOWN);
        let injected = e.flags.contains(LLKHF_INJECTED);
        match FILTER.with_borrow_mut(|f| f.key(e.vkCode, down, injected)) {
            Verdict::Pass => {}
            Verdict::Swallow => return LRESULT(1),
            Verdict::Release => {
                unsafe {
                    let _ = PostThreadMessageW(
                        GetCurrentThreadId(),
                        MSG_LOCAL_RELEASE,
                        WPARAM(0),
                        LPARAM(0),
                    );
                }
                return LRESULT(1);
            }
        }
    }
    unsafe { CallNextHookEx(None, code, wp, lp) }
}

unsafe extern "system" fn on_mouse(code: i32, wp: WPARAM, lp: LPARAM) -> LRESULT {
    if code == HC_ACTION as i32 {
        let e = unsafe { &*(lp.0 as *const MSLLHOOKSTRUCT) };
        let button = match wp.0 as u32 {
            WM_LBUTTONDOWN => Some((0, true)),
            WM_LBUTTONUP => Some((0, false)),
            WM_MBUTTONDOWN => Some((1, true)),
            WM_MBUTTONUP => Some((1, false)),
            WM_RBUTTONDOWN => Some((2, true)),
            WM_RBUTTONUP => Some((2, false)),
            // Side buttons: which one comes in the high word.
            WM_XBUTTONDOWN => Some((3 + (e.mouseData >> 16), true)),
            WM_XBUTTONUP => Some((3 + (e.mouseData >> 16), false)),
            _ => None,
        };
        let injected = e.flags & LLMHF_INJECTED != 0;
        if FILTER.with_borrow_mut(|f| f.mouse(button, injected)) != Verdict::Pass {
            return LRESULT(1);
        }
    }
    unsafe { CallNextHookEx(None, code, wp, lp) }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    #[test]
    fn starts_stops_and_restarts() {
        for _ in 0..3 {
            let (tx, rx) = mpsc::channel();
            let g = start(Box::new(move || {
                let _ = tx.send(());
            }))
            .unwrap();
            drop(g);
            // The callback is only for the local shortcut.
            assert!(rx.recv_timeout(Duration::from_secs(5)).is_err());
        }
    }

    #[test]
    fn local_release_calls_back_and_guard_drops_cleanly() {
        let (tx, rx) = mpsc::channel();
        let g = start(Box::new(move || {
            let _ = tx.send(());
        }))
        .unwrap();
        let id = g.downcast_ref::<Guard>().unwrap().thread_id;
        unsafe { PostThreadMessageW(id, MSG_LOCAL_RELEASE, WPARAM(0), LPARAM(0)).unwrap() };
        rx.recv_timeout(Duration::from_secs(5)).unwrap();
        drop(g);
    }
}
