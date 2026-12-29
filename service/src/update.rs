//! Which installers the service accepts: signed with the BreakDesk key, and only a newer version
//! (an old signed installer must not bring an old flaw back).

use anyhow::{ensure, Context, Result};
use base64::{engine::general_purpose::STANDARD as B64, Engine};
use minisign_verify::{PublicKey, Signature};

/// The same key as the app's.
pub fn public_key() -> Result<String> {
    let conf: serde_json::Value =
        serde_json::from_str(include_str!("../../desktop/src-tauri/tauri.conf.json"))?;
    Ok(conf["plugins"]["updater"]["pubkey"]
        .as_str()
        .context("sem chave pública")?
        .into())
}

fn text(b64: &str) -> Result<String> {
    Ok(String::from_utf8(B64.decode(b64.trim())?)?)
}

fn number(v: &str) -> Option<[u32; 3]> {
    let mut n = v.split('.').map(|p| p.parse().ok());
    let v = [n.next()??, n.next()??, n.next()??];
    n.next().is_none().then_some(v)
}

/// Returns the version of the installer.
pub fn check(installer: &[u8], signature: &str, key: &str, current: &str) -> Result<String> {
    let key = PublicKey::decode(&text(key)?)?;
    let sig = Signature::decode(&text(signature)?)?;
    key.verify(installer, &sig, false)
        .context("assinatura inválida")?;
    // Covered by the signature too.
    let version = sig
        .trusted_comment()
        .split('\t')
        .find_map(|p| p.strip_prefix("file:BreakDesk-Setup-"))
        .and_then(|p| p.strip_suffix(".exe"))
        .context("não é um instalador do BreakDesk")?;
    let (new, now) = (number(version), number(current));
    ensure!(
        new.is_some() && new > now,
        "a versão {version} não é mais nova que a {current}"
    );
    Ok(version.into())
}

#[cfg(test)]
mod tests {
    use super::*;

    const KEY: &str = include_str!("../tests/chave-de-teste.pub");
    const SIG: &str = include_str!("../tests/BreakDesk-Setup-9.1.0.exe.sig");
    const FILE: &[u8] = b"instalador de teste";

    #[test]
    fn accepts_only_signed_and_newer() {
        assert_eq!(check(FILE, SIG, KEY, "9.0.9").unwrap(), "9.1.0");
        assert_eq!(check(FILE, SIG, KEY, "0.10.0").unwrap(), "9.1.0");
        for current in ["9.1.0", "9.2.0", "10.0.0"] {
            assert!(check(FILE, SIG, KEY, current).is_err());
        }
        assert!(check(b"outro arquivo", SIG, KEY, "0.1.0").is_err());
        assert!(
            check(FILE, SIG, &public_key().unwrap(), "0.1.0").is_err(),
            "outra chave"
        );
        assert!(check(FILE, "", KEY, "0.1.0").is_err());
    }
}
