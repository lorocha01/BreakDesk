//! Access passwords: the temporary password (random, kept only in memory), the permanent
//! password (Argon2id hash on disk), verification and brute-force lockout.

use argon2::password_hash::{
    rand_core::OsRng, PasswordHash, PasswordHasher, PasswordVerifier, SaltString,
};
use argon2::Argon2;
use parking_lot::Mutex;
use rand::Rng;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::time::{Duration, Instant};

use crate::ipc::Comeback;
use crate::protocol::now_ms;

pub const MAX_FAILURES: u32 = 5;
pub const BLOCK_FOR: Duration = Duration::from_secs(15 * 60);

pub fn hash_password(password: &str) -> anyhow::Result<String> {
    let salt = SaltString::generate(&mut OsRng);
    Argon2::default()
        .hash_password(password.as_bytes(), &salt)
        .map(|h| h.to_string())
        .map_err(|e| anyhow::anyhow!("argon2: {e}"))
}

/// Why a permanent password is too easy to guess, if it is. It opens this computer from anywhere.
pub fn weak_password(password: &str) -> Option<&'static str> {
    const COMMON: [&str; 14] = [
        "breakdesk",
        "breakup",
        "password",
        "qwerty",
        "qwertyuiop",
        "asdfghjkl",
        "senha",
        "mudar",
        "admin",
        "administrador",
        "suporte",
        "brasil",
        "abcdefgh",
        "iloveyou",
    ];
    if password.chars().count() < 8 {
        return Some("A senha deve ter pelo menos 8 caracteres");
    }
    if password.trim() != password {
        return Some("A senha não pode começar nem terminar com espaço");
    }
    let lower = password.to_lowercase();
    if !lower.chars().any(char::is_alphabetic) || lower.chars().all(char::is_alphabetic) {
        return Some("Misture letras com números ou símbolos na senha");
    }
    let distinct: std::collections::HashSet<char> = lower.chars().collect();
    // "Senha123", "breakdesk2026!": a well-known word and little else.
    let word: String = lower.chars().filter(|c| c.is_alphabetic()).collect();
    if distinct.len() < 5 || COMMON.contains(&word.as_str()) {
        return Some("Essa senha é fácil de adivinhar. Escolha outra");
    }
    None
}

pub fn verify_password(phc: &str, password: &str) -> bool {
    match PasswordHash::new(phc) {
        Ok(h) => Argon2::default()
            .verify_password(password.as_bytes(), &h)
            .is_ok(),
        Err(_) => false,
    }
}

/// Characters of the temporary password: lowercase letters and digits without the
/// look-alikes `0 o 1 i l`, so it can be read aloud or over the phone (31 symbols).
pub const TEMP_ALPHABET: &[u8] = b"abcdefghjkmnpqrstuvwxyz23456789";
pub const TEMP_LEN_DEFAULT: usize = 8;
pub const TEMP_LEN_MIN: usize = 6;
pub const TEMP_LEN_MAX: usize = 12;

/// New temporary password from the OS CSPRNG (8 chars ≈ 39.6 bits).
pub fn generate_temp_password(len: usize) -> String {
    let len = len.clamp(TEMP_LEN_MIN, TEMP_LEN_MAX);
    let mut rng = rand::rngs::OsRng;
    (0..len)
        .map(|_| TEMP_ALPHABET[rng.gen_range(0..TEMP_ALPHABET.len())] as char)
        .collect()
}

/// Constant-time equality (compares SHA-256 digests so lengths do not leak either).
fn ct_eq(a: &str, b: &str) -> bool {
    let (da, db) = (Sha256::digest(a.as_bytes()), Sha256::digest(b.as_bytes()));
    da.iter()
        .zip(db.iter())
        .fold(0u8, |acc, (x, y)| acc | (x ^ y))
        == 0
}

/// Which password the viewer proved to know.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum PasswordKind {
    Temporary,
    Permanent,
    /// Coming back after a restart that this same viewer asked for.
    Comeback,
}

pub const COMEBACK_FOR: Duration = Duration::from_secs(30 * 60);

impl Comeback {
    /// New ticket for `viewer_id`: the secret to hand over and the record to keep.
    pub fn issue(viewer_id: &str) -> (String, Self) {
        let mut raw = [0u8; 32];
        rand::RngCore::fill_bytes(&mut rand::rngs::OsRng, &mut raw);
        let ticket = hex::encode(raw);
        let record = Self {
            viewer_id: viewer_id.into(),
            // 256 random bits: a plain hash is enough, there is nothing to guess.
            hash: hex::encode(Sha256::digest(ticket.as_bytes())),
            expires_ms: now_ms() + COMEBACK_FOR.as_millis() as i64,
        };
        (ticket, record)
    }

    pub fn is_valid(&self) -> bool {
        now_ms() < self.expires_ms
    }
}

/// Passwords currently accepted by this host (a snapshot of [`AccessKeys`]).
#[derive(Debug, Clone, Default)]
pub struct Credentials {
    pub temp: Option<String>,
    pub permanent_hash: Option<String>,
    pub comeback_hash: Option<String>,
}

impl Credentials {
    pub fn is_empty(&self) -> bool {
        self.temp.is_none() && self.permanent_hash.is_none() && self.comeback_hash.is_none()
    }

    /// Checks the temporary password first (cheap, constant time), then the permanent one.
    pub fn verify(&self, password: &str) -> Option<PasswordKind> {
        let password = password.trim();
        if password.is_empty() {
            return None;
        }
        if let Some(t) = &self.temp {
            if ct_eq(t, password) {
                return Some(PasswordKind::Temporary);
            }
        }
        if let Some(h) = &self.comeback_hash {
            if ct_eq(h, &hex::encode(Sha256::digest(password.as_bytes()))) {
                return Some(PasswordKind::Comeback);
            }
        }
        if let Some(h) = &self.permanent_hash {
            if verify_password(h, password) {
                return Some(PasswordKind::Permanent);
            }
        }
        None
    }
}

/// Live access passwords of the device, shared by every host session.
///
/// The temporary password exists only in this process's memory: it is never written to disk
/// nor sent to the server. A restart of the app produces a new one.
pub struct AccessKeys {
    inner: Mutex<KeysInner>,
}

struct KeysInner {
    temp: String,
    temp_len: usize,
    use_temp: bool,
    permanent_hash: Option<String>,
    use_permanent: bool,
    comeback: Option<Comeback>,
}

impl Default for AccessKeys {
    fn default() -> Self {
        Self::new(TEMP_LEN_DEFAULT)
    }
}

impl AccessKeys {
    pub fn new(temp_len: usize) -> Self {
        Self {
            inner: Mutex::new(KeysInner {
                temp: generate_temp_password(temp_len),
                temp_len: temp_len.clamp(TEMP_LEN_MIN, TEMP_LEN_MAX),
                use_temp: true,
                permanent_hash: None,
                use_permanent: true,
                comeback: None,
            }),
        }
    }

    /// Which kinds are accepted, and the length of future temporary passwords. Changing the
    /// length renews the temporary password.
    pub fn configure(&self, use_temp: bool, use_permanent: bool, temp_len: usize) {
        let mut k = self.inner.lock();
        k.use_temp = use_temp;
        k.use_permanent = use_permanent;
        let len = temp_len.clamp(TEMP_LEN_MIN, TEMP_LEN_MAX);
        if len != k.temp_len {
            k.temp_len = len;
            k.temp = generate_temp_password(len);
        }
    }

    pub fn set_permanent_hash(&self, hash: Option<String>) {
        self.inner.lock().permanent_hash = hash;
    }

    pub fn has_permanent(&self) -> bool {
        self.inner.lock().permanent_hash.is_some()
    }

    /// The temporary password to show on screen (None when temporary passwords are disabled).
    pub fn temp(&self) -> Option<String> {
        let k = self.inner.lock();
        k.use_temp.then(|| k.temp.clone())
    }

    pub fn renew_temp(&self) -> Option<String> {
        let mut k = self.inner.lock();
        k.temp = generate_temp_password(k.temp_len);
        k.use_temp.then(|| k.temp.clone())
    }

    pub fn set_comeback(&self, c: Option<Comeback>) {
        self.inner.lock().comeback = c;
    }

    /// Viewer that may come back without a new approval, if any.
    pub fn comeback_viewer(&self) -> Option<String> {
        let k = self.inner.lock();
        let c = k.comeback.as_ref().filter(|c| c.is_valid());
        c.map(|c| c.viewer_id.clone())
    }

    /// Passwords accepted right now from this viewer.
    pub fn credentials_for(&self, viewer_id: &str) -> Credentials {
        let mut c = self.credentials();
        let k = self.inner.lock();
        c.comeback_hash = k
            .comeback
            .as_ref()
            .filter(|t| t.viewer_id == viewer_id && t.is_valid())
            .map(|t| t.hash.clone());
        c
    }

    /// Passwords accepted right now, whoever the viewer is.
    pub fn credentials(&self) -> Credentials {
        let k = self.inner.lock();
        Credentials {
            temp: k.use_temp.then(|| k.temp.clone()),
            permanent_hash: if k.use_permanent {
                k.permanent_hash.clone()
            } else {
                None
            },
            comeback_hash: None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AuthOutcome {
    Ok {
        kind: PasswordKind,
    },
    /// Wrong password; `attempts_left` before the viewer gets blocked.
    Denied {
        attempts_left: u32,
    },
    /// Viewer is blocked (too many failures) for the given remaining time.
    Blocked {
        remaining: Duration,
    },
    /// No password is accepted on this host.
    NotConfigured,
}

#[derive(Default)]
struct Entry {
    failures: u32,
    /// Already proved a password: not affected by the mistakes of others.
    known: bool,
    blocked_until: Option<Instant>,
}

/// Wrong passwords, from any device, that pause access by password for devices that never got it
/// right here. New IDs are free, so the limit per device alone would not stop whoever keeps making them.
pub const MAX_FAILURES_ALL: usize = 20;

/// Tracks failed password attempts per viewer device id, and of all of them together. Shared
/// across sessions.
#[derive(Default)]
pub struct AuthGuard {
    entries: Mutex<HashMap<String, Entry>>,
    recent: Mutex<Vec<Instant>>,
}

impl AuthGuard {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn blocked_remaining(&self, viewer_id: &str) -> Option<Duration> {
        self.blocked_remaining_at(viewer_id, Instant::now())
    }

    fn blocked_remaining_at(&self, viewer_id: &str, now: Instant) -> Option<Duration> {
        let map = self.entries.lock();
        let entry = map.get(viewer_id);
        let own = entry
            .and_then(|e| e.blocked_until)
            .filter(|until| *until > now)
            .map(|until| until - now);
        if own.is_some() || entry.is_some_and(|e| e.known) {
            return own;
        }
        let mut recent = self.recent.lock();
        recent.retain(|t| now.saturating_duration_since(*t) < BLOCK_FOR);
        let nth = recent.len().checked_sub(MAX_FAILURES_ALL)?;
        Some(BLOCK_FOR - now.saturating_duration_since(recent[nth]))
    }

    pub fn check(&self, viewer_id: &str, creds: &Credentials, password: &str) -> AuthOutcome {
        self.check_at(viewer_id, creds, password, Instant::now())
    }

    pub(crate) fn check_at(
        &self,
        viewer_id: &str,
        creds: &Credentials,
        password: &str,
        now: Instant,
    ) -> AuthOutcome {
        if let Some(remaining) = self.blocked_remaining_at(viewer_id, now) {
            return AuthOutcome::Blocked { remaining };
        }
        if creds.is_empty() {
            return AuthOutcome::NotConfigured;
        }
        // Verification runs outside the lock (Argon2 is intentionally slow).
        let ok = creds.verify(password);
        let mut map = self.entries.lock();
        let e = map.entry(viewer_id.to_string()).or_default();
        if e.blocked_until.is_some_and(|u| u <= now) {
            e.blocked_until = None;
            e.failures = 0;
        }
        if let Some(kind) = ok {
            e.failures = 0;
            e.known = true;
            return AuthOutcome::Ok { kind };
        }
        self.recent.lock().push(now);
        e.failures += 1;
        if e.failures >= MAX_FAILURES {
            e.blocked_until = Some(now + BLOCK_FOR);
            e.failures = 0;
            return AuthOutcome::Blocked {
                remaining: BLOCK_FOR,
            };
        }
        AuthOutcome::Denied {
            attempts_left: MAX_FAILURES - e.failures,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hash_and_verify() {
        let h = hash_password("correct horse").unwrap();
        assert!(h.starts_with("$argon2id$"));
        assert!(verify_password(&h, "correct horse"));
        assert!(!verify_password(&h, "wrong"));
        assert!(!verify_password("garbage", "x"));
    }

    fn perm(h: &str) -> Credentials {
        Credentials {
            temp: None,
            permanent_hash: Some(h.to_string()),
            comeback_hash: None,
        }
    }
    const OK_PERM: AuthOutcome = AuthOutcome::Ok {
        kind: PasswordKind::Permanent,
    };

    #[test]
    fn temp_password_shape_and_randomness() {
        let a = generate_temp_password(8);
        assert_eq!(a.len(), 8);
        assert!(a.bytes().all(|c| TEMP_ALPHABET.contains(&c)));
        assert_eq!(generate_temp_password(2).len(), TEMP_LEN_MIN);
        assert_eq!(generate_temp_password(99).len(), TEMP_LEN_MAX);
        let many: std::collections::HashSet<String> =
            (0..200).map(|_| generate_temp_password(8)).collect();
        assert_eq!(many.len(), 200);
    }

    #[test]
    fn access_keys_policy_and_renewal() {
        let k = AccessKeys::new(8);
        let t1 = k.temp().unwrap();
        let c = k.credentials();
        assert_eq!(c.verify(&t1), Some(PasswordKind::Temporary));
        assert_eq!(c.verify(&format!(" {t1} ")), Some(PasswordKind::Temporary));
        assert_eq!(c.verify("nope"), None);
        assert_eq!(c.verify(""), None);
        let t2 = k.renew_temp().unwrap();
        assert_ne!(t1, t2);
        assert_eq!(k.credentials().verify(&t1), None);

        k.set_permanent_hash(Some(hash_password("permanente-123").unwrap()));
        assert_eq!(
            k.credentials().verify("permanente-123"),
            Some(PasswordKind::Permanent)
        );
        // permanent only: the temporary password is neither shown nor accepted
        k.configure(false, true, 8);
        assert!(k.temp().is_none());
        assert_eq!(k.credentials().verify(&t2), None);
        assert!(k.credentials().verify("permanente-123").is_some());
        // temporary only
        k.configure(true, false, 8);
        assert_eq!(k.credentials().verify("permanente-123"), None);
        // nothing accepted
        k.configure(false, false, 8);
        assert!(k.credentials().is_empty());
        // changing the length renews it
        k.configure(true, false, 10);
        assert_eq!(k.temp().unwrap().len(), 10);
    }

    #[test]
    fn comeback_ticket_is_only_for_who_asked_and_expires() {
        let k = AccessKeys::new(8);
        k.configure(false, false, 8);
        let (ticket, record) = Comeback::issue("111222333");
        assert!(!record.hash.contains(&ticket));
        k.set_comeback(Some(record.clone()));
        assert_eq!(k.comeback_viewer().as_deref(), Some("111222333"));
        let kind = |viewer: &str, t: &str| k.credentials_for(viewer).verify(t);
        assert_eq!(kind("111222333", &ticket), Some(PasswordKind::Comeback));
        assert_eq!(kind("111222333", &record.hash), None);
        assert_eq!(kind("999888777", &ticket), None);
        assert!(k.credentials().is_empty());

        k.set_comeback(Some(Comeback {
            expires_ms: now_ms() - 1,
            ..record
        }));
        assert_eq!(k.comeback_viewer(), None);
        assert_eq!(kind("111222333", &ticket), None);
    }

    #[test]
    fn lockout_after_five_failures_and_expiry() {
        let g = AuthGuard::new();
        let h = perm(&hash_password("s3cret-pass").unwrap());
        let t0 = Instant::now();
        for left in (1..MAX_FAILURES).rev() {
            assert_eq!(
                g.check_at("v1", &h, "bad", t0),
                AuthOutcome::Denied {
                    attempts_left: left
                }
            );
        }
        assert!(matches!(
            g.check_at("v1", &h, "bad", t0),
            AuthOutcome::Blocked { .. }
        ));
        // even the right password is refused while blocked
        assert!(matches!(
            g.check_at("v1", &h, "s3cret-pass", t0),
            AuthOutcome::Blocked { .. }
        ));
        // other viewers are unaffected
        assert_eq!(g.check_at("v2", &h, "s3cret-pass", t0), OK_PERM);
        // after the block expires the viewer may try again
        let later = t0 + BLOCK_FOR + Duration::from_secs(1);
        assert_eq!(g.check_at("v1", &h, "s3cret-pass", later), OK_PERM);
        assert_eq!(
            g.check_at("v1", &Credentials::default(), "x", later),
            AuthOutcome::NotConfigured
        );
    }

    #[test]
    fn success_resets_failures() {
        let g = AuthGuard::new();
        let h = perm(&hash_password("pw-123456").unwrap());
        let t = Instant::now();
        g.check_at("v", &h, "x", t);
        g.check_at("v", &h, "x", t);
        assert_eq!(g.check_at("v", &h, "pw-123456", t), OK_PERM);
        assert_eq!(
            g.check_at("v", &h, "x", t),
            AuthOutcome::Denied { attempts_left: 4 }
        );
    }

    #[test]
    fn many_new_devices_guessing_are_stopped_together() {
        let g = AuthGuard::new();
        let h = Credentials {
            temp: Some("abcd2345".into()),
            ..Default::default()
        };
        let ok = AuthOutcome::Ok {
            kind: PasswordKind::Temporary,
        };
        let t = Instant::now();
        assert_eq!(g.check_at("conhecido", &h, "abcd2345", t), ok);
        for i in 0..MAX_FAILURES_ALL {
            let r = g.check_at(&format!("novo-{i}"), &h, "errada", t);
            assert_eq!(r, AuthOutcome::Denied { attempts_left: 4 }, "{i}");
        }
        // Another new ID does not get a try, not even with the right password.
        let blocked = AuthOutcome::Blocked {
            remaining: BLOCK_FOR,
        };
        assert_eq!(g.check_at("mais-um", &h, "abcd2345", t), blocked);
        // Who got in before still does, and everyone does after the pause.
        assert_eq!(g.check_at("conhecido", &h, "abcd2345", t), ok);
        let later = t + BLOCK_FOR + Duration::from_secs(1);
        assert_eq!(g.check_at("mais-um", &h, "abcd2345", later), ok);
    }

    #[test]
    fn easy_permanent_passwords_are_refused() {
        for bad in [
            "curta1",
            "12345678",
            "2026-12-29",
            "senhasenha",
            "Senha123",
            "breakdesk2026!",
            "aaaa1111",
            " espaco1x",
        ] {
            assert!(weak_password(bad).is_some(), "{bad}");
        }
        for good in ["cavalo bateria grampo", "Tr0vão-azul", "k7m2xq9p"] {
            assert_eq!(weak_password(good), None, "{good}");
        }
    }
}
