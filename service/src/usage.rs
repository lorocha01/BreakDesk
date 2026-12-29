//! Records the time of use of this computer (see `breakdesk_core::usage`). Two writers, two files
//! per day: the helper of the session on screen knows the program in front, and the service itself
//! knows when the computer is on.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use anyhow::Result;
use breakdesk_core::sites::Browser;
use breakdesk_core::usage::*;
use breakdesk_core::win::desktop;
use windows::core::{w, BOOL, HSTRING, PWSTR};
use windows::Win32::Foundation::*;
use windows::Win32::Storage::FileSystem::*;
use windows::Win32::System::SystemInformation::{GetLocalTime, GetTickCount};
use windows::Win32::System::Threading::*;
use windows::Win32::UI::Input::KeyboardAndMouse::{GetLastInputInfo, LASTINPUTINFO};
use windows::Win32::UI::WindowsAndMessaging::*;

use crate::session::Handle;
use crate::sites::Sites;
use crate::store;

const SAMPLE: Duration = Duration::from_secs(5);
const SAVE: Duration = Duration::from_secs(30);
const KEEP_DAYS: i64 = 90;
const NAME_MAX: usize = 60;

struct Now {
    day: String,
    minute: u16,
}

fn now() -> Now {
    let t = unsafe { GetLocalTime() };
    Now {
        day: format!("{:04}-{:02}-{:02}", t.wYear, t.wMonth, t.wDay),
        minute: t.wHour * 60 + t.wMinute,
    }
}

fn use_file(day: &str) -> String {
    format!(r"uso\{day}.json")
}
fn on_file(day: &str) -> String {
    format!(r"uso\{day}.ligado.json")
}

/// The seven days ending in `until`.
pub fn report(until: Option<&str>) -> UsageReport {
    let today = now().day;
    let days = window(until, &today)
        .iter()
        .map(|day| {
            let mut d: DayUsage = store::read(&use_file(day)).unwrap_or_default();
            d.day = day.clone();
            d.on = store::read(&on_file(day)).unwrap_or_default();
            d.summarize();
            d
        })
        .collect();
    UsageReport {
        tracking: store::tracking(),
        sites: store::sites(),
        today,
        days,
    }
}

/// Service: marks each minute the computer is on.
#[derive(Default)]
pub struct Power {
    /// Day, minute and whether it was being recorded: turning it on counts at once.
    last: Option<(String, u16, bool)>,
}

impl Power {
    pub fn tick(&mut self) {
        let n = now();
        let at = (n.day, n.minute, store::tracking());
        if self.last.as_ref() == Some(&at) {
            return;
        }
        let (day, minute, tracking) = &at;
        if self.last.as_ref().is_none_or(|l| l.0 != *day) {
            forget_old(day);
        }
        if *tracking {
            let mut on: Vec<(u16, u16)> = store::read(&on_file(day)).unwrap_or_default();
            mark_on(&mut on, *minute);
            if let Err(e) = store::write(&on_file(day), &on) {
                tracing::warn!("tempo de uso: {e:#}");
            }
        }
        self.last = Some(at);
    }
}

fn forget_old(today: &str) {
    let Some(today) = day_number(today) else {
        return;
    };
    let Ok(files) = std::fs::read_dir(store::dir().join("uso")) else {
        return;
    };
    for f in files.flatten() {
        let name = f.file_name();
        let day = name.to_str().and_then(|n| n.get(..10)).and_then(day_number);
        if day.is_some_and(|d| today - d >= KEEP_DAYS) {
            let _ = std::fs::remove_file(f.path());
        }
    }
}

/// Helper: looks at the program in front, from its own thread.
pub fn watch() {
    let mut names = Names::default();
    let mut sites: Option<Sites> = None;
    let mut pending = DayUsage::default();
    let mut last = Instant::now();
    let mut saved = Instant::now();
    loop {
        std::thread::sleep(SAMPLE);
        // Waking up from sleep is not use.
        let secs = last.elapsed().min(SAMPLE * 2).as_secs_f32().round() as u32;
        last = Instant::now();
        let n = now();
        if pending.day != n.day || saved.elapsed() >= SAVE {
            save(&pending);
            pending = DayUsage::new(&n.day);
            saved = Instant::now();
        }
        if !store::tracking() {
            continue;
        }
        let front = in_use().then(front_program);
        let app = front.as_ref().map(|f| names.of(f.path.as_deref()));
        let browser = app.as_ref().and_then(|(exe, _)| Browser::of(exe));
        let site = match (&front, browser) {
            (Some(f), Some(b)) if store::sites() => {
                sites.get_or_insert_with(Sites::start).of(f.window, b)
            }
            _ => None,
        };
        let app = app
            .as_ref()
            .map(|(exe, name)| (exe.as_str(), name.as_str()));
        let hour = usize::from(n.minute / 60);
        pending.add(hour, secs, app, site.as_deref());
    }
}

fn save(pending: &DayUsage) {
    if pending.is_empty() {
        return;
    }
    let file = use_file(&pending.day);
    let mut d: DayUsage = store::read(&file).unwrap_or_default();
    d.day = pending.day.clone();
    d.merge(pending);
    if let Err(e) = store::write(&file, &d) {
        tracing::warn!("tempo de uso: {e:#}");
    }
}

/// Someone touched the mouse or keyboard recently, and the screen is not locked.
fn in_use() -> bool {
    if desktop::attach().is_err() || desktop::input_desktop().as_deref() != Some("Default") {
        return false;
    }
    let mut i = LASTINPUTINFO {
        cbSize: std::mem::size_of::<LASTINPUTINFO>() as u32,
        dwTime: 0,
    };
    if !unsafe { GetLastInputInfo(&mut i) }.as_bool() {
        return false;
    }
    let quiet = unsafe { GetTickCount() }.wrapping_sub(i.dwTime);
    u64::from(quiet) < IDLE_AFTER_SECS * 1000
}

fn pid_of(w: HWND) -> u32 {
    let mut pid = 0;
    unsafe { GetWindowThreadProcessId(w, Some(&mut pid)) };
    pid
}

fn program(pid: u32) -> Result<PathBuf> {
    unsafe {
        let p = Handle(OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid)?);
        let mut buf = [0u16; 1024];
        let mut len = buf.len() as u32;
        QueryFullProcessImageNameW(p.0, PROCESS_NAME_WIN32, PWSTR(buf.as_mut_ptr()), &mut len)?;
        Ok(PathBuf::from(String::from_utf16_lossy(
            &buf[..len as usize],
        )))
    }
}

fn file_name(p: &Path) -> String {
    let n = p.file_name().unwrap_or_default().to_string_lossy();
    n.to_lowercase()
}

struct Front {
    window: HWND,
    /// `None`: nothing in front, only the desktop.
    path: Option<PathBuf>,
}

fn front_program() -> Front {
    let window = unsafe { GetForegroundWindow() };
    Front {
        window,
        path: program_of(window),
    }
}

fn program_of(front: HWND) -> Option<PathBuf> {
    if front.is_invalid() {
        return None;
    }
    let pid = pid_of(front);
    let path = program(pid).ok()?;
    if file_name(&path) != "applicationframehost.exe" {
        return Some(path);
    }
    // Store programs live inside a frame that belongs to Windows: the real one is a child of it.
    struct Search {
        frame: u32,
        inside: u32,
    }
    unsafe extern "system" fn each(w: HWND, s: LPARAM) -> BOOL {
        let s = unsafe { &mut *(s.0 as *mut Search) };
        let pid = pid_of(w);
        if pid != 0 && pid != s.frame {
            s.inside = pid;
            return FALSE;
        }
        TRUE
    }
    let mut s = Search {
        frame: pid,
        inside: 0,
    };
    let _ = unsafe { EnumChildWindows(Some(front), Some(each), LPARAM(&mut s as *mut _ as isize)) };
    program(s.inside).ok().or(Some(path))
}

#[derive(Default)]
struct Names(HashMap<PathBuf, String>);

impl Names {
    fn of(&mut self, path: Option<&Path>) -> (String, String) {
        let Some(path) = path else {
            return ("explorer.exe".into(), DESKTOP.into());
        };
        let exe = file_name(path);
        if exe == "explorer.exe" {
            return (exe, DESKTOP.into());
        }
        if self.0.len() > 500 {
            self.0.clear();
        }
        let name = self.0.entry(path.into()).or_insert_with_key(|p| {
            let short: String = description(p)
                .unwrap_or_default()
                .trim()
                .chars()
                .take(NAME_MAX)
                .collect();
            if short.is_empty() {
                let stem = p.file_stem().unwrap_or_default().to_string_lossy();
                return stem.chars().take(NAME_MAX).collect();
            }
            short
        });
        (exe.chars().take(NAME_MAX).collect(), name.clone())
    }
}

const DESKTOP: &str = "Área de trabalho e pastas";

/// Name the program gives itself ("Google Chrome").
fn description(path: &Path) -> Option<String> {
    let file = HSTRING::from(path.as_os_str());
    unsafe {
        let size = GetFileVersionInfoSizeW(&file, None);
        if size == 0 {
            return None;
        }
        let mut data = vec![0u8; size as usize];
        GetFileVersionInfoW(&file, None, size, data.as_mut_ptr().cast()).ok()?;
        let mut p = std::ptr::null_mut();
        let mut len = 0;
        let table = w!(r"\VarFileInfo\Translation");
        if !VerQueryValueW(data.as_ptr().cast(), table, &mut p, &mut len).as_bool() || len < 4 {
            return None;
        }
        let lang = std::slice::from_raw_parts(p as *const u16, 2);
        let key = HSTRING::from(format!(
            r"\StringFileInfo\{:04x}{:04x}\FileDescription",
            lang[0], lang[1]
        ));
        if !VerQueryValueW(data.as_ptr().cast(), &key, &mut p, &mut len).as_bool() || len == 0 {
            return None;
        }
        let text = std::slice::from_raw_parts(p as *const u16, len as usize);
        let end = text.iter().position(|&c| c == 0).unwrap_or(text.len());
        Some(String::from_utf16_lossy(&text[..end]))
    }
}
