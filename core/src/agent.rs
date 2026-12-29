//! Host without an interface: registers with the server, keeps the signaling connection open and
//! accepts requests in password mode. The viewer still has to authenticate end-to-end over the
//! encrypted channel. Used by `breakdesk-hostd` and by the Windows service at the login screen.

use anyhow::{anyhow, bail, Context, Result};
use futures_util::{SinkExt, StreamExt};
use parking_lot::Mutex;
use serde_json::{json, Value};
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::{mpsc, watch};
use tokio_tungstenite::tungstenite::Message;

use crate::auth::{AccessKeys, AuthGuard};
use crate::host::{ChatMessage, HostConfig, HostEvents, HostSession, HostState, TransferEvent};
use crate::identity::{self, Identity};
use crate::input::InputHandle;
use crate::local_control::SystemControls;
use crate::protocol::{
    ComebackAfter, IceCandidate, IceServer, Permissions, QualityPreset, SessionMode, SignalData,
};
use crate::settings::Store;

/// Outbound WS messages produced by the host engine.
struct WsEvents {
    tx: mpsc::UnboundedSender<Value>,
    identity: Arc<Identity>,
}

impl HostEvents for WsEvents {
    fn on_offer(&self, session_id: &str, sdp: &str, restart: bool) {
        let sig = self
            .identity
            .sign(&identity::sdp_message(session_id, "offer", sdp));
        let data = SignalData::Offer {
            sdp: sdp.to_string(),
            sig,
            restart,
        };
        let _ = self
            .tx
            .send(json!({"type":"signal","sessionId":session_id,"data":data}));
    }
    fn on_ice(&self, session_id: &str, candidate: IceCandidate) {
        let _ = self.tx.send(
            json!({"type":"signal","sessionId":session_id,"data":SignalData::Ice{candidate}}),
        );
    }
    fn on_state(&self, session_id: &str, state: HostState, detail: Option<String>) {
        tracing::info!(session = session_id, ?state, ?detail, "host state");
    }
    fn on_chat(&self, session_id: &str, _msg: ChatMessage) {
        // Never the text: logs outlive the conversation.
        tracing::info!(session = session_id, "chat from viewer");
    }
    fn on_transfer(&self, session_id: &str, ev: TransferEvent) {
        if !matches!(ev.state, crate::host::TransferState::Active) {
            tracing::info!(
                session = session_id,
                "transfer {:?} {:?} {}/{}",
                ev.direction,
                ev.state,
                ev.bytes,
                ev.total
            );
        }
    }
    fn on_auth(&self, session_id: &str, ok: bool, viewer_id: &str, method: Option<&str>) {
        tracing::info!(
            session = session_id,
            viewer = viewer_id,
            ok,
            method,
            "password auth"
        );
        let _ = self.tx.send(json!({
            "type":"audit","sessionId":session_id,
            "event": if ok {"auth_ok"} else {"auth_failed"},
            "detail": {"viewerId": viewer_id, "method": method}
        }));
        if ok {
            let _ = self
                .tx
                .send(json!({"type":"_authorized","viewerId":viewer_id}));
        }
    }
    fn on_ended(&self, session_id: &str, reason: &str) {
        let _ = self
            .tx
            .send(json!({"type":"end","sessionId":session_id,"reason":reason}));
    }
}

struct Active {
    session: HostSession,
    peer_public_key: String,
}

/// Told which viewer proved a password; returns the ticket for it to come back with.
pub type OnAuthorized = Arc<dyn Fn(&str) -> Option<String> + Send + Sync>;

pub struct AgentConfig {
    /// Server base URL (http(s)://host:port).
    pub server: String,
    /// Look for the same server on the local network too (it may announce a public address that
    /// is not reachable from inside the network).
    pub discover: bool,
    pub identity: Arc<Identity>,
    pub store: Arc<Store>,
    pub access: Arc<AccessKeys>,
    pub name: String,
    /// Only these viewer IDs may use a password (empty: any).
    pub allowed_device_ids: Vec<String>,
    pub permissions: Permissions,
    pub receive_dir: PathBuf,
    pub fps: u32,
    pub force_relay: bool,
    pub login_screen: bool,
    pub on_authorized: Option<OnAuthorized>,
}

pub struct Agent {
    cfg: AgentConfig,
    http: reqwest::Client,
    guard: Arc<AuthGuard>,
    input: InputHandle,
    base: Mutex<String>,
}

impl Agent {
    pub fn new(cfg: AgentConfig) -> Result<Self> {
        Ok(Self {
            http: reqwest::Client::builder()
                .timeout(Duration::from_secs(15))
                .build()?,
            guard: Arc::new(AuthGuard::new()),
            input: InputHandle::spawn(),
            base: Mutex::new(cfg.server.trim_end_matches('/').to_string()),
            cfg,
        })
    }

    fn base(&self) -> String {
        self.base.lock().clone()
    }

    /// Same choice as the app: the configured server through the local network when it is here.
    async fn locate(&self) {
        if !self.cfg.discover {
            return;
        }
        let configured = self.cfg.server.trim_end_matches('/').to_string();
        let found =
            tokio::task::spawn_blocking(|| crate::discovery::find(Duration::from_millis(1500)))
                .await
                .ok()
                .and_then(Result::ok)
                .unwrap_or_default();
        let here = found
            .into_iter()
            .find(|s| s.public_url.as_deref() == Some(&configured))
            .map(|s| s.url);
        *self.base.lock() = here.unwrap_or(configured);
    }

    async fn post(&self, path: &str, body: Value) -> Result<Value> {
        let r = self
            .http
            .post(format!("{}/api/v1{path}", self.base()))
            .json(&body)
            .send()
            .await?;
        let status = r.status();
        let v: Value = r.json().await.unwrap_or(Value::Null);
        if !status.is_success() {
            bail!("{path}: HTTP {status}: {v}");
        }
        Ok(v)
    }

    async fn register(&self) -> Result<String> {
        let v = self
            .post(
                "/devices/register",
                json!({
                    "publicKey": self.cfg.identity.public_key_b64(),
                    "name": self.cfg.name,
                    "os": crate::os_name(),
                    "osUser": crate::os_user(),
                    "appVersion": format!("hostd-{}", crate::APP_VERSION),
                }),
            )
            .await?;
        v["deviceId"]
            .as_str()
            .map(str::to_string)
            .ok_or_else(|| anyhow!("register: no deviceId"))
    }

    async fn token(&self, device_id: &str) -> Result<String> {
        let ch = self
            .post("/auth/device/challenge", json!({"deviceId": device_id}))
            .await?;
        let nonce = ch["nonce"].as_str().context("nonce")?;
        let sig = self
            .cfg
            .identity
            .sign(&identity::auth_message(nonce, device_id));
        let t = self
            .post(
                "/auth/device/token",
                json!({"challengeId": ch["challengeId"], "deviceId": device_id, "signature": sig}),
            )
            .await?;
        t["token"]
            .as_str()
            .map(str::to_string)
            .ok_or_else(|| anyhow!("no token"))
    }

    /// Runs until `stop` says why (the reason reaches the viewer).
    pub async fn run(self, mut stop: watch::Receiver<Option<&'static str>>) -> Result<()> {
        let mut active: Option<(String, Active)> = None;
        let reason = tokio::select! {
            r = self.serve(&mut active) => return r,
            Ok(r) = stop.wait_for(|r| r.is_some()) => r.unwrap_or("ended"),
        };
        if let Some((sid, a)) = active.take() {
            tracing::info!("stopping {sid}: {reason}");
            a.session.stop(reason).await;
        }
        Ok(())
    }

    async fn serve(&self, active: &mut Option<(String, Active)>) -> Result<()> {
        let mut backoff = Duration::from_secs(1);
        let device_id = loop {
            self.locate().await;
            match self.register().await {
                Ok(id) => break id,
                Err(e) => {
                    tracing::warn!("register failed: {e:#}; retrying in {backoff:?}");
                    tokio::time::sleep(backoff).await;
                    backoff = (backoff * 2).min(Duration::from_secs(15));
                }
            }
        };
        println!("BREAKDESK_ID={device_id}");
        println!("BREAKDESK_FINGERPRINT={}", self.cfg.identity.fingerprint());
        let mut backoff = Duration::from_secs(1);
        loop {
            match self.connect_once(&device_id, active).await {
                Ok(()) => backoff = Duration::from_secs(1),
                Err(e) => tracing::warn!("signaling: {e:#}"),
            }
            tracing::info!("reconnecting in {backoff:?}");
            tokio::time::sleep(backoff).await;
            backoff = (backoff * 2).min(Duration::from_secs(15));
            self.locate().await;
        }
    }

    async fn connect_once(
        &self,
        device_id: &str,
        active: &mut Option<(String, Active)>,
    ) -> Result<()> {
        let token = self.token(device_id).await?;
        let base = self.base();
        let ws_base = if let Some(r) = base.strip_prefix("https://") {
            format!("wss://{r}")
        } else if let Some(r) = base.strip_prefix("http://") {
            format!("ws://{r}")
        } else {
            base.clone()
        };
        let (ws, _) =
            tokio_tungstenite::connect_async(format!("{ws_base}/ws?token={token}")).await?;
        let (mut sink, mut stream) = ws.split();
        let (tx, mut rx) = mpsc::unbounded_channel::<Value>();
        tracing::info!("signaling connected");
        let mut ping = tokio::time::interval(Duration::from_secs(20));
        loop {
            tokio::select! {
                out = rx.recv() => {
                    let Some(v) = out else { break };
                    if v["type"] == "_authorized" {
                        self.authorized(active, v["viewerId"].as_str().unwrap_or("")).await;
                        continue;
                    }
                    if v["type"] == "end" {
                        if let Some((sid, a)) = active.take() {
                            a.session.stop(v["reason"].as_str().unwrap_or("ended")).await;
                            tracing::info!("session {sid} ended by host engine");
                        }
                    }
                    sink.send(Message::Text(v.to_string().into())).await?;
                }
                _ = ping.tick() => {
                    sink.send(Message::Text(json!({"type":"ping","ts":crate::protocol::now_ms()}).to_string().into())).await?;
                }
                msg = stream.next() => {
                    let Some(msg) = msg else { break };
                    match msg? {
                        Message::Text(t) => {
                            let Ok(v) = serde_json::from_str::<Value>(&t) else { continue };
                            self.handle(v, &tx, active).await;
                        }
                        Message::Close(c) => {
                            tracing::warn!("server closed socket: {c:?}");
                            if c.as_ref().is_some_and(|c| u16::from(c.code) == 4001) {
                                bail!("replaced by another connection with the same device id");
                            }
                            break;
                        }
                        _ => {}
                    }
                }
            }
        }
        Ok(())
    }

    async fn authorized(&self, active: &Option<(String, Active)>, viewer: &str) {
        let (Some(f), Some((_, a))) = (&self.cfg.on_authorized, active) else {
            return;
        };
        if let Some(ticket) = f(viewer) {
            a.session
                .announce_comeback(ticket, ComebackAfter::Login)
                .await;
        }
    }

    async fn handle(
        &self,
        v: Value,
        tx: &mpsc::UnboundedSender<Value>,
        active: &mut Option<(String, Active)>,
    ) {
        let typ = v["type"].as_str().unwrap_or("");
        let sid = v["sessionId"].as_str().unwrap_or("").to_string();
        match typ {
            "welcome" => tracing::info!("welcome as {}", v["deviceId"]),
            "active_sessions" => {
                for s in v["sessions"].as_array().cloned().unwrap_or_default() {
                    let id = s["sessionId"].as_str().unwrap_or("");
                    let ours = active.as_ref().is_some_and(|(a, _)| a == id);
                    if !ours {
                        let _ =
                            tx.send(json!({"type":"end","sessionId":id,"reason":"host_restarted"}));
                    }
                }
            }
            "incoming" => {
                let viewer = v["viewer"]["deviceId"].as_str().unwrap_or("").to_string();
                let creds = self.cfg.access.credentials_for(&viewer);
                let list = &self.cfg.allowed_device_ids;
                let listed = list.is_empty() || list.contains(&viewer);
                let not_allowed = creds.is_empty() || !(listed || creds.comeback_hash.is_some());
                let reason = if not_allowed {
                    Some("not_allowed")
                } else if self.guard.blocked_remaining(&viewer).is_some() {
                    Some("blocked")
                } else if active.is_some() {
                    Some("busy")
                } else {
                    None
                };
                self.cfg.store.audit(
                    "incoming",
                    Some(&sid),
                    Some(&viewer),
                    json!({"mode": "password", "rejected": reason}),
                );
                if let Some(r) = reason {
                    tracing::info!("rejecting {sid} from {viewer}: {r}");
                    let _ = tx.send(json!({"type":"reject","sessionId":sid,"reason":r}));
                } else {
                    let _ = tx.send(json!({"type":"accept","sessionId":sid,"mode":"password","permissions":self.cfg.permissions}));
                }
            }
            "session_started" => {
                if v["role"] != "host" {
                    return;
                }
                if active.as_ref().is_some_and(|(a, _)| a == &sid) {
                    return; // resumed after a reconnect
                }
                if let Some((old, a)) = active.take() {
                    a.session.stop("replaced").await;
                    let _ = tx.send(json!({"type":"end","sessionId":old,"reason":"replaced"}));
                }
                let ice: Vec<IceServer> =
                    serde_json::from_value(v["iceServers"].clone()).unwrap_or_default();
                let perms: Permissions =
                    serde_json::from_value(v["permissions"].clone()).unwrap_or_default();
                let peer = &v["peer"];
                let cfg = HostConfig {
                    session_id: sid.clone(),
                    mode: SessionMode::Password,
                    ice_servers: ice,
                    permissions: perms,
                    viewer_id: peer["deviceId"].as_str().unwrap_or("").into(),
                    viewer_name: peer["name"].as_str().unwrap_or("").into(),
                    host_name: self.cfg.name.clone(),
                    os: crate::os_name(),
                    access: self.cfg.access.clone(),
                    allow_click: false,
                    allowed_device_ids: self.cfg.allowed_device_ids.clone(),
                    auth_guard: self.guard.clone(),
                    receive_dir: self.cfg.receive_dir.clone(),
                    quality: QualityPreset::Auto,
                    fps: self.cfg.fps,
                    force_relay: self.cfg.force_relay,
                    store: Some(self.cfg.store.clone()),
                    input: self.input.clone(),
                    controls: Arc::new(SystemControls),
                    login_screen: self.cfg.login_screen,
                };
                let events = Arc::new(WsEvents {
                    tx: tx.clone(),
                    identity: self.cfg.identity.clone(),
                });
                let session = HostSession::start(cfg, events);
                tracing::info!("session {sid} started with viewer {}", peer["deviceId"]);
                *active = Some((
                    sid,
                    Active {
                        session,
                        peer_public_key: peer["publicKey"].as_str().unwrap_or("").to_string(),
                    },
                ));
            }
            "signal" => {
                let Some((asid, a)) = active.as_ref() else {
                    return;
                };
                if asid != &sid {
                    return;
                }
                let data: SignalData = match serde_json::from_value(v["data"].clone()) {
                    Ok(d) => d,
                    Err(e) => return tracing::warn!("bad signal: {e}"),
                };
                if let SignalData::Answer { sdp, sig } = &data {
                    let msg = identity::sdp_message(&sid, "answer", sdp);
                    if !identity::verify(&a.peer_public_key, &msg, sig) {
                        tracing::error!("answer signature invalid — possible MITM; ending session");
                        let (_, a) = active.take().unwrap();
                        a.session.stop("bad_signature").await;
                        let _ =
                            tx.send(json!({"type":"end","sessionId":sid,"reason":"bad_signature"}));
                        return;
                    }
                }
                if let Err(e) = a.session.signal(data).await {
                    tracing::warn!("signal: {e:#}");
                }
            }
            "session_ended" => {
                if active.as_ref().is_some_and(|(a, _)| a == &sid) {
                    let (_, a) = active.take().unwrap();
                    a.session
                        .stop(v["reason"].as_str().unwrap_or("ended"))
                        .await;
                    tracing::info!("session {sid} ended: {}", v["reason"]);
                }
            }
            "peer_status" => tracing::info!("peer online={} for {sid}", v["online"]),
            "error" => tracing::warn!("server error: {} {}", v["code"], v["message"]),
            "pong" => {}
            other => tracing::debug!("unhandled message {other}"),
        }
    }
}
