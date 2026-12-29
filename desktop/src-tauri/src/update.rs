//! Automatic update. The service installs it without asking; without the service, Windows asks for
//! an administrator, as before.

use std::io::{Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::time::Duration;

use breakdesk_core::settings::Store;
use serde_json::json;
use tauri::{ipc::Channel, AppHandle, Manager, State};
use tauri_plugin_updater::{Update, UpdaterExt};

use crate::{err, AppState, CmdResult};

#[derive(Default)]
pub struct Updates {
    found: tokio::sync::Mutex<Option<Update>>,
    installer: tokio::sync::Mutex<Vec<u8>>,
}

#[tauri::command]
pub async fn update_check(
    app: AppHandle,
    updates: State<'_, Updates>,
) -> CmdResult<Option<serde_json::Value>> {
    let found = app.updater().map_err(err)?.check().await.map_err(err)?;
    let info = found
        .as_ref()
        .map(|u| json!({"version": u.version, "notes": u.body}));
    *updates.found.lock().await = found;
    Ok(info)
}

/// Downloads and checks the signature. Reports the progress from 0 to 1.
#[tauri::command]
pub async fn update_download(updates: State<'_, Updates>, progress: Channel<f64>) -> CmdResult<()> {
    let found = updates.found.lock().await;
    let update = found.as_ref().ok_or("nenhuma atualização encontrada")?;
    let mut got = 0;
    let bytes = update
        .download(
            |chunk, total| {
                got += chunk;
                if let Some(total) = total.filter(|t| *t > 0) {
                    let _ = progress.send((got as f64 / total as f64).min(1.0));
                }
            },
            || {},
        )
        .await
        .map_err(err)?;
    *updates.installer.lock().await = bytes;
    Ok(())
}

/// Version that must open in the tray, because the one it replaced was there.
const HIDDEN_BY: &str = "updateHidden";

/// Called once when the app opens.
pub fn opens_hidden(store: &Store) -> bool {
    let mut s = store.load_settings();
    let Some(version) = s.extra.remove(HIDDEN_BY) else {
        return false;
    };
    if let Err(e) = store.save_settings(&s) {
        tracing::warn!("settings: {e:#}");
    }
    version == breakdesk_core::APP_VERSION
}

fn remember_hidden(app: &AppHandle, version: &str) {
    let visible = app
        .get_webview_window("main")
        .is_some_and(|w| w.is_visible().unwrap_or(true));
    if visible {
        return;
    }
    let store = &app.state::<AppState>().store;
    let mut s = store.load_settings();
    s.extra.insert(HIDDEN_BY.into(), json!(version));
    if let Err(e) = store.save_settings(&s) {
        tracing::warn!("settings: {e:#}");
    }
}

/// The update restarts the server too, when this computer has it: are others using it now?
fn server_in_use() -> bool {
    let installed = std::env::current_exe()
        .ok()
        .and_then(|exe| Some(exe.parent()?.join("Servidor").join("iniciar.mjs").exists()));
    installed == Some(true) && sessions_at(([127, 0, 0, 1], 8080).into()).is_some_and(|n| n > 0)
}

fn sessions_at(server: SocketAddr) -> Option<u64> {
    let limit = Duration::from_secs(3);
    let mut c = TcpStream::connect_timeout(&server, limit).ok()?;
    c.set_read_timeout(Some(limit)).ok()?;
    c.write_all(b"GET /local/sessions HTTP/1.0\r\nHost: localhost\r\n\r\n")
        .ok()?;
    let mut answer = String::new();
    c.take(16 * 1024).read_to_string(&mut answer).ok()?;
    let (_, body) = answer.split_once("\r\n\r\n")?;
    serde_json::from_str::<serde_json::Value>(body).ok()?["sessions"].as_u64()
}

/// Returns once the installation is under way; the installer closes this program. With `auto`,
/// nobody asked for it: `false` if this is not the time, and never a Windows prompt.
#[tauri::command]
pub async fn update_install(
    app: AppHandle,
    updates: State<'_, Updates>,
    auto: bool,
) -> CmdResult<bool> {
    if auto
        && tokio::task::spawn_blocking(server_in_use)
            .await
            .map_err(err)?
    {
        return Ok(false);
    }
    let found = updates.found.lock().await;
    let update = found.as_ref().ok_or("nenhuma atualização encontrada")?;
    let installer = updates.installer.lock().await;
    #[cfg(windows)]
    {
        remember_hidden(&app, &update.version);
        let (bytes, signature) = (installer.clone(), update.signature.clone());
        let r = tokio::task::spawn_blocking(move || {
            breakdesk_core::win::service::update(&bytes, &signature)
        })
        .await
        .map_err(err)?;
        match r {
            Ok(()) => return Ok(true),
            Err(e) => tracing::info!("update without the service: {e:#}"),
        }
    }
    if auto {
        return Err("precisa do serviço do BreakDesk".into());
    }
    remember_hidden(&app, &update.version);
    update.install(installer.as_slice()).map_err(err)?;
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::TcpListener;

    fn answer(text: &'static str) -> Option<u64> {
        let l = TcpListener::bind("127.0.0.1:0").unwrap();
        let at = l.local_addr().unwrap();
        let t = std::thread::spawn(move || {
            let (mut c, _) = l.accept().unwrap();
            let mut buf = [0; 512];
            let n = c.read(&mut buf).unwrap();
            assert!(buf[..n].starts_with(b"GET /local/sessions HTTP/1.0\r\n"));
            c.write_all(text.as_bytes()).unwrap();
        });
        let r = sessions_at(at);
        t.join().unwrap();
        r
    }

    #[test]
    fn asks_the_server_for_its_sessions() {
        let ok = "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\n\r\n{\"sessions\":2}";
        assert_eq!(answer(ok), Some(2));
        // An older server.
        let old = "HTTP/1.1 404 Not Found\r\n\r\n{\"error\":\"NOT_FOUND\"}";
        assert_eq!(answer(old), None);
    }

    #[test]
    fn stays_in_the_tray_only_after_that_update() {
        let dir = std::env::temp_dir().join(format!("breakdesk-update-{}", std::process::id()));
        let store = Store::new(&dir).unwrap();
        assert!(!opens_hidden(&store));
        for (version, hidden) in [(breakdesk_core::APP_VERSION, true), ("0.0.1", false)] {
            let mut s = store.load_settings();
            s.extra.insert(HIDDEN_BY.into(), json!(version));
            store.save_settings(&s).unwrap();
            assert_eq!(opens_hidden(&store), hidden);
            assert!(!opens_hidden(&store), "só uma vez");
        }
        let _ = std::fs::remove_dir_all(dir);
    }
}
