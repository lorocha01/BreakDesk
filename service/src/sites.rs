//! Reads the address bar of the browser in front, the way screen readers do (UI Automation), and
//! keeps only the site (`breakdesk_core::sites`). It has its own thread: a browser that does not
//! answer holds up neither the time of use nor the helper.

use std::collections::VecDeque;
use std::sync::mpsc::{channel, sync_channel, Receiver, SyncSender};
use std::time::{Duration, Instant};

use anyhow::{Context, Result};
use breakdesk_core::sites::{site_of, Browser};
use breakdesk_core::win::desktop;
use windows::core::Interface;
use windows::Win32::Foundation::HWND;
use windows::Win32::System::Com::*;
use windows::Win32::System::Variant::VARIANT;
use windows::Win32::UI::Accessibility::*;
use windows::Win32::UI::WindowsAndMessaging::GetWindowTextW;

const PATIENCE: Duration = Duration::from_secs(2);
const UIA_TIMEOUT_MS: u32 = 1000;
/// The address bar is near the top of the tree.
const MAX_ELEMENTS: usize = 400;

struct Ask {
    turn: u64,
    window: isize,
    browser: Browser,
}

pub struct Sites {
    ask: SyncSender<Ask>,
    answers: Receiver<(u64, Option<String>)>,
    turn: u64,
}

impl Sites {
    pub fn start() -> Self {
        let (ask, asked) = sync_channel::<Ask>(1);
        let (answer, answers) = channel();
        std::thread::spawn(move || {
            let mut reader = match Reader::new() {
                Ok(r) => r,
                Err(e) => return tracing::warn!("sites: {e:#}"),
            };
            for a in asked {
                let site = reader.site(HWND(a.window as _), a.browser);
                if answer.send((a.turn, site)).is_err() {
                    return;
                }
            }
        });
        Self {
            ask,
            answers,
            turn: 0,
        }
    }

    /// `None` also when the browser takes too long.
    pub fn of(&mut self, window: HWND, browser: Browser) -> Option<String> {
        self.turn += 1;
        let ask = Ask {
            turn: self.turn,
            window: window.0 as isize,
            browser,
        };
        self.ask.try_send(ask).ok()?;
        let end = Instant::now() + PATIENCE;
        loop {
            let left = end.saturating_duration_since(Instant::now());
            match self.answers.recv_timeout(left) {
                Ok((turn, site)) if turn == self.turn => return site,
                Ok(_) => {}
                Err(_) => return None,
            }
        }
    }
}

/// What was in front the last time.
#[derive(Default)]
struct Page {
    window: isize,
    title: String,
    site: Option<String>,
    /// Do not look again until the title changes.
    settled: bool,
}

struct Reader {
    uia: IUIAutomation,
    fetch: IUIAutomationCacheRequest,
    all: IUIAutomationCondition,
    /// What holds everything in a window of Chrome or Edge.
    view: IUIAutomationCondition,
    bar: Option<(isize, IUIAutomationElement)>,
    page: Page,
    /// Told once in the log: the browser may have changed.
    missing: Vec<Browser>,
}

impl Reader {
    fn new() -> Result<Self> {
        desktop::attach()?;
        unsafe {
            CoInitializeEx(None, COINIT_MULTITHREADED).ok()?;
            let uia: IUIAutomation = CoCreateInstance(&CUIAutomation8, None, CLSCTX_INPROC_SERVER)?;
            let limits: IUIAutomation2 = uia.cast()?;
            limits.SetConnectionTimeout(UIA_TIMEOUT_MS)?;
            limits.SetTransactionTimeout(UIA_TIMEOUT_MS)?;
            let fetch = uia.CreateCacheRequest()?;
            for p in [
                UIA_ControlTypePropertyId,
                UIA_ClassNamePropertyId,
                UIA_AutomationIdPropertyId,
            ] {
                fetch.AddProperty(p)?;
            }
            Ok(Self {
                all: uia.ControlViewCondition()?,
                view: uia.CreatePropertyCondition(
                    UIA_ClassNamePropertyId,
                    &VARIANT::from("BrowserRootView"),
                )?,
                uia,
                fetch,
                bar: None,
                page: Page::default(),
                missing: Vec::new(),
            })
        }
    }

    fn site(&mut self, window: HWND, browser: Browser) -> Option<String> {
        let id = window.0 as isize;
        let title = title_of(window);
        let same_window = self.page.window == id;
        if same_window && self.page.title == title && self.page.settled {
            return self.page.site.clone();
        }
        let (site, settled) = match self.look(window, browser, &title) {
            Ok(Seen::Private) => (None, true),
            // Being typed: not a page yet, and not to be read even if it is left there.
            Ok(Seen::Typing) => (None, true),
            Ok(Seen::Address(a)) => {
                let site = site_of(&a);
                let settled = site.is_some();
                (site, settled)
            }
            // A video on the whole screen hides the bar.
            Ok(Seen::NoBar) if same_window => (self.page.site.clone(), false),
            Ok(Seen::NoBar) => (None, false),
            Err(e) => {
                tracing::debug!("sites: {e:#}");
                self.bar = None;
                (None, false)
            }
        };
        self.page = Page {
            window: id,
            title,
            site: site.clone(),
            settled,
        };
        site
    }

    fn look(&mut self, window: HWND, browser: Browser, title: &str) -> Result<Seen> {
        let id = window.0 as isize;
        let root = unsafe { self.uia.ElementFromHandle(window)? };
        if !browser.is_ordinary(title) {
            return Ok(Seen::Private);
        }
        if browser != Browser::Firefox {
            // Chrome does not say it in the title, only to screen readers.
            let name = unsafe {
                let Ok(view) = root.FindFirst(TreeScope_Children, &self.view) else {
                    return Ok(Seen::NoBar);
                };
                view.CurrentName()?.to_string()
            };
            if !browser.is_ordinary(&name) {
                return Ok(Seen::Private);
            }
        }
        if let Some((_, bar)) = self.bar.as_ref().filter(|(w, _)| *w == id) {
            if let Ok(seen) = read(bar) {
                return Ok(seen);
            }
        }
        self.bar = self.find(&root, browser)?.map(|b| (id, b));
        match &self.bar {
            Some((_, bar)) => read(bar),
            None => {
                if !self.missing.contains(&browser) {
                    self.missing.push(browser);
                    tracing::info!("sites: {browser:?} sem barra de endereço");
                }
                Ok(Seen::NoBar)
            }
        }
    }

    /// Level by level, never entering the page itself.
    fn find(
        &self,
        root: &IUIAutomationElement,
        browser: Browser,
    ) -> Result<Option<IUIAutomationElement>> {
        let mut queue = VecDeque::from([root.clone()]);
        let mut seen = 0;
        while let Some(parent) = queue.pop_front() {
            let children =
                unsafe { parent.FindAllBuildCache(TreeScope_Children, &self.all, &self.fetch) };
            // Gone in the meantime.
            let Ok(children) = children else { continue };
            for i in 0..unsafe { children.Length()? } {
                seen += 1;
                if seen > MAX_ELEMENTS {
                    return Ok(None);
                }
                let e = unsafe { children.GetElement(i)? };
                let kind = unsafe { e.CachedControlType()? };
                let class = unsafe { e.CachedClassName()? }.to_string();
                // In Firefox it is a combo box.
                if kind == UIA_EditControlTypeId || kind == UIA_ComboBoxControlTypeId {
                    let own = unsafe { e.CachedAutomationId()? }.to_string();
                    let found = match browser {
                        Browser::Firefox => own == "urlbar-input",
                        _ => class.starts_with("Omnibox"),
                    };
                    if found {
                        return Ok(Some(e));
                    }
                } else if kind != UIA_DocumentControlTypeId
                    && kind != UIA_MenuControlTypeId
                    && class != "Chrome_RenderWidgetHostHWND"
                {
                    queue.push_back(e);
                }
            }
        }
        Ok(None)
    }
}

enum Seen {
    Private,
    Typing,
    NoBar,
    Address(String),
}

fn read(bar: &IUIAutomationElement) -> Result<Seen> {
    unsafe {
        if bar.CurrentHasKeyboardFocus()?.as_bool() {
            return Ok(Seen::Typing);
        }
        let value: IUIAutomationValuePattern = bar
            .GetCurrentPatternAs(UIA_ValuePatternId)
            .context("barra de endereço sem texto")?;
        Ok(Seen::Address(value.CurrentValue()?.to_string()))
    }
}

fn title_of(window: HWND) -> String {
    let mut buf = [0u16; 512];
    let n = unsafe { GetWindowTextW(window, &mut buf) }.max(0) as usize;
    String::from_utf16_lossy(&buf[..n])
}
