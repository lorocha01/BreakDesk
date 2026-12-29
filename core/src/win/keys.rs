//! Takes the keyboard for the remote screen while our window is in front (see `key_capture`).
//!
//! Win+L is the exception: Windows locks this computer before any hook can stop it. Only a policy
//! turns that off, and only the service may write it: it is held while the technician is working
//! on the remote screen and let go when they step away, so that this computer still locks.

use std::cell::RefCell;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{mpsc, Arc};
use std::time::{Duration, Instant};

use anyhow::{anyhow, Context, Result};
use windows::Win32::Foundation::{HWND, LPARAM, LRESULT, POINT, WPARAM};
use windows::Win32::System::LibraryLoader::GetModuleHandleW;
use windows::Win32::System::Threading::GetCurrentThreadId;
use windows::Win32::UI::WindowsAndMessaging::*;

use super::service;
use crate::key_capture::{KeyCapture, Taken};

/// Windows locks by itself after at least one minute without anyone at the computer.
const STEPPED_AWAY: Duration = Duration::from_secs(45);
const POLL: Duration = Duration::from_millis(250);

struct Hook {
    window: Option<HWND>,
    keys: KeyCapture,
    out: mpsc::Sender<(&'static str, bool)>,
    pressed: Arc<AtomicU64>,
}

thread_local! {
    // Low-level hooks run on the thread that installed them.
    static HOOK: RefCell<Option<Hook>> = const { RefCell::new(None) };
}

/// The keyboard goes back to this computer when this is dropped.
pub struct Capture {
    thread_id: u32,
    thread: Option<std::thread::JoinHandle<()>>,
    done: Arc<AtomicBool>,
}

impl Drop for Capture {
    fn drop(&mut self) {
        self.done.store(true, Ordering::Relaxed);
        if let Some(t) = self.thread.take() {
            if !t.is_finished() {
                unsafe {
                    let _ = PostThreadMessageW(self.thread_id, WM_QUIT, WPARAM(0), LPARAM(0));
                }
            }
            let _ = t.join();
        }
    }
}

/// `window`: only while this one is in front (`None`: always). `on_key` gets DOM codes, in order,
/// on a thread of its own: Windows drops a hook that takes long to answer.
pub fn start(
    window: Option<isize>,
    on_key: impl Fn(&'static str, bool) + Send + 'static,
) -> Result<Capture> {
    let (out, keys) = mpsc::channel();
    std::thread::Builder::new()
        .name("breakdesk-keys-out".into())
        .spawn(move || keys.iter().for_each(|(code, down)| on_key(code, down)))
        .context("thread do teclado")?;
    let pressed = Arc::new(AtomicU64::new(0));
    let done = Arc::new(AtomicBool::new(false));
    let (tx, rx) = mpsc::channel::<Result<u32>>();
    let counter = pressed.clone();
    let thread = std::thread::Builder::new()
        .name("breakdesk-keys".into())
        .spawn(move || {
            HOOK.set(Some(Hook {
                window: window.map(|w| HWND(w as *mut _)),
                keys: KeyCapture::default(),
                out,
                pressed: counter,
            }));
            run(tx)
        })
        .context("thread do teclado")?;
    let thread_id = rx.recv().map_err(|_| anyhow!("thread do teclado"))??;
    let stop = done.clone();
    std::thread::Builder::new()
        .name("breakdesk-win-l".into())
        .spawn(move || hold_win_l(&stop, &pressed))
        .context("thread do teclado")?;
    Ok(Capture {
        thread_id,
        thread: Some(thread),
        done,
    })
}

fn run(tx: mpsc::Sender<Result<u32>>) {
    let mut msg = MSG::default();
    unsafe {
        // Creates the message queue before anyone can post to it.
        let _ = PeekMessageW(&mut msg, None, WM_USER, WM_USER, PM_NOREMOVE);
        let hook = GetModuleHandleW(None)
            .and_then(|m| SetWindowsHookExW(WH_KEYBOARD_LL, Some(on_event), Some(m.into()), 0));
        let hook = match hook {
            Ok(h) => h,
            Err(e) => {
                let _ = tx.send(Err(e.into()));
                return;
            }
        };
        let _ = tx.send(Ok(GetCurrentThreadId()));
        while GetMessageW(&mut msg, None, 0, 0).0 > 0 {}
        let _ = UnhookWindowsHookEx(hook);
    }
}

unsafe extern "system" fn on_event(code: i32, wp: WPARAM, lp: LPARAM) -> LRESULT {
    if code == HC_ACTION as i32 {
        let e = unsafe { &*(lp.0 as *const KBDLLHOOKSTRUCT) };
        let down = matches!(wp.0 as u32, WM_KEYDOWN | WM_SYSKEYDOWN);
        let extended = e.flags.contains(LLKHF_EXTENDED);
        let taken = HOOK.with_borrow_mut(|h| {
            let Some(h) = h else { return false };
            let active = h
                .window
                .is_none_or(|w| w == unsafe { GetForegroundWindow() });
            h.pressed.fetch_add(1, Ordering::Relaxed);
            match h.keys.event(e.vkCode, e.scanCode, extended, down, active) {
                Taken::Pass => false,
                Taken::Drop => true,
                Taken::Send(code, down) => h.out.send((code, down)).is_ok(),
            }
        });
        if taken {
            return LRESULT(1);
        }
    }
    unsafe { CallNextHookEx(None, code, wp, lp) }
}

fn hold_win_l(done: &AtomicBool, pressed: &AtomicU64) {
    let mut held = None;
    let mut last = (POINT::default(), 0);
    let mut active_at = Instant::now();
    let mut retry_at = Instant::now();
    while !done.load(Ordering::Relaxed) {
        let mut at = POINT::default();
        let _ = unsafe { GetCursorPos(&mut at) };
        let now = (at, pressed.load(Ordering::Relaxed));
        if now != last {
            last = now;
            active_at = Instant::now();
        }
        if active_at.elapsed() > STEPPED_AWAY {
            held = None;
        } else if held.is_none() && Instant::now() >= retry_at {
            match service::hold_win_l() {
                Ok(h) => held = Some(h),
                Err(e) => {
                    tracing::debug!("Win+L: {e:#}");
                    retry_at = Instant::now() + Duration::from_secs(30);
                }
            }
        }
        std::thread::sleep(POLL);
    }
}
