//! Host side of a remote session: WebRTC offerer streaming H.264 and receiving input/files.
//! See PROTOCOL.md §4.

mod files;
pub mod stream;

use anyhow::{anyhow, Result};
use bytes::Bytes;
use parking_lot::Mutex;
use serde::Serialize;
use serde_json::json;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use webrtc::api::interceptor_registry::register_default_interceptors;
use webrtc::api::media_engine::{MediaEngine, MIME_TYPE_H264};
use webrtc::api::APIBuilder;
use webrtc::data_channel::data_channel_init::RTCDataChannelInit;
use webrtc::data_channel::data_channel_message::DataChannelMessage;
use webrtc::data_channel::RTCDataChannel;
use webrtc::ice_transport::ice_candidate::{RTCIceCandidate, RTCIceCandidateInit};
use webrtc::ice_transport::ice_connection_state::RTCIceConnectionState;
use webrtc::ice_transport::ice_server::RTCIceServer;
use webrtc::interceptor::registry::Registry;
use webrtc::media::Sample;
use webrtc::peer_connection::configuration::RTCConfiguration;
use webrtc::peer_connection::offer_answer_options::RTCOfferOptions;
use webrtc::peer_connection::policy::ice_transport_policy::RTCIceTransportPolicy;
use webrtc::peer_connection::sdp::session_description::RTCSessionDescription;
use webrtc::peer_connection::signaling_state::RTCSignalingState;
use webrtc::peer_connection::RTCPeerConnection;
use webrtc::rtcp::payload_feedbacks::full_intra_request::FullIntraRequest;
use webrtc::rtcp::payload_feedbacks::picture_loss_indication::PictureLossIndication;
use webrtc::rtp_transceiver::rtp_codec::{
    RTCRtpCodecCapability, RTCRtpCodecParameters, RTPCodecType,
};
use webrtc::rtp_transceiver::RTCPFeedback;
use webrtc::track::track_local::track_local_static_sample::TrackLocalStaticSample;
use webrtc::track::track_local::TrackLocal;

use crate::auth::{AccessKeys, AuthGuard, AuthOutcome, Credentials, PasswordKind};
use crate::input::{InputCmd, InputHandle};
use crate::ipc::Comeback;
use crate::local_control::{BlockGuard, LocalControls};
use crate::protocol::{
    now_ms, random_id, ComebackAfter, ControlIn, ControlOut, DisplayInfo, IceCandidate, IceServer,
    Permissions, QualityPreset, RestartSupport, SessionMode, SignalData, VolumeInfo,
};
use crate::settings::Store;
use crate::usage::Track;
use files::{FilesMsg, FilesState};
use stream::{EncodedSample, StreamEvent, StreamShared};

pub const H264_FMTP: &str =
    "level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42e01f";
const RECONNECT_GIVE_UP: Duration = Duration::from_secs(60);

/// How long a `password` session may wait for a password (or the owner's click).
pub const AUTH_TIMEOUT: Duration = Duration::from_secs(180);

#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum HostState {
    Connecting,
    AwaitingAuth,
    Streaming,
    Reconnecting,
    Closed,
}

#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Direction {
    Upload,
    Download,
}

#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum TransferState {
    Active,
    Done,
    Cancelled,
    Error,
}

#[derive(Debug, Clone, Serialize)]
pub struct TransferEvent {
    pub id: u32,
    pub direction: Direction,
    pub name: String,
    pub bytes: u64,
    pub total: u64,
    pub state: TransferState,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct ChatMessage {
    pub id: String,
    pub text: String,
    pub ts: i64,
}

/// Sink for everything the host engine needs to tell the outside world.
/// The Tauri shell maps these to `host://*` events; the headless agent to WS signaling.
pub trait HostEvents: Send + Sync + 'static {
    /// Unsigned SDP offer; the receiver signs it and relays `signal {kind:'offer'}`.
    fn on_offer(&self, session_id: &str, sdp: &str, restart: bool);
    fn on_ice(&self, session_id: &str, candidate: IceCandidate);
    fn on_state(&self, session_id: &str, state: HostState, detail: Option<String>);
    fn on_chat(&self, session_id: &str, msg: ChatMessage);
    fn on_transfer(&self, session_id: &str, ev: TransferEvent);
    /// `method`: `"temporary"`, `"permanent"`, `"comeback"` (password kinds) or `"click"` when `ok`.
    fn on_auth(&self, session_id: &str, ok: bool, viewer_id: &str, method: Option<&str>);
    /// The viewer blocked (or something unblocked) the physical mouse and keyboard.
    fn on_input_blocked(&self, _session_id: &str, _blocked: bool) {}
    /// The engine ended the session by itself (auth lockout, connection lost, …).
    fn on_ended(&self, session_id: &str, reason: &str);
}

pub struct HostConfig {
    pub session_id: String,
    pub mode: SessionMode,
    pub ice_servers: Vec<IceServer>,
    pub permissions: Permissions,
    pub viewer_id: String,
    pub viewer_name: String,
    pub host_name: String,
    pub os: String,
    /// Passwords accepted in `password` mode (read live, so a renewal applies at once).
    pub access: Arc<AccessKeys>,
    /// In `password` mode, the owner may also approve on screen (`approve`).
    pub allow_click: bool,
    /// If non-empty, only these viewer ids may authenticate with a password.
    pub allowed_device_ids: Vec<String>,
    pub auth_guard: Arc<AuthGuard>,
    pub receive_dir: PathBuf,
    pub quality: QualityPreset,
    pub fps: u32,
    /// Only relay (TURN) candidates: hides this computer's IP from the viewer and works
    /// where only the relay is reachable (e.g. TURN over TLS on port 443).
    pub force_relay: bool,
    pub store: Option<Arc<Store>>,
    pub input: InputHandle,
    pub controls: Arc<dyn LocalControls>,
    /// Nobody is logged on to this computer (told to the viewer).
    pub login_screen: bool,
}

/// Block of the physical mouse and keyboard in this session.
#[derive(Default)]
struct BlockState {
    guard: Option<BlockGuard>,
    /// The local user unblocked with the shortcut: the viewer cannot block again.
    refused: bool,
}

struct PcState {
    pc: Arc<RTCPeerConnection>,
    gen: u64,
    remote_set: bool,
    pending_remote_ice: Vec<RTCIceCandidateInit>,
    /// Local candidates gathered before the offer was handed out.
    outbox: Arc<Mutex<(bool, Vec<IceCandidate>)>>,
}

pub(crate) struct Inner {
    cfg: HostConfig,
    events: Arc<dyn HostEvents>,
    permissions: Mutex<Permissions>,
    /// Folders this session never touches (keys and passwords of BreakDesk).
    protected: crate::files::Protected,
    authorized: AtomicBool,
    /// Authorized by the owner on screen: survives a peer re-creation (viewer reload).
    approved_by_click: AtomicBool,
    /// The permanent password was proved: the time of use of this computer may be seen.
    sees_usage: AtomicBool,
    /// Already in the audit: the viewer asks again every minute.
    saw_usage: AtomicBool,
    closed: AtomicBool,
    generation: AtomicU64,
    pc: tokio::sync::Mutex<Option<PcState>>,
    track: Mutex<Option<Arc<TrackLocalStaticSample>>>,
    control: Mutex<Option<Arc<RTCDataChannel>>>,
    stream: Arc<StreamShared>,
    files_state: FilesState,
    last_restart: Mutex<Option<Instant>>,
    /// When the connection was lost (None while connected).
    lost_since: Mutex<Option<Instant>>,
    ever_connected: AtomicBool,
    created: Instant,
    block: tokio::sync::Mutex<BlockState>,
    /// The viewer changed a resolution: undo it when the session ends.
    display_changed: AtomicBool,
}

/// A running host session. Cheap to clone.
#[derive(Clone)]
pub struct HostSession {
    inner: Arc<Inner>,
}

fn h264_capability() -> RTCRtpCodecCapability {
    let fb = |t: &str, p: &str| RTCPFeedback {
        typ: t.into(),
        parameter: p.into(),
    };
    RTCRtpCodecCapability {
        mime_type: MIME_TYPE_H264.to_owned(),
        clock_rate: 90_000,
        channels: 0,
        sdp_fmtp_line: H264_FMTP.to_owned(),
        rtcp_feedback: vec![
            fb("goog-remb", ""),
            fb("ccm", "fir"),
            fb("nack", ""),
            fb("nack", "pli"),
            fb("transport-cc", ""),
        ],
    }
}

impl HostSession {
    /// Creates the session and its capture pipeline. Nothing is sent until the viewer's `ready`.
    pub fn start(cfg: HostConfig, events: Arc<dyn HostEvents>) -> Self {
        let stream = StreamShared::new(cfg.quality, cfg.fps);
        let authorized = cfg.mode == SessionMode::Attended;
        let inner = Arc::new(Inner {
            permissions: Mutex::new(cfg.permissions),
            protected: crate::files::Protected::of_this_computer(
                cfg.store.as_ref().map(|s| s.dir()),
            ),
            cfg,
            events,
            authorized: AtomicBool::new(authorized),
            approved_by_click: AtomicBool::new(false),
            sees_usage: AtomicBool::new(false),
            saw_usage: AtomicBool::new(false),
            closed: AtomicBool::new(false),
            generation: AtomicU64::new(0),
            pc: tokio::sync::Mutex::new(None),
            track: Mutex::new(None),
            control: Mutex::new(None),
            stream: stream.clone(),
            files_state: FilesState::default(),
            last_restart: Mutex::new(None),
            lost_since: Mutex::new(None),
            ever_connected: AtomicBool::new(false),
            created: Instant::now(),
            block: Default::default(),
            display_changed: AtomicBool::new(false),
        });

        // capture thread → sample writer
        let (tx, mut rx) = tokio::sync::mpsc::channel::<EncodedSample>(4);
        let (ev_tx, mut ev_rx) = tokio::sync::mpsc::unbounded_channel::<StreamEvent>();
        stream::spawn(stream, tx, ev_tx);
        let me = inner.clone();
        tokio::spawn(async move {
            while let Some(s) = rx.recv().await {
                let track = me.track.lock().clone();
                if let (Some(track), true) = (track, me.is_authorized()) {
                    let sample = Sample {
                        data: Bytes::from(s.data),
                        duration: s.duration,
                        ..Default::default()
                    };
                    let _ = track.write_sample(&sample).await;
                }
            }
        });
        let me = inner.clone();
        tokio::spawn(async move {
            while let Some(ev) = ev_rx.recv().await {
                match ev {
                    StreamEvent::MonitorChanged {
                        index,
                        width,
                        height,
                    } => {
                        if me.is_authorized() {
                            me.send_ctl(&ControlOut::MonitorChanged {
                                index,
                                width,
                                height,
                            })
                            .await;
                            me.send_controls(None).await;
                        }
                    }
                }
            }
        });
        // stats + watchdog
        let me = inner.clone();
        tokio::spawn(async move {
            let mut tick = tokio::time::interval(Duration::from_secs(2));
            loop {
                tick.tick().await;
                if me.is_closed() {
                    break;
                }
                if me.is_authorized() && me.stream.active.load(Ordering::Relaxed) {
                    let s = me.stream.stats.lock().clone();
                    if s.width > 0 {
                        me.send_ctl(&ControlOut::Stats {
                            fps: (s.fps * 10.0).round() / 10.0,
                            encode_ms: (s.encode_ms * 10.0).round() / 10.0,
                            bitrate_kbps: s.bitrate_kbps,
                            width: s.width,
                            height: s.height,
                            capture: s.capture.to_string(),
                            encoder: s.encoder,
                        })
                        .await;
                    }
                }
                let lost = *me.lost_since.lock();
                let give_up = match lost {
                    Some(t) => t.elapsed() > RECONNECT_GIVE_UP,
                    None => {
                        !me.ever_connected.load(Ordering::Relaxed)
                            && me.created.elapsed() > Duration::from_secs(120)
                    }
                };
                if give_up {
                    me.end_internal("connection_lost").await;
                    break;
                }
            }
        });
        if inner.cfg.mode == SessionMode::Password {
            // Nobody proved a password nor approved on screen: give up.
            let me = inner.clone();
            tokio::spawn(async move {
                tokio::time::sleep(AUTH_TIMEOUT).await;
                if !me.is_closed() && !me.is_authorized() {
                    me.audit("auth_timeout", json!({}));
                    me.end_internal("auth_timeout").await;
                }
            });
        }
        inner
            .events
            .on_state(&inner.cfg.session_id, HostState::Connecting, None);
        inner.audit(
            "session_started",
            json!({"mode": inner.cfg.mode, "viewerName": inner.cfg.viewer_name}),
        );
        Self { inner }
    }

    pub fn session_id(&self) -> &str {
        &self.inner.cfg.session_id
    }

    pub fn viewer_id(&self) -> &str {
        &self.inner.cfg.viewer_id
    }

    pub fn is_closed(&self) -> bool {
        self.inner.is_closed()
    }

    pub fn is_authorized(&self) -> bool {
        self.inner.is_authorized()
    }

    /// Handles a signal from the viewer (`ready`, `answer`, `ice`, `restart_request`).
    /// The caller must have verified the answer signature already.
    pub async fn signal(&self, data: SignalData) -> Result<()> {
        let inner = &self.inner;
        if inner.is_closed() {
            return Err(anyhow!("session closed"));
        }
        match data {
            SignalData::Ready => inner.clone().create_pc().await,
            SignalData::Answer { sdp, .. } => inner.apply_answer(sdp).await,
            SignalData::Ice { candidate } => inner.add_remote_ice(candidate).await,
            SignalData::RestartRequest => {
                inner.clone().restart_ice(true).await;
                Ok(())
            }
            SignalData::Offer { .. } => Err(anyhow!("host does not accept offers")),
        }
    }

    pub async fn send_chat(&self, text: &str) -> Result<ChatMessage> {
        if !self.inner.permissions.lock().chat {
            return Err(anyhow!("chat desativado nesta sessão"));
        }
        let msg = ChatMessage {
            id: random_id(),
            text: text.chars().take(4000).collect(),
            ts: now_ms(),
        };
        self.inner
            .send_ctl(&ControlOut::Chat {
                id: msg.id.clone(),
                text: msg.text.clone(),
                ts: msg.ts,
            })
            .await;
        Ok(msg)
    }

    /// Tells the viewer that the connection is about to drop and how to come back.
    pub async fn announce_comeback(&self, ticket: String, after: ComebackAfter) {
        if self.inner.is_authorized() {
            self.inner
                .send_ctl(&ControlOut::Comeback { ticket, after })
                .await;
        }
    }

    pub async fn set_permissions(&self, p: Permissions) {
        let inner = &self.inner;
        *inner.permissions.lock() = p;
        if !p.input {
            inner.cfg.input.send(InputCmd::ReleaseAll);
            inner.unblock_input("permission_removed").await;
        }
        if !p.files {
            inner.cancel_all_transfers().await;
        }
        inner.audit("permissions_changed", json!(p));
        if inner.is_authorized() {
            inner.send_ctl(&ControlOut::Perm { permissions: p }).await;
            inner.send_controls(None).await;
        }
    }

    /// The owner approved the connection on screen (password mode with `allow_click`).
    pub async fn approve(&self, permissions: Permissions) -> Result<()> {
        let inner = &self.inner;
        if inner.is_closed() {
            return Err(anyhow!("session closed"));
        }
        if inner.cfg.mode != SessionMode::Password || !inner.cfg.allow_click {
            return Err(anyhow!("aprovação na tela não permitida nesta sessão"));
        }
        if inner.is_authorized() {
            return Ok(());
        }
        *inner.permissions.lock() = permissions;
        inner.approved_by_click.store(true, Ordering::SeqCst);
        inner.authorized.store(true, Ordering::SeqCst);
        inner.audit("approved_on_screen", json!({ "permissions": permissions }));
        inner.events.on_auth(
            &inner.cfg.session_id,
            true,
            &inner.cfg.viewer_id,
            Some("click"),
        );
        if inner.control.lock().is_some() {
            inner
                .send_ctl(&ControlOut::AuthResult {
                    ok: true,
                    reason: None,
                    attempts_left: None,
                    method: Some("click".into()),
                })
                .await;
            inner.on_authorized().await;
        }
        Ok(())
    }

    /// Ends the session at the request of the local user/UI (no `on_ended` callback).
    pub async fn stop(&self, reason: &str) {
        self.inner.shutdown(reason).await;
    }
}

impl Inner {
    fn is_closed(&self) -> bool {
        self.closed.load(Ordering::SeqCst)
    }

    fn is_authorized(&self) -> bool {
        self.authorized.load(Ordering::SeqCst)
    }

    /// What this viewer may prove. The list of allowed devices is about passwords: someone coming
    /// back from a restart was already let in.
    fn credentials(&self) -> Credentials {
        let viewer = &self.cfg.viewer_id;
        let mut c = self.cfg.access.credentials_for(viewer);
        let list = &self.cfg.allowed_device_ids;
        if !list.is_empty() && !list.contains(viewer) {
            c.temp = None;
            c.permanent_hash = None;
        }
        c
    }

    fn auth_methods(&self) -> Vec<String> {
        let mut m = Vec::new();
        if !self.credentials().is_empty() {
            m.push("password".to_string());
        }
        if self.cfg.allow_click {
            m.push("click".to_string());
        }
        m
    }

    fn audit(&self, event: &str, detail: serde_json::Value) {
        if let Some(st) = &self.cfg.store {
            st.audit(
                event,
                Some(&self.cfg.session_id),
                Some(&self.cfg.viewer_id),
                detail,
            );
        }
    }

    fn state(&self, s: HostState, detail: Option<String>) {
        self.events.on_state(&self.cfg.session_id, s, detail);
    }

    async fn send_ctl(&self, msg: &ControlOut) {
        let dc = self.control.lock().clone();
        if let Some(dc) = dc {
            if let Ok(txt) = serde_json::to_string(msg) {
                let _ = dc.send_text(txt).await;
            }
        }
    }

    async fn shutdown(&self, reason: &str) {
        if self.closed.swap(true, Ordering::SeqCst) {
            return;
        }
        self.stream.active.store(false, Ordering::SeqCst);
        self.stream.running.store(false, Ordering::SeqCst);
        self.cfg.input.send(InputCmd::ReleaseAll);
        self.unblock_input("session_ended").await;
        self.restore_display().await;
        let _ = tokio::time::timeout(
            Duration::from_millis(500),
            self.send_ctl(&ControlOut::Bye {
                reason: reason.to_string(),
            }),
        )
        .await;
        // Give SCTP a moment to flush the `bye` before tearing the transport down.
        let dc = self.control.lock().clone();
        if let Some(dc) = dc {
            let deadline = Instant::now() + Duration::from_millis(500);
            while dc.buffered_amount().await > 0 && Instant::now() < deadline {
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
            tokio::time::sleep(Duration::from_millis(150)).await;
        }
        self.cancel_all_transfers().await;
        let pc = self.pc.lock().await.take();
        if let Some(st) = pc {
            let _ = tokio::time::timeout(Duration::from_secs(3), st.pc.close()).await;
        }
        *self.control.lock() = None;
        *self.track.lock() = None;
        self.audit("session_closed", json!({"reason": reason}));
        self.state(HostState::Closed, Some(reason.to_string()));
    }

    async fn end_internal(&self, reason: &str) {
        if self.is_closed() {
            return;
        }
        self.shutdown(reason).await;
        self.events.on_ended(&self.cfg.session_id, reason);
    }

    async fn create_pc(self: Arc<Self>) -> Result<()> {
        let gen = self.generation.fetch_add(1, Ordering::SeqCst) + 1;
        // Tear down a previous peer (viewer reloaded): password viewers must re-authenticate.
        if let Some(old) = self.pc.lock().await.take() {
            let _ = old.pc.close().await;
            *self.control.lock() = None;
            if self.cfg.mode == SessionMode::Password
                && !self.approved_by_click.load(Ordering::SeqCst)
            {
                self.authorized.store(false, Ordering::SeqCst);
                self.sees_usage.store(false, Ordering::SeqCst);
            }
            self.stream.active.store(false, Ordering::SeqCst);
        }
        self.unblock_input("viewer_restarted").await;
        self.state(HostState::Connecting, None);

        let mut m = MediaEngine::default();
        m.register_codec(
            RTCRtpCodecParameters {
                capability: h264_capability(),
                payload_type: 102,
                ..Default::default()
            },
            RTPCodecType::Video,
        )?;
        let registry = register_default_interceptors(Registry::new(), &mut m)?;
        let api = APIBuilder::new()
            .with_media_engine(m)
            .with_interceptor_registry(registry)
            .build();
        let config = RTCConfiguration {
            ice_servers: self
                .cfg
                .ice_servers
                .iter()
                .map(|s| RTCIceServer {
                    urls: s.urls.clone(),
                    username: s.username.clone().unwrap_or_default(),
                    credential: s.credential.clone().unwrap_or_default(),
                })
                .collect(),
            ice_transport_policy: if self.cfg.force_relay {
                RTCIceTransportPolicy::Relay
            } else {
                RTCIceTransportPolicy::All
            },
            ..Default::default()
        };
        let pc = Arc::new(api.new_peer_connection(config).await?);

        let track = Arc::new(TrackLocalStaticSample::new(
            h264_capability(),
            "video".into(),
            "breakdesk-screen".into(),
        ));
        let sender = pc
            .add_track(track.clone() as Arc<dyn TrackLocal + Send + Sync>)
            .await?;
        {
            let me = self.clone();
            tokio::spawn(async move {
                while let Ok((pkts, _)) = sender.read_rtcp().await {
                    for p in pkts {
                        let any = p.as_any();
                        if any.downcast_ref::<PictureLossIndication>().is_some()
                            || any.downcast_ref::<FullIntraRequest>().is_some()
                        {
                            me.stream.keyframe.store(true, Ordering::Relaxed);
                        }
                    }
                }
            });
        }

        let reliable = || {
            Some(RTCDataChannelInit {
                ordered: Some(true),
                ..Default::default()
            })
        };
        let control = pc.create_data_channel("control", reliable()).await?;
        let files_dc = pc.create_data_channel("files", reliable()).await?;

        let outbox = Arc::new(Mutex::new((false, Vec::<IceCandidate>::new())));
        {
            let me = self.clone();
            let outbox = outbox.clone();
            pc.on_ice_candidate(Box::new(move |c: Option<RTCIceCandidate>| {
                let me = me.clone();
                let outbox = outbox.clone();
                Box::pin(async move {
                    let Some(c) = c else { return };
                    if me.generation.load(Ordering::SeqCst) != gen {
                        return;
                    }
                    let Ok(init) = c.to_json() else { return };
                    let cand = IceCandidate {
                        candidate: init.candidate,
                        sdp_mid: init.sdp_mid,
                        sdp_mline_index: init.sdp_mline_index,
                    };
                    let mut ob = outbox.lock();
                    if ob.0 {
                        drop(ob);
                        me.events.on_ice(&me.cfg.session_id, cand);
                    } else {
                        ob.1.push(cand);
                    }
                })
            }));
        }
        {
            let me = self.clone();
            pc.on_ice_connection_state_change(Box::new(move |s: RTCIceConnectionState| {
                let me = me.clone();
                Box::pin(async move { me.on_ice_state(gen, s).await })
            }));
        }
        self.setup_control(gen, control.clone());
        self.setup_files(gen, files_dc).await;

        *self.track.lock() = Some(track);
        *self.pc.lock().await = Some(PcState {
            pc: pc.clone(),
            gen,
            remote_set: false,
            pending_remote_ice: vec![],
            outbox: outbox.clone(),
        });
        self.make_offer(&pc, &outbox, false).await
    }

    async fn make_offer(
        &self,
        pc: &RTCPeerConnection,
        outbox: &Arc<Mutex<(bool, Vec<IceCandidate>)>>,
        restart: bool,
    ) -> Result<()> {
        outbox.lock().0 = false;
        let opts = restart.then(|| RTCOfferOptions {
            ice_restart: true,
            ..Default::default()
        });
        let offer = pc.create_offer(opts).await?;
        let sdp = offer.sdp.clone();
        pc.set_local_description(offer).await?;
        // Prefer the description after set_local (it may contain gathered candidates).
        let sdp = pc.local_description().await.map(|d| d.sdp).unwrap_or(sdp);
        self.events.on_offer(&self.cfg.session_id, &sdp, restart);
        let early = {
            let mut ob = outbox.lock();
            ob.0 = true;
            std::mem::take(&mut ob.1)
        };
        for c in early {
            self.events.on_ice(&self.cfg.session_id, c);
        }
        Ok(())
    }

    async fn apply_answer(&self, sdp: String) -> Result<()> {
        let mut guard = self.pc.lock().await;
        let st = guard
            .as_mut()
            .ok_or_else(|| anyhow!("no peer connection (send ready first)"))?;
        if st.pc.signaling_state() != RTCSignalingState::HaveLocalOffer {
            return Err(anyhow!("unexpected answer"));
        }
        st.pc
            .set_remote_description(RTCSessionDescription::answer(sdp)?)
            .await?;
        st.remote_set = true;
        for c in std::mem::take(&mut st.pending_remote_ice) {
            if let Err(e) = st.pc.add_ice_candidate(c).await {
                tracing::debug!("queued ice rejected: {e}");
            }
        }
        Ok(())
    }

    async fn add_remote_ice(&self, c: IceCandidate) -> Result<()> {
        if c.candidate.is_empty() {
            return Ok(()); // end-of-candidates marker
        }
        let init = RTCIceCandidateInit {
            candidate: c.candidate,
            sdp_mid: c.sdp_mid,
            sdp_mline_index: c.sdp_mline_index,
            username_fragment: None,
        };
        let mut guard = self.pc.lock().await;
        let Some(st) = guard.as_mut() else {
            return Ok(());
        };
        if st.remote_set {
            st.pc.add_ice_candidate(init).await?;
        } else {
            st.pending_remote_ice.push(init);
        }
        Ok(())
    }

    async fn restart_ice(self: Arc<Self>, requested: bool) {
        if self.is_closed() {
            return;
        }
        {
            let mut last = self.last_restart.lock();
            if last.is_some_and(|t| t.elapsed() < Duration::from_secs(3)) {
                return;
            }
            *last = Some(Instant::now());
        }
        let guard = self.pc.lock().await;
        let Some(st) = guard.as_ref() else { return };
        let (pc, outbox) = (st.pc.clone(), st.outbox.clone());
        drop(guard);
        if requested && pc.ice_connection_state() == RTCIceConnectionState::Connected {
            tracing::info!("ICE restart requested by viewer");
        }
        self.state(HostState::Reconnecting, Some("ice_restart".into()));
        if let Err(e) = self.make_offer(&pc, &outbox, true).await {
            tracing::warn!("ICE restart failed: {e}");
        }
    }

    async fn on_ice_state(self: Arc<Self>, gen: u64, s: RTCIceConnectionState) {
        if self.generation.load(Ordering::SeqCst) != gen || self.is_closed() {
            return;
        }
        tracing::info!("ICE state: {s}");
        match s {
            RTCIceConnectionState::Connected | RTCIceConnectionState::Completed => {
                *self.lost_since.lock() = None;
                self.ever_connected.store(true, Ordering::SeqCst);
                self.stream.keyframe.store(true, Ordering::Relaxed);
                if self.is_authorized() {
                    self.state(HostState::Streaming, None);
                } else {
                    self.state(HostState::AwaitingAuth, None);
                }
            }
            RTCIceConnectionState::Disconnected => {
                self.lost_since.lock().get_or_insert_with(Instant::now);
                self.state(HostState::Reconnecting, None);
                self.unblock_input("connection_lost").await;
                let me = self.clone();
                tokio::spawn(async move {
                    tokio::time::sleep(Duration::from_secs(4)).await;
                    let still = {
                        let g = me.pc.lock().await;
                        g.as_ref().map(|st| {
                            st.gen == gen
                                && st.pc.ice_connection_state()
                                    == RTCIceConnectionState::Disconnected
                        })
                    };
                    if still == Some(true) {
                        me.restart_ice(false).await;
                    }
                });
            }
            RTCIceConnectionState::Failed => {
                self.lost_since.lock().get_or_insert_with(Instant::now);
                self.unblock_input("connection_lost").await;
                self.restart_ice(false).await;
            }
            _ => {}
        }
    }

    fn setup_control(self: &Arc<Self>, gen: u64, dc: Arc<RTCDataChannel>) {
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel::<String>();
        let me = self.clone();
        let dc2 = dc.clone();
        dc.on_open(Box::new(move || {
            let me = me.clone();
            let dc = dc2.clone();
            Box::pin(async move {
                if me.generation.load(Ordering::SeqCst) != gen {
                    return;
                }
                *me.control.lock() = Some(dc);
                if me.is_authorized() {
                    me.on_authorized().await;
                } else {
                    me.send_ctl(&ControlOut::AuthRequired {
                        methods: me.auth_methods(),
                    })
                    .await;
                    me.state(HostState::AwaitingAuth, None);
                }
            })
        }));
        dc.on_message(Box::new(move |m: DataChannelMessage| {
            if m.is_string {
                if let Ok(s) = String::from_utf8(m.data.to_vec()) {
                    let _ = tx.send(s);
                }
            }
            Box::pin(async {})
        }));
        let me = self.clone();
        tokio::spawn(async move {
            while let Some(txt) = rx.recv().await {
                if me.is_closed() || me.generation.load(Ordering::SeqCst) != gen {
                    break;
                }
                match serde_json::from_str::<ControlIn>(&txt) {
                    Ok(msg) => me.handle_control(msg).await,
                    Err(e) => tracing::debug!("bad control message: {e}"),
                }
            }
        });
    }

    async fn setup_files(self: &Arc<Self>, gen: u64, dc: Arc<RTCDataChannel>) {
        let notify = files::setup_backpressure(&dc).await;
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel::<FilesMsg>();
        dc.on_message(Box::new(move |m: DataChannelMessage| {
            let msg = if m.is_string {
                FilesMsg::Text(String::from_utf8_lossy(&m.data).into_owned())
            } else {
                FilesMsg::Binary(m.data)
            };
            let _ = tx.send(msg);
            Box::pin(async {})
        }));
        let me = self.clone();
        tokio::spawn(async move {
            while let Some(msg) = rx.recv().await {
                if me.is_closed() || me.generation.load(Ordering::SeqCst) != gen {
                    break;
                }
                me.handle_files(dc.clone(), notify.clone(), msg).await;
            }
        });
    }

    async fn on_authorized(self: &Arc<Self>) {
        let monitors = tokio::task::spawn_blocking(crate::capture::list_monitors)
            .await
            .ok()
            .and_then(Result::ok)
            .unwrap_or_default();
        let current = self
            .stream
            .monitor
            .load(Ordering::Relaxed)
            .min(monitors.len().saturating_sub(1));
        let permissions = *self.permissions.lock();
        self.send_ctl(&ControlOut::Hello {
            host_name: self.cfg.host_name.clone(),
            os: self.cfg.os.clone(),
            monitors,
            current,
            permissions,
            login_screen: self.cfg.login_screen,
        })
        .await;
        self.send_controls(None).await;
        self.stream.keyframe.store(true, Ordering::Relaxed);
        self.stream.active.store(true, Ordering::SeqCst);
        self.state(HostState::Streaming, None);
    }

    async fn handle_control(self: &Arc<Self>, msg: ControlIn) {
        if let ControlIn::Auth { password } = msg {
            return self.handle_auth(password).await;
        }
        if let ControlIn::Ping { id, ts } = msg {
            return self.send_ctl(&ControlOut::Pong { id, ts }).await;
        }
        if !self.is_authorized() {
            return;
        }
        let perms = *self.permissions.lock();
        let input = &self.cfg.input;
        match msg {
            ControlIn::MouseMove { x, y } if perms.input => {
                let mon = self.stream.current_monitor.lock().clone();
                if let Some(monitor) = mon {
                    input.send(InputCmd::MouseMove { x, y, monitor });
                }
            }
            ControlIn::MouseDown { b } if perms.input => {
                input.send(InputCmd::Button { b, down: true })
            }
            ControlIn::MouseUp { b } if perms.input => {
                input.send(InputCmd::Button { b, down: false })
            }
            ControlIn::Wheel { dx, dy } if perms.input => input.send(InputCmd::Wheel { dx, dy }),
            ControlIn::KeyDown { code, key } if perms.input => input.send(InputCmd::Key {
                code,
                key,
                down: true,
            }),
            ControlIn::KeyUp { code, key } if perms.input => input.send(InputCmd::Key {
                code,
                key,
                down: false,
            }),
            ControlIn::Combo { codes } if perms.input => input.send(InputCmd::Combo(codes)),
            ControlIn::Text { text } if perms.input => input.send(InputCmd::Text(text)),
            ControlIn::BlockInput { on: true } if perms.input => self.block_input().await,
            ControlIn::BlockInput { on: false } => {
                self.unblock_input("viewer").await;
                self.send_controls(None).await;
            }
            ControlIn::Volume { level, muted } if perms.input => {
                let c = self.cfg.controls.clone();
                let r = tokio::task::spawn_blocking(move || c.set_volume(level, muted)).await;
                let failed = !matches!(r, Ok(Ok(())));
                self.send_controls(failed.then_some("failed")).await;
            }
            ControlIn::Display { size } if perms.input => self.set_display(size).await,
            ControlIn::Restart if perms.input => self.restart().await,
            ControlIn::Usage { until } => self.send_usage(until, None).await,
            ControlIn::TrackUsage { on } => self.send_usage(None, Some(Track::Usage(on))).await,
            ControlIn::TrackSites { on } => self.send_usage(None, Some(Track::Sites(on))).await,
            ControlIn::BlockedSites { block, allow } => self.send_blocked(block, allow).await,
            ControlIn::Monitor { index } => {
                self.stream.monitor.store(index, Ordering::Relaxed);
            }
            ControlIn::Quality { preset, fps } => {
                *self.stream.preset.lock() = preset;
                self.stream.fps.store(fps.clamp(5, 60), Ordering::Relaxed);
            }
            ControlIn::Viewport { w, h } => {
                *self.stream.viewport.lock() = (w.min(16384), h.min(16384));
            }
            ControlIn::Keyframe => self.stream.keyframe.store(true, Ordering::Relaxed),
            ControlIn::Chat { id, text, ts } if perms.chat => {
                let id = if id.is_empty() { random_id() } else { id };
                let text: String = text.chars().take(4000).collect();
                self.events.on_chat(
                    &self.cfg.session_id,
                    ChatMessage {
                        id,
                        text,
                        ts: if ts > 0 { ts } else { now_ms() },
                    },
                );
            }
            _ => {}
        }
    }

    /// Tells the viewer the current state of the host controls.
    async fn send_controls(&self, reason: Option<&str>) {
        let c = self.cfg.controls.clone();
        let at = self.monitor_origin();
        let (supported, volume, display, restart) = tokio::task::spawn_blocking(move || {
            let display = at.and_then(|(x, y)| c.display(x, y));
            (
                c.can_block_input(),
                c.volume(),
                display,
                c.restart_support(),
            )
        })
        .await
        .unwrap_or((false, None, None, RestartSupport::No));
        let (input_blocked, refused) = {
            let b = self.block.lock().await;
            (b.guard.is_some(), b.refused)
        };
        self.send_ctl(&ControlOut::Controls {
            can_block_input: supported && !refused,
            input_blocked,
            volume: volume.map(|v| VolumeInfo {
                level: v.level,
                muted: v.muted,
            }),
            display: display.map(|d| DisplayInfo {
                current: d.current,
                own: d.own,
                modes: d.modes,
            }),
            restart,
            reason: reason.map(Into::into),
        })
        .await;
    }

    /// Answers with the time of use, after starting or stopping the recording if asked to.
    async fn send_usage(&self, until: Option<String>, track: Option<Track>) {
        let refuse = |reason: &str| ControlOut::Usage {
            report: None,
            reason: Some(reason.into()),
        };
        if !self.sees_usage.load(Ordering::SeqCst) {
            return self.send_ctl(&refuse("password")).await;
        }
        let c = self.cfg.controls.clone();
        let r = tokio::task::spawn_blocking(move || {
            if let Some(what) = track {
                c.track(what)?;
            }
            c.usage(until)
        })
        .await;
        let msg = match r {
            Ok(Ok(report)) => {
                match track {
                    Some(Track::Usage(on)) => self.audit("usage_tracking", json!({ "on": on })),
                    Some(Track::Sites(on)) => self.audit("site_tracking", json!({ "on": on })),
                    None => {}
                }
                if !self.saw_usage.swap(true, Ordering::SeqCst) {
                    self.audit("usage_seen", json!({}));
                }
                ControlOut::Usage {
                    report: Some(report),
                    reason: None,
                }
            }
            Ok(Err(e)) => {
                tracing::warn!("usage: {e:#}");
                refuse("unavailable")
            }
            Err(_) => refuse("unavailable"),
        };
        self.send_ctl(&msg).await;
    }

    async fn send_blocked(&self, block: Vec<String>, allow: Vec<String>) {
        let refuse = |reason: &str| ControlOut::BlockedSites {
            sites: None,
            reason: Some(reason.into()),
        };
        if !self.sees_usage.load(Ordering::SeqCst) {
            return self.send_ctl(&refuse("password")).await;
        }
        let detail = json!({ "block": block, "allow": allow });
        let changes = !(block.is_empty() && allow.is_empty());
        let c = self.cfg.controls.clone();
        let msg = match tokio::task::spawn_blocking(move || c.block_sites(block, allow)).await {
            Ok(Ok(sites)) => {
                if changes {
                    self.audit("sites_blocked", detail);
                }
                ControlOut::BlockedSites {
                    sites: Some(sites),
                    reason: None,
                }
            }
            Ok(Err(e)) => {
                tracing::warn!("blocked sites: {e:#}");
                refuse("unavailable")
            }
            Err(_) => refuse("unavailable"),
        };
        self.send_ctl(&msg).await;
    }

    /// Restarts the computer. The ticket goes to the viewer only after Windows agreed.
    async fn restart(&self) {
        let c = self.cfg.controls.clone();
        let (ticket, record) = Comeback::issue(&self.cfg.viewer_id);
        let r = tokio::task::spawn_blocking(move || match c.restart_support() {
            RestartSupport::Yes => c.restart(record),
            _ => Err(anyhow!("indisponível")),
        })
        .await;
        match r {
            Ok(Ok(())) => {
                self.audit("restart_requested", json!({}));
                let after = ComebackAfter::Restart;
                self.send_ctl(&ControlOut::Comeback { ticket, after }).await;
            }
            Ok(Err(e)) => {
                tracing::warn!("restart: {e:#}");
                self.send_controls(Some("failed")).await;
            }
            Err(_) => self.send_controls(Some("failed")).await,
        }
    }

    /// Top-left corner of the monitor being watched: identifies it to the system.
    fn monitor_origin(&self) -> Option<(i32, i32)> {
        let m = self.stream.current_monitor.lock();
        m.as_ref().map(|m| (m.x, m.y))
    }

    /// Changes the resolution of the monitor being watched (`None`: back to the user's own).
    async fn set_display(&self, size: Option<(u32, u32)>) {
        let ok = match (size, self.monitor_origin()) {
            (None, _) => {
                self.restore_display().await;
                true
            }
            (Some(size), Some((x, y))) => {
                // Before trying: a session that ends meanwhile must restore it anyway.
                self.display_changed.store(true, Ordering::SeqCst);
                let c = self.cfg.controls.clone();
                let r = tokio::task::spawn_blocking(move || c.set_display(x, y, size)).await;
                if let Ok(Err(e)) = &r {
                    tracing::warn!("display: {e}");
                }
                matches!(r, Ok(Ok(())))
            }
            (Some(_), None) => false,
        };
        if self.is_closed() {
            self.display_changed.store(true, Ordering::SeqCst);
            return self.restore_display().await;
        }
        if ok {
            self.audit("display_changed", json!({ "size": size }));
            self.stream.reopen.store(true, Ordering::Relaxed);
        } else {
            self.send_controls(Some("failed")).await;
        }
    }

    async fn restore_display(&self) {
        if self.display_changed.swap(false, Ordering::SeqCst) {
            let c = self.cfg.controls.clone();
            let _ = tokio::task::spawn_blocking(move || c.restore_displays()).await;
        }
    }

    async fn block_input(self: &Arc<Self>) {
        let mut failed = false;
        {
            let mut b = self.block.lock().await;
            // Checked with the lock held: whoever ends the session, loses the connection or
            // removes the permission does so first and only then waits for this lock.
            let allowed = !self.is_closed()
                && !b.refused
                && self.permissions.lock().input
                && self.lost_since.lock().is_none();
            if allowed && b.guard.is_none() {
                let (tx, rx) = tokio::sync::oneshot::channel::<()>();
                let c = self.cfg.controls.clone();
                let r = tokio::task::spawn_blocking(move || {
                    c.block_input(Box::new(move || {
                        let _ = tx.send(());
                    }))
                })
                .await;
                match r {
                    Ok(Ok(guard)) => {
                        b.guard = Some(guard);
                        self.audit("input_blocked", json!({}));
                        self.events.on_input_blocked(&self.cfg.session_id, true);
                        let me = self.clone();
                        tokio::spawn(async move {
                            // Err: unblocked some other way.
                            if rx.await.is_ok() {
                                me.block.lock().await.refused = true;
                                me.unblock_input("local_user").await;
                                me.send_controls(Some("local_release")).await;
                            }
                        });
                    }
                    Ok(Err(e)) => {
                        tracing::warn!("input block failed: {e}");
                        failed = true;
                    }
                    Err(_) => failed = true,
                }
            }
        }
        self.send_controls(failed.then_some("failed")).await;
    }

    /// Gives the mouse and keyboard back to the local user. No effect if they are not blocked.
    async fn unblock_input(&self, reason: &str) {
        let mut b = self.block.lock().await;
        let Some(guard) = b.guard.take() else { return };
        // Dropping the guard waits for the hook thread.
        let _ = tokio::task::spawn_blocking(move || drop(guard)).await;
        self.audit("input_unblocked", json!({ "reason": reason }));
        self.events.on_input_blocked(&self.cfg.session_id, false);
    }

    async fn handle_auth(self: &Arc<Self>, password: String) {
        let fail = |reason: &str, attempts_left: Option<u32>| ControlOut::AuthResult {
            ok: false,
            reason: Some(reason.into()),
            attempts_left,
            method: None,
        };
        if self.is_authorized() {
            return self
                .send_ctl(&ControlOut::AuthResult {
                    ok: true,
                    reason: None,
                    attempts_left: None,
                    method: None,
                })
                .await;
        }
        let sid = self.cfg.session_id.clone();
        let viewer = self.cfg.viewer_id.clone();
        if self.cfg.mode != SessionMode::Password {
            return;
        }
        let creds = self.credentials();
        let listed = &self.cfg.allowed_device_ids;
        if creds.is_empty() && !listed.is_empty() && !listed.contains(&viewer) {
            self.send_ctl(&fail("not_allowed", None)).await;
            self.audit("auth_refused", json!({"reason": "not_allowed"}));
            self.events.on_auth(&sid, false, &viewer, None);
            if !self.cfg.allow_click {
                self.end_internal("not_allowed").await;
            }
            return;
        }
        let guard = self.cfg.auth_guard.clone();
        let v2 = viewer.clone();
        let outcome = tokio::task::spawn_blocking(move || guard.check(&v2, &creds, &password))
            .await
            .unwrap_or(AuthOutcome::NotConfigured);
        // The owner may have approved on screen while Argon2 was running.
        if self.is_authorized() {
            return;
        }
        match outcome {
            AuthOutcome::Ok { kind } => {
                let method = match kind {
                    PasswordKind::Temporary => "temporary",
                    PasswordKind::Permanent => "permanent",
                    PasswordKind::Comeback => "comeback",
                };
                self.sees_usage
                    .store(kind == PasswordKind::Permanent, Ordering::SeqCst);
                self.authorized.store(true, Ordering::SeqCst);
                self.send_ctl(&ControlOut::AuthResult {
                    ok: true,
                    reason: None,
                    attempts_left: None,
                    method: Some("password".into()),
                })
                .await;
                self.audit("auth_ok", json!({ "method": method }));
                self.events.on_auth(&sid, true, &viewer, Some(method));
                self.on_authorized().await;
            }
            AuthOutcome::Denied { attempts_left } => {
                self.send_ctl(&fail("bad_password", Some(attempts_left)))
                    .await;
                self.audit("auth_failed", json!({"attemptsLeft": attempts_left}));
                self.events.on_auth(&sid, false, &viewer, None);
            }
            AuthOutcome::Blocked { remaining } => {
                self.send_ctl(&fail("blocked", Some(0))).await;
                self.audit("auth_blocked", json!({"remainingSec": remaining.as_secs()}));
                self.events.on_auth(&sid, false, &viewer, None);
                self.end_internal("auth_blocked").await;
            }
            AuthOutcome::NotConfigured => {
                self.send_ctl(&fail("not_configured", None)).await;
                self.events.on_auth(&sid, false, &viewer, None);
                if !self.cfg.allow_click {
                    self.end_internal("password_not_configured").await;
                }
            }
        }
    }
}
