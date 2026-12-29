//! App side of the BreakDesk service for Windows (`service/`). Without it everything here does
//! nothing: the app works as before, minus the protected screens and the restart.

use breakdesk_core::local_control::{LocalControls, SystemControls};
use breakdesk_core::usage::{Track, UsageReport};
use serde_json::json;
use tauri::{AppHandle, State};

use crate::AppState;

#[cfg(windows)]
mod imp {
    use super::*;
    use breakdesk_core::ipc::{ServiceMsg, Unattended};
    use breakdesk_core::settings::ApprovalMode;
    use breakdesk_core::win::service::call;
    use tauri::Manager;
    use tauri_plugin_autostart::ManagerExt;

    /// Already turned on once: from then on the owner's choice in the settings is respected.
    const AUTOSTART_DONE: &str = "autostartApplied";

    pub fn start(app: &AppHandle) {
        let state = app.state::<AppState>();
        if call(ServiceMsg::Status).is_err() {
            return;
        }
        let mut s = state.store.load_settings();
        if !s.extra.contains_key(AUTOSTART_DONE) {
            match app.autolaunch().enable() {
                Ok(()) => {
                    s.launch_on_startup = true;
                    s.extra.insert(AUTOSTART_DONE.into(), json!(true));
                    if let Err(e) = state.store.save_settings(&s) {
                        tracing::warn!("settings: {e:#}");
                    }
                }
                Err(e) => tracing::warn!("autostart: {e}"),
            }
        }
        configure(&state);
    }

    pub fn configure(state: &AppState) {
        let s = state.store.load_settings();
        let by_password =
            s.access.approval_mode != ApprovalMode::Click && s.access.password_use.permanent();
        let name = s.device_name.trim();
        let u = Unattended {
            key: state.identity.export(),
            server_url: s.server_url,
            name: if name.is_empty() {
                breakdesk_core::hostname()
            } else {
                name.into()
            },
            permanent_hash: state
                .store
                .load_secrets()
                .permanent_hash
                .filter(|_| by_password),
            allowed_device_ids: s.access.allowed_device_ids,
            force_relay: s.force_relay,
            fps: s.fps,
        };
        if let Err(e) = call(ServiceMsg::Configure(u)) {
            tracing::info!("service: {e:#}");
        }
    }

    pub fn refresh_comeback(state: &AppState) {
        if let Ok(r) = call(ServiceMsg::Comeback) {
            state.access.set_comeback(r.comeback);
        }
    }

    pub fn tracking() -> Option<Recording> {
        let r = call(ServiceMsg::Status).ok()?;
        Some(Recording {
            usage: r.tracking,
            sites: r.sites,
        })
    }

    pub fn forget_comeback(state: &AppState) {
        state.access.set_comeback(None);
        let _ = call(ServiceMsg::ForgetComeback);
    }
}

#[cfg(not(windows))]
mod imp {
    use super::*;

    pub fn start(_: &AppHandle) {}
    pub fn configure(_: &AppState) {}
    pub fn refresh_comeback(_: &AppState) {}
    pub fn forget_comeback(_: &AppState) {}
    pub fn tracking() -> Option<Recording> {
        None
    }
}

pub use imp::{configure, forget_comeback, start};

/// `viewer`: ID of the technician who may come back without a new approval (they asked for the
/// restart). `restarting`: Windows is about to go down, no new sessions.
#[tauri::command]
pub fn comeback_status(state: State<'_, AppState>) -> serde_json::Value {
    let restarting = breakdesk_core::local_control::restarting();
    if !restarting {
        imp::refresh_comeback(&state);
    }
    json!({
        "viewer": state.access.comeback_viewer().filter(|_| !restarting),
        "restarting": restarting,
    })
}

/// What is being recorded in this computer.
#[derive(serde::Serialize)]
pub struct Recording {
    usage: bool,
    sites: bool,
}

/// `None` without the service.
#[tauri::command]
pub async fn usage_tracking() -> Option<Recording> {
    tokio::task::spawn_blocking(imp::tracking)
        .await
        .ok()
        .flatten()
}

#[tauri::command]
pub async fn usage_report(until: Option<String>) -> Result<UsageReport, String> {
    tokio::task::spawn_blocking(move || SystemControls.usage(until))
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| format!("{e:#}"))
}

#[tauri::command]
pub async fn usage_track(state: State<'_, AppState>, sites: bool, on: bool) -> Result<(), String> {
    let what = if sites {
        Track::Sites(on)
    } else {
        Track::Usage(on)
    };
    tokio::task::spawn_blocking(move || SystemControls.track(what))
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| format!("{e:#}"))?;
    let detail = json!({ "on": on });
    let event = if sites {
        "site_tracking"
    } else {
        "usage_tracking"
    };
    state.store.audit(event, None, None, detail);
    Ok(())
}

/// Sites this computer does not open. Here they are only shown: changing them takes a session with
/// the permanent password, or whoever is blocked would unblock themselves.
#[tauri::command]
pub async fn blocked_sites() -> Result<Vec<String>, String> {
    tokio::task::spawn_blocking(|| SystemControls.block_sites(vec![], vec![]))
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| format!("{e:#}"))
}
