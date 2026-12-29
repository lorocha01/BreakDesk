//! Sites that this computer does not open. The browsers do the blocking, through the lists they
//! read from the policies of the computer (private windows included). The lists may already hold
//! entries of the company: only the ones written here are ever changed or taken out.

use std::sync::Mutex;

use anyhow::{ensure, Context, Result};
use breakdesk_core::sites::{to_block, Browser};
use serde::{Deserialize, Serialize};
use windows::core::{HSTRING, PWSTR};
use windows::Win32::Foundation::ERROR_SUCCESS;
use windows::Win32::System::Registry::*;

use crate::store;

const LISTS: [(Browser, &str); 3] = [
    (
        Browser::Chrome,
        r"SOFTWARE\Policies\Google\Chrome\URLBlocklist",
    ),
    (
        Browser::Edge,
        r"SOFTWARE\Policies\Microsoft\Edge\URLBlocklist",
    ),
    (
        Browser::Firefox,
        r"SOFTWARE\Policies\Mozilla\Firefox\WebsiteFilter\Block",
    ),
];
const TOP: &str = r"SOFTWARE\Policies";
const MAX_SITES: usize = 200;

#[derive(Clone, PartialEq, Serialize, Deserialize)]
struct Entry {
    list: String,
    name: String,
    rule: String,
}

#[derive(Default, Serialize, Deserialize)]
pub struct Blocked {
    sites: Vec<String>,
    /// What was written in the registry.
    ours: Vec<Entry>,
}

static TURN: Mutex<()> = Mutex::new(());

/// Changes the list and answers with all of it.
pub fn change(block: &[String], allow: &[String]) -> Result<Vec<String>> {
    let _turn = TURN.lock().unwrap();
    let mut now = store::blocked();
    now.sites.retain(|s| !allow.contains(s));
    for text in block {
        let site = to_block(text).with_context(|| format!("endereço inválido: {text}"))?;
        if !now.sites.contains(&site) {
            now.sites.push(site);
        }
    }
    ensure!(now.sites.len() <= MAX_SITES, "sites demais na lista");
    now.sites.sort();
    if !(block.is_empty() && allow.is_empty()) {
        apply(&mut now)?;
    }
    Ok(now.sites)
}

/// On start: whatever is missing goes back.
pub fn restore() {
    let _turn = TURN.lock().unwrap();
    let mut now = store::blocked();
    if now.sites.is_empty() && now.ours.is_empty() {
        return;
    }
    if let Err(e) = apply(&mut now) {
        tracing::warn!("bloqueio de sites: {e:#}");
    }
}

/// Before uninstalling.
pub fn clear() -> Result<()> {
    let _turn = TURN.lock().unwrap();
    let mut now = store::blocked();
    now.sites.clear();
    apply(&mut now)
}

fn apply(now: &mut Blocked) -> Result<()> {
    let mut next = Vec::new();
    for (browser, list) in LISTS {
        let there = values(list);
        let rules: Vec<String> = now.sites.iter().map(|s| browser.rule_for(s)).collect();
        let mut names: Vec<String> = Vec::new();
        let mut kept: Vec<String> = Vec::new();
        for (name, rule) in there {
            let entry = Entry {
                list: list.into(),
                name: name.clone(),
                rule: rule.clone(),
            };
            let ours = now.ours.contains(&entry);
            if ours && (!rules.contains(&rule) || kept.contains(&rule)) {
                delete(list, &name)?;
                continue;
            }
            if ours {
                next.push(entry);
            }
            names.push(name);
            kept.push(rule);
        }
        for rule in rules.into_iter().filter(|r| !kept.contains(r)) {
            // Firefox only takes it for a list when it begins at 1.
            let name = (1..)
                .map(|n: u32| n.to_string())
                .find(|n| !names.contains(n))
                .context("lista cheia")?;
            names.push(name.clone());
            next.push(Entry {
                list: list.into(),
                name,
                rule,
            });
        }
    }
    // On disk before the registry: nothing is left there without an owner.
    now.ours = next;
    store::save_blocked(now)?;
    for e in &now.ours {
        if value(&e.list, &e.name).as_deref() != Some(&e.rule) {
            write(e)?;
        }
    }
    LISTS.iter().for_each(|(_, list)| tidy(list));
    Ok(())
}

struct Key(HKEY);
impl Drop for Key {
    fn drop(&mut self) {
        let _ = unsafe { RegCloseKey(self.0) };
    }
}

fn open(path: &str) -> Option<Key> {
    let mut k = HKEY::default();
    unsafe {
        RegOpenKeyExW(
            HKEY_LOCAL_MACHINE,
            &HSTRING::from(path),
            None,
            KEY_READ,
            &mut k,
        )
    }
    .is_ok()
    .then_some(Key(k))
}

/// In the order of the registry, texts only.
fn values(list: &str) -> Vec<(String, String)> {
    let Some(key) = open(list) else { return vec![] };
    let mut all = Vec::new();
    for i in 0.. {
        let mut name = [0u16; 256];
        let mut len = name.len() as u32;
        let r = unsafe {
            RegEnumValueW(
                key.0,
                i,
                Some(PWSTR(name.as_mut_ptr())),
                &mut len,
                None,
                None,
                None,
                None,
            )
        };
        if r != ERROR_SUCCESS {
            break;
        }
        let name = String::from_utf16_lossy(&name[..len as usize]);
        if let Some(text) = value(list, &name) {
            all.push((name, text));
        }
    }
    all
}

fn value(list: &str, name: &str) -> Option<String> {
    let mut buf = [0u16; 1024];
    let mut size = std::mem::size_of_val(&buf) as u32;
    unsafe {
        RegGetValueW(
            HKEY_LOCAL_MACHINE,
            &HSTRING::from(list),
            &HSTRING::from(name),
            RRF_RT_REG_SZ,
            None,
            Some(buf.as_mut_ptr().cast()),
            Some(&mut size),
        )
    }
    .ok()
    .ok()?;
    let end = buf.iter().position(|&c| c == 0)?;
    Some(String::from_utf16_lossy(&buf[..end]))
}

fn write(e: &Entry) -> Result<()> {
    let text: Vec<u16> = e.rule.encode_utf16().chain([0]).collect();
    unsafe {
        RegSetKeyValueW(
            HKEY_LOCAL_MACHINE,
            &HSTRING::from(&e.list),
            &HSTRING::from(&e.name),
            REG_SZ.0,
            Some(text.as_ptr().cast()),
            (text.len() * 2) as u32,
        )
    }
    .ok()
    .context("lista de sites do navegador")
}

fn delete(list: &str, name: &str) -> Result<()> {
    unsafe {
        RegDeleteKeyValueW(
            HKEY_LOCAL_MACHINE,
            &HSTRING::from(list),
            &HSTRING::from(name),
        )
    }
    .ok()
    .context("lista de sites do navegador")
}

/// An empty key left behind keeps the browser saying that a company manages it.
fn tidy(list: &str) {
    let mut path = list;
    while path != TOP {
        let Some(key) = open(path) else { return };
        let (mut keys, mut values) = (0, 0);
        let r = unsafe {
            RegQueryInfoKeyW(
                key.0,
                None,
                None,
                None,
                Some(&mut keys),
                None,
                None,
                Some(&mut values),
                None,
                None,
                None,
                None,
            )
        };
        drop(key);
        if r != ERROR_SUCCESS || keys + values > 0 {
            return;
        }
        let _ = unsafe { RegDeleteKeyW(HKEY_LOCAL_MACHINE, &HSTRING::from(path)) };
        path = path.rsplit_once('\\').map_or(TOP, |(up, _)| up);
    }
}
