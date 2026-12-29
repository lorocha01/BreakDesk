//! Automatic update. The service installs it without asking; without the service, Windows asks for
//! an administrator, as before.

use serde_json::json;
use tauri::{ipc::Channel, AppHandle, State};
use tauri_plugin_updater::{Update, UpdaterExt};

use crate::{err, CmdResult};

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

/// Returns once the installation is under way; the installer closes this program.
#[tauri::command]
pub async fn update_install(updates: State<'_, Updates>) -> CmdResult<()> {
    let found = updates.found.lock().await;
    let update = found.as_ref().ok_or("nenhuma atualização encontrada")?;
    let installer = updates.installer.lock().await;
    #[cfg(windows)]
    {
        let (bytes, signature) = (installer.clone(), update.signature.clone());
        let r = tokio::task::spawn_blocking(move || {
            breakdesk_core::win::service::update(&bytes, &signature)
        })
        .await
        .map_err(err)?;
        match r {
            Ok(()) => return Ok(()),
            Err(e) => tracing::info!("update without the service: {e:#}"),
        }
    }
    update.install(installer.as_slice()).map_err(err)
}
