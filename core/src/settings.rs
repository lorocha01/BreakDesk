//! Persistent settings (`settings.json`), secrets (`secrets.json`) and the local audit log
//! (`audit.jsonl`), all inside the application config directory. Matches PROTOCOL.md §5.

use anyhow::Result;
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::io::{BufRead, Write};
use std::path::{Path, PathBuf};

use crate::protocol::{now_ms, Permissions, QualityPreset};

/// How an incoming connection gets authorized on this computer.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "lowercase")]
pub enum ApprovalMode {
    /// Only when the owner clicks "Aceitar".
    Click,
    /// Only with a valid password (no prompt on screen).
    Password,
    /// A valid password, or the owner's click (default).
    #[default]
    Both,
}

/// Which passwords are accepted.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "lowercase")]
pub enum PasswordUse {
    Temporary,
    Permanent,
    #[default]
    Both,
}

impl PasswordUse {
    pub fn temporary(self) -> bool {
        matches!(self, Self::Temporary | Self::Both)
    }
    pub fn permanent(self) -> bool {
        matches!(self, Self::Permanent | Self::Both)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct AccessSettings {
    pub approval_mode: ApprovalMode,
    pub password_use: PasswordUse,
    /// Length of the temporary password (6–12).
    pub temp_length: usize,
    /// Renew the temporary password after each session that used it.
    pub temp_rotate: bool,
    /// Read-only: derived from secrets.json.
    pub has_permanent_password: bool,
    /// If non-empty, only these device ids may authenticate with a password.
    pub allowed_device_ids: Vec<String>,
}

impl Default for AccessSettings {
    fn default() -> Self {
        Self {
            approval_mode: ApprovalMode::Both,
            password_use: PasswordUse::Both,
            temp_length: crate::auth::TEMP_LEN_DEFAULT,
            temp_rotate: true,
            has_permanent_password: false,
            allowed_device_ids: Vec::new(),
        }
    }
}

/// Public key of a device that was granted access, or accessed, before (PROTOCOL.md §4).
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct TrustedKey {
    pub public_key: String,
    pub fingerprint: String,
    pub name: String,
    pub first_seen: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct Settings {
    pub server_url: String,
    pub device_name: String,
    pub theme: String,
    pub launch_on_startup: bool,
    pub quality: QualityPreset,
    pub fps: u32,
    pub audio_enabled: bool,
    pub default_permissions: Permissions,
    pub access: AccessSettings,
    pub receive_dir: String,
    pub auto_update: bool,
    /// Always connect through the relay (TURN): hides this computer's IP from the other side.
    pub force_relay: bool,
    /// deviceId → base64 public key pinned on first use (TOFU).
    pub trusted_keys: BTreeMap<String, TrustedKey>,
    /// Unknown keys written by newer UIs are preserved.
    #[serde(flatten)]
    pub extra: BTreeMap<String, serde_json::Value>,
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            server_url: "http://localhost:8080".into(),
            device_name: String::new(),
            theme: "dark".into(),
            launch_on_startup: false,
            quality: QualityPreset::Auto,
            fps: 30,
            audio_enabled: false,
            default_permissions: Permissions::default(),
            access: AccessSettings::default(),
            receive_dir: String::new(),
            auto_update: true,
            force_relay: false,
            trusted_keys: BTreeMap::new(),
            extra: BTreeMap::new(),
        }
    }
}

impl Settings {
    pub fn sanitize(&mut self) {
        if ![15, 30, 60].contains(&self.fps) {
            self.fps = self.fps.clamp(5, 60);
        }
        if !["system", "light", "dark"].contains(&self.theme.as_str()) {
            self.theme = "dark".into();
        }
        self.access.temp_length = self
            .access
            .temp_length
            .clamp(crate::auth::TEMP_LEN_MIN, crate::auth::TEMP_LEN_MAX);
        self.access
            .allowed_device_ids
            .retain(|id| id.len() == 9 && id.chars().all(|c| c.is_ascii_digit()));
        self.access.allowed_device_ids.dedup();
    }

    /// Effective receive directory (`receiveDir` or `~/Downloads/BreakDesk`).
    pub fn receive_dir_path(&self) -> PathBuf {
        if !self.receive_dir.trim().is_empty() {
            return PathBuf::from(self.receive_dir.trim());
        }
        default_receive_dir()
    }
}

pub fn default_receive_dir() -> PathBuf {
    dirs::download_dir()
        .or_else(|| dirs::home_dir().map(|h| h.join("Downloads")))
        .unwrap_or_else(std::env::temp_dir)
        .join("BreakDesk")
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Secrets {
    /// Argon2id PHC string of the permanent access password.
    #[serde(alias = "unattendedHash")]
    pub permanent_hash: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AuditEvent {
    pub ts: i64,
    pub event: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub peer_id: Option<String>,
    #[serde(default)]
    pub detail: serde_json::Value,
}

/// File-backed store rooted at the app config dir.
pub struct Store {
    dir: PathBuf,
    lock: Mutex<()>,
}

impl Store {
    pub fn new(dir: impl Into<PathBuf>) -> Result<Self> {
        let dir = dir.into();
        std::fs::create_dir_all(&dir)?;
        Ok(Self {
            dir,
            lock: Mutex::new(()),
        })
    }

    pub fn dir(&self) -> &Path {
        &self.dir
    }

    pub fn load_settings(&self) -> Settings {
        let _g = self.lock.lock();
        let mut s: Settings = read_json(&self.dir.join("settings.json")).unwrap_or_default();
        s.access.has_permanent_password = self.load_secrets_unlocked().permanent_hash.is_some();
        s.sanitize();
        s
    }

    pub fn save_settings(&self, s: &Settings) -> Result<Settings> {
        let _g = self.lock.lock();
        let mut s = s.clone();
        s.sanitize();
        s.access.has_permanent_password = self.load_secrets_unlocked().permanent_hash.is_some();
        write_json_atomic(&self.dir.join("settings.json"), &s)?;
        Ok(s)
    }

    fn load_secrets_unlocked(&self) -> Secrets {
        read_json(&self.dir.join("secrets.json")).unwrap_or_default()
    }

    pub fn load_secrets(&self) -> Secrets {
        let _g = self.lock.lock();
        self.load_secrets_unlocked()
    }

    pub fn save_secrets(&self, s: &Secrets) -> Result<()> {
        let _g = self.lock.lock();
        write_json_atomic(&self.dir.join("secrets.json"), s)
    }

    pub fn audit(
        &self,
        event: &str,
        session_id: Option<&str>,
        peer_id: Option<&str>,
        detail: serde_json::Value,
    ) {
        let ev = AuditEvent {
            ts: now_ms(),
            event: event.to_string(),
            session_id: session_id.map(str::to_string),
            peer_id: peer_id.map(str::to_string),
            detail,
        };
        let _g = self.lock.lock();
        let path = self.dir.join("audit.jsonl");
        let res = (|| -> Result<()> {
            let mut f = std::fs::OpenOptions::new()
                .create(true)
                .append(true)
                .open(&path)?;
            writeln!(f, "{}", serde_json::to_string(&ev)?)?;
            Ok(())
        })();
        if let Err(e) = res {
            tracing::warn!("audit write failed: {e}");
        }
        // Keep the log bounded (~5 MB).
        if std::fs::metadata(&path)
            .map(|m| m.len() > 5 * 1024 * 1024)
            .unwrap_or(false)
        {
            let _ = std::fs::rename(&path, self.dir.join("audit.1.jsonl"));
        }
    }

    /// Most recent events first.
    pub fn audit_list(&self, limit: usize) -> Vec<AuditEvent> {
        let _g = self.lock.lock();
        let Ok(f) = std::fs::File::open(self.dir.join("audit.jsonl")) else {
            return vec![];
        };
        let mut all: Vec<AuditEvent> = std::io::BufReader::new(f)
            .lines()
            .map_while(Result::ok)
            .filter_map(|l| serde_json::from_str(&l).ok())
            .collect();
        all.reverse();
        all.truncate(limit);
        all
    }
}

fn read_json<T: serde::de::DeserializeOwned>(path: &Path) -> Option<T> {
    let txt = std::fs::read_to_string(path).ok()?;
    match serde_json::from_str(&txt) {
        Ok(v) => Some(v),
        Err(e) => {
            tracing::warn!("ignoring malformed {}: {e}", path.display());
            None
        }
    }
}

fn write_json_atomic<T: Serialize>(path: &Path, v: &T) -> Result<()> {
    use std::io::Write;
    let tmp = path.with_extension("json.tmp");
    let mut open = std::fs::OpenOptions::new();
    open.write(true).create(true).truncate(true);
    // On Windows the folder is already readable by its user only.
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut open, 0o600);
    open.open(&tmp)?.write_all(&serde_json::to_vec_pretty(v)?)?;
    std::fs::rename(&tmp, path)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn settings_json_matches_spec_shape() {
        let v = serde_json::to_value(Settings::default()).unwrap();
        for k in [
            "serverUrl",
            "deviceName",
            "theme",
            "launchOnStartup",
            "quality",
            "fps",
            "audioEnabled",
            "defaultPermissions",
            "access",
            "receiveDir",
            "autoUpdate",
            "trustedKeys",
        ] {
            assert!(v.get(k).is_some(), "missing {k}");
        }
        assert_eq!(v["access"]["allowedDeviceIds"], serde_json::json!([]));
        assert_eq!(v["access"]["approvalMode"], "both");
        assert_eq!(v["access"]["passwordUse"], "both");
        assert_eq!(v["access"]["tempLength"], 8);
        assert_eq!(v["access"]["tempRotate"], true);
        assert_eq!(v["quality"], "auto");
    }

    /// Exactly what the interface sends: a mismatch here makes every save fail.
    #[test]
    fn trusted_keys_from_the_interface_are_saved() {
        let dir = tempfile::tempdir().unwrap();
        let st = Store::new(dir.path()).unwrap();
        let key = serde_json::json!({"publicKey": "pk", "fingerprint": "AA:BB", "name": "PC", "firstSeen": "2026-12-29T00:00:00Z"});
        let mut v = serde_json::to_value(st.load_settings()).unwrap();
        v["trustedKeys"] = serde_json::json!({ "741166303": key });
        st.save_settings(&serde_json::from_value(v).unwrap())
            .unwrap();
        let saved = serde_json::to_value(st.load_settings()).unwrap();
        assert_eq!(saved["trustedKeys"]["741166303"], key);
    }

    #[test]
    fn roundtrip_and_has_password_is_derived() {
        let dir = tempfile::tempdir().unwrap();
        let st = Store::new(dir.path()).unwrap();
        let mut s = st.load_settings();
        assert!(!s.access.has_permanent_password);
        s.access.has_permanent_password = true; // UI cannot fake it
        s.access.allowed_device_ids = vec!["123456789".into(), "bad".into()];
        s.access.temp_length = 99;
        s.extra.insert("futureKey".into(), serde_json::json!(1));
        let saved = st.save_settings(&s).unwrap();
        assert!(!saved.access.has_permanent_password);
        assert_eq!(saved.access.temp_length, crate::auth::TEMP_LEN_MAX);
        assert_eq!(
            saved.access.allowed_device_ids,
            vec!["123456789".to_string()]
        );
        st.save_secrets(&Secrets {
            permanent_hash: Some("$argon2id$x".into()),
        })
        .unwrap();
        let s2 = st.load_settings();
        assert!(s2.access.has_permanent_password);
        // secrets written by older builds are still read
        std::fs::write(
            dir.path().join("secrets.json"),
            r#"{"unattendedHash":"$argon2id$y"}"#,
        )
        .unwrap();
        assert_eq!(
            st.load_secrets().permanent_hash.as_deref(),
            Some("$argon2id$y")
        );
        assert_eq!(s2.extra.get("futureKey"), Some(&serde_json::json!(1)));
    }

    #[test]
    fn audit_append_and_list() {
        let dir = tempfile::tempdir().unwrap();
        let st = Store::new(dir.path()).unwrap();
        st.audit("a", Some("s1"), Some("111111111"), serde_json::json!({}));
        st.audit("b", None, None, serde_json::json!({"x":1}));
        let l = st.audit_list(10);
        assert_eq!(l.len(), 2);
        assert_eq!(l[0].event, "b");
        assert_eq!(st.audit_list(1).len(), 1);
    }
}
