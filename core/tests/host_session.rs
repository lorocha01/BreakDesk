//! End-to-end test of the host engine against an in-process webrtc-rs "viewer":
//! offer/answer + trickle ICE, password auth (wrong + right, temporary + permanent), on-screen
//! approval, control messages,
//! file upload/download/listing, chat, and — when a display is available — real H.264 RTP.

use bytes::Bytes;
use serde_json::{json, Value};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::sync::mpsc;
use tokio::time::timeout;

use breakdesk_core::auth::{hash_password, AccessKeys, AuthGuard};
use breakdesk_core::files::{decode_header, encode_header};
use breakdesk_core::host::{
    ChatMessage, HostConfig, HostEvents, HostSession, HostState, TransferEvent,
};
use breakdesk_core::input::InputHandle;
use breakdesk_core::ipc::Comeback;
use breakdesk_core::local_control::{
    BlockGuard, Display, LocalControls, OnLocalRelease, SystemControls, Volume,
};
use breakdesk_core::protocol::{
    IceCandidate, Permissions, QualityPreset, RestartSupport, SessionMode, SignalData,
};

use breakdesk_core::usage::{DayUsage, Track, UsageReport};

use webrtc::api::interceptor_registry::register_default_interceptors;
use webrtc::api::media_engine::MediaEngine;
use webrtc::api::APIBuilder;
use webrtc::data_channel::data_channel_message::DataChannelMessage;
use webrtc::data_channel::RTCDataChannel;
use webrtc::ice_transport::ice_candidate::{RTCIceCandidate, RTCIceCandidateInit};
use webrtc::interceptor::registry::Registry;
use webrtc::peer_connection::configuration::RTCConfiguration;
use webrtc::peer_connection::sdp::session_description::RTCSessionDescription;

#[derive(Debug)]
#[allow(dead_code)]
enum Ev {
    Offer(String),
    Ice(IceCandidate),
    State(HostState),
    Chat(String),
    Transfer(TransferEvent),
    Auth(bool),
    Blocked(bool),
    Ended(String),
}

struct Sink(mpsc::UnboundedSender<Ev>);
impl HostEvents for Sink {
    fn on_offer(&self, _: &str, sdp: &str, _: bool) {
        let _ = self.0.send(Ev::Offer(sdp.into()));
    }
    fn on_ice(&self, _: &str, c: IceCandidate) {
        let _ = self.0.send(Ev::Ice(c));
    }
    fn on_state(&self, _: &str, s: HostState, _: Option<String>) {
        let _ = self.0.send(Ev::State(s));
    }
    fn on_chat(&self, _: &str, m: ChatMessage) {
        let _ = self.0.send(Ev::Chat(m.text));
    }
    fn on_transfer(&self, _: &str, ev: TransferEvent) {
        let _ = self.0.send(Ev::Transfer(ev));
    }
    fn on_auth(&self, _: &str, ok: bool, _: &str, _: Option<&str>) {
        let _ = self.0.send(Ev::Auth(ok));
    }
    fn on_input_blocked(&self, _: &str, blocked: bool) {
        let _ = self.0.send(Ev::Blocked(blocked));
    }
    fn on_ended(&self, _: &str, r: &str) {
        let _ = self.0.send(Ev::Ended(r.into()));
    }
}

enum DcMsg {
    Text(String, Value),
    Bin(String, Bytes),
}

async fn next_text(rx: &mut mpsc::UnboundedReceiver<DcMsg>, label: &str, t_or_op: &str) -> Value {
    loop {
        match timeout(Duration::from_secs(15), rx.recv())
            .await
            .expect("timeout waiting for dc message")
            .unwrap()
        {
            DcMsg::Text(l, v) if l == label && (v["t"] == t_or_op || v["op"] == t_or_op) => {
                return v
            }
            _ => {}
        }
    }
}

/// The state is repeated whenever the capture starts: waits for the expected one, whatever comes first.
async fn controls_with(rx: &mut mpsc::UnboundedReceiver<DcMsg>, expected: Value) -> Value {
    loop {
        let c = next_text(rx, "control", "controls").await;
        let e = expected.as_object().unwrap();
        if e.iter().all(|(k, v)| &c[k] == v) {
            return c;
        }
    }
}

type ViewerConn = (
    Arc<webrtc::peer_connection::RTCPeerConnection>,
    Arc<RTCDataChannel>,
    Arc<RTCDataChannel>,
    mpsc::UnboundedReceiver<DcMsg>,
    mpsc::UnboundedReceiver<usize>,
);

/// Creates an in-process webrtc-rs viewer, runs offer/answer + trickle ICE against the host
/// session and returns once the `control` and `files` channels are open.
async fn connect_viewer(
    session: &HostSession,
    ev_rx: &mut mpsc::UnboundedReceiver<Ev>,
) -> ViewerConn {
    // --- viewer peer (answerer)
    let mut m = MediaEngine::default();
    m.register_default_codecs().unwrap();
    let reg = register_default_interceptors(Registry::new(), &mut m).unwrap();
    let api = APIBuilder::new()
        .with_media_engine(m)
        .with_interceptor_registry(reg)
        .build();
    let viewer = Arc::new(
        api.new_peer_connection(RTCConfiguration::default())
            .await
            .unwrap(),
    );

    let (dc_tx, dc_rx) = mpsc::unbounded_channel::<DcMsg>();
    let (chan_tx, mut chan_rx) = mpsc::unbounded_channel::<Arc<RTCDataChannel>>();
    viewer.on_data_channel(Box::new(move |dc: Arc<RTCDataChannel>| {
        let dc_tx = dc_tx.clone();
        let chan_tx = chan_tx.clone();
        Box::pin(async move {
            let label = dc.label().to_string();
            let dc2 = dc.clone();
            dc.on_open(Box::new(move || {
                let _ = chan_tx.send(dc2.clone());
                Box::pin(async {})
            }));
            dc.on_message(Box::new(move |msg: DataChannelMessage| {
                let m = if msg.is_string {
                    let s = String::from_utf8_lossy(&msg.data).into_owned();
                    DcMsg::Text(
                        label.clone(),
                        serde_json::from_str(&s).unwrap_or(Value::Null),
                    )
                } else {
                    DcMsg::Bin(label.clone(), msg.data)
                };
                let _ = dc_tx.send(m);
                Box::pin(async {})
            }));
        })
    }));
    let (rtp_tx, rtp_rx) = mpsc::unbounded_channel::<usize>();
    viewer.on_track(Box::new(move |track, _, _| {
        let rtp_tx = rtp_tx.clone();
        Box::pin(async move {
            assert_eq!(
                track.codec().capability.mime_type.to_lowercase(),
                "video/h264"
            );
            while let Ok((pkt, _)) = track.read_rtp().await {
                let _ = rtp_tx.send(pkt.payload.len());
            }
        })
    }));
    let (vice_tx, mut vice_rx) = mpsc::unbounded_channel::<RTCIceCandidateInit>();
    viewer.on_ice_candidate(Box::new(move |c: Option<RTCIceCandidate>| {
        let vice_tx = vice_tx.clone();
        Box::pin(async move {
            if let Some(c) = c {
                let _ = vice_tx.send(c.to_json().unwrap());
            }
        })
    }));

    session.signal(SignalData::Ready).await.unwrap();

    // pump signaling until both data channels are open
    let mut open: Vec<Arc<RTCDataChannel>> = vec![];
    let mut answered = false;
    while open.len() < 2 {
        tokio::select! {
            ev = ev_rx.recv() => match ev.unwrap() {
                Ev::Offer(sdp) => {
                    assert!(sdp.contains("H264") && sdp.contains("packetization-mode=1") && sdp.contains("42e01f"));
                    viewer.set_remote_description(RTCSessionDescription::offer(sdp).unwrap()).await.unwrap();
                    let ans = viewer.create_answer(None).await.unwrap();
                    viewer.set_local_description(ans.clone()).await.unwrap();
                    session.signal(SignalData::Answer { sdp: ans.sdp, sig: String::new() }).await.unwrap();
                    answered = true;
                }
                Ev::Ice(c) => {
                    assert!(answered, "candidates must follow the offer");
                    viewer.add_ice_candidate(RTCIceCandidateInit {
                        candidate: c.candidate, sdp_mid: c.sdp_mid, sdp_mline_index: c.sdp_mline_index, username_fragment: None,
                    }).await.unwrap();
                }
                _ => {}
            },
            c = vice_rx.recv() => {
                let c = c.unwrap();
                session.signal(SignalData::Ice { candidate: IceCandidate {
                    candidate: c.candidate, sdp_mid: c.sdp_mid, sdp_mline_index: c.sdp_mline_index,
                }}).await.unwrap();
            }
            dc = chan_rx.recv() => open.push(dc.unwrap()),
            _ = tokio::time::sleep(Duration::from_secs(20)) => panic!("peer connection did not open"),
        }
    }
    // keep forwarding late ICE in the background
    let s2 = session.clone();
    tokio::spawn(async move {
        while let Some(c) = vice_rx.recv().await {
            let _ = s2
                .signal(SignalData::Ice {
                    candidate: IceCandidate {
                        candidate: c.candidate,
                        sdp_mid: c.sdp_mid,
                        sdp_mline_index: c.sdp_mline_index,
                    },
                })
                .await;
        }
    });
    let control = open
        .iter()
        .find(|d| d.label() == "control")
        .unwrap()
        .clone();
    let files = open.iter().find(|d| d.label() == "files").unwrap().clone();

    (viewer, control, files, dc_rx, rtp_rx)
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn unattended_session_end_to_end() {
    let tmp = tempfile::tempdir().unwrap();
    let recv_dir = tmp.path().join("recv");
    let own = tmp.path().join("config");
    let store = Arc::new(breakdesk_core::settings::Store::new(&own).unwrap());
    std::fs::write(own.join("device.key"), b"segredo").unwrap();
    let (ev_tx, mut ev_rx) = mpsc::unbounded_channel();
    let session = HostSession::start(
        HostConfig {
            session_id: "s-1".into(),
            mode: SessionMode::Password,
            ice_servers: vec![],
            permissions: Permissions {
                input: false,
                files: true,
                chat: true,
            },
            viewer_id: "111222333".into(),
            viewer_name: "Viewer".into(),
            host_name: "Host".into(),
            os: "Linux".into(),
            access: {
                let k = AccessKeys::default();
                k.set_permanent_hash(Some(hash_password("senha-forte-123").unwrap()));
                Arc::new(k)
            },
            allow_click: false,
            allowed_device_ids: vec![],
            auth_guard: Arc::new(AuthGuard::new()),
            receive_dir: recv_dir.clone(),
            quality: QualityPreset::Speed,
            fps: 15,
            force_relay: false,
            store: Some(store.clone()),
            input: InputHandle::spawn(),
            controls: Arc::new(SystemControls),
            login_screen: false,
        },
        Arc::new(Sink(ev_tx)),
    );

    let (viewer, control, files, mut dc_rx, mut rtp_rx) =
        connect_viewer(&session, &mut ev_rx).await;

    next_text(&mut dc_rx, "control", "auth_required").await;

    // Nothing is served before authentication.
    files
        .send_text(json!({"op":"ls","reqId":1,"path":""}).to_string())
        .await
        .unwrap();
    let denied = next_text(&mut dc_rx, "files", "error").await;
    assert_eq!(denied["reqId"], 1);

    control
        .send_text(json!({"t":"auth","password":"errada"}).to_string())
        .await
        .unwrap();
    let r = next_text(&mut dc_rx, "control", "auth_result").await;
    assert_eq!(r["ok"], false);
    assert_eq!(r["attemptsLeft"], 4);

    control
        .send_text(json!({"t":"auth","password":"senha-forte-123"}).to_string())
        .await
        .unwrap();
    let r = next_text(&mut dc_rx, "control", "auth_result").await;
    assert_eq!(r["ok"], true);
    let hello = next_text(&mut dc_rx, "control", "hello").await;
    assert_eq!(hello["hostName"], "Host");
    assert_eq!(hello["permissions"]["input"], false);

    control
        .send_text(json!({"t":"ping","id":7,"ts":123}).to_string())
        .await
        .unwrap();
    let p = next_text(&mut dc_rx, "control", "pong").await;
    assert_eq!((p["id"].as_i64(), p["ts"].as_i64()), (Some(7), Some(123)));

    control
        .send_text(json!({"t":"chat","id":"c1","text":"olá host","ts":1}).to_string())
        .await
        .unwrap();
    let sent = session.send_chat("olá viewer").await.unwrap();
    let c = next_text(&mut dc_rx, "control", "chat").await;
    assert_eq!(c["text"], "olá viewer");
    assert_eq!(c["id"], sent.id);

    // --- listing
    let list_dir = tmp.path().join("list");
    std::fs::create_dir_all(list_dir.join("sub")).unwrap();
    std::fs::write(list_dir.join("x.txt"), b"x").unwrap();
    files
        .send_text(json!({"op":"ls","reqId":2,"path":list_dir.to_string_lossy()}).to_string())
        .await
        .unwrap();
    let l = next_text(&mut dc_rx, "files", "ls_result").await;
    assert_eq!(l["entries"][0]["name"], "sub");
    assert_eq!(l["entries"][1]["isDir"], false);

    // --- upload (viewer → host), 40 KiB in 16 KiB chunks into a sub folder
    let payload: Vec<u8> = (0..40_000u32).map(|i| (i % 251) as u8).collect();
    files
        .send_text(json!({"op":"put","id":10,"name":"dados.bin","relPath":"pasta/dados.bin","size":payload.len()}).to_string())
        .await
        .unwrap();
    next_text(&mut dc_rx, "files", "put_ok").await;
    for chunk in payload.chunks(16 * 1024) {
        files
            .send(&Bytes::from(encode_header(10, 0, chunk)))
            .await
            .unwrap();
    }
    files
        .send_text(json!({"op":"put_end","id":10}).to_string())
        .await
        .unwrap();
    let done = next_text(&mut dc_rx, "files", "done").await;
    let saved = std::path::PathBuf::from(done["path"].as_str().unwrap());
    assert!(saved.starts_with(&recv_dir));
    assert_eq!(std::fs::read(&saved).unwrap(), payload);

    // traversal attempt is neutralised
    files
        .send_text(
            json!({"op":"put","id":11,"name":"x","relPath":"../../evil","size":1}).to_string(),
        )
        .await
        .unwrap();
    let e = next_text(&mut dc_rx, "files", "put_err").await;
    assert_eq!(e["id"], 11);

    // the folder with this computer's own key: no listing, no copy, no writing
    let key = own.join("device.key");
    for (op, answer) in [
        (json!({"op":"ls","reqId":3,"path":own}), "error"),
        (json!({"op":"get","id":12,"path":key}), "error"),
        (
            json!({"op":"put","id":13,"name":"x","dest":own,"size":1}),
            "put_err",
        ),
    ] {
        files.send_text(op.to_string()).await.unwrap();
        let e = next_text(&mut dc_rx, "files", answer).await;
        assert!(e["message"].as_str().unwrap().contains("protegida"), "{e}");
    }

    // --- download (host → viewer) of a folder
    let src = tmp.path().join("src");
    std::fs::create_dir_all(src.join("inner")).unwrap();
    let big: Vec<u8> = (0..70_000u32).map(|i| (i * 7 % 256) as u8).collect();
    std::fs::write(src.join("inner/big.bin"), &big).unwrap();
    std::fs::write(src.join("a.txt"), b"abc").unwrap();
    files
        .send_text(json!({"op":"get","id":20,"path":src.to_string_lossy()}).to_string())
        .await
        .unwrap();
    let mut got: std::collections::BTreeMap<u32, Vec<u8>> = Default::default();
    let mut meta = Value::Null;
    loop {
        match timeout(Duration::from_secs(15), dc_rx.recv())
            .await
            .unwrap()
            .unwrap()
        {
            DcMsg::Bin(l, b) if l == "files" => {
                let (id, idx, data) = decode_header(&b).unwrap();
                assert_eq!(id, 20);
                got.entry(idx).or_default().extend_from_slice(data);
            }
            DcMsg::Text(l, v) if l == "files" && v["op"] == "get_meta" => meta = v,
            DcMsg::Text(l, v) if l == "files" && v["op"] == "done" && v["id"] == 20 => break,
            _ => {}
        }
    }
    assert_eq!(meta["totalSize"], 70_003);
    assert_eq!(meta["files"][0]["relPath"], "src/a.txt");
    assert_eq!(meta["files"][1]["relPath"], "src/inner/big.bin");
    assert_eq!(got[&0], b"abc");
    assert_eq!(got[&1], big);

    // what was copied is in the log of this computer
    let log = store.audit_list(100);
    let asked = log.iter().find(|e| e.event == "file_requested").unwrap();
    assert_eq!(asked.detail["path"], src.to_string_lossy().as_ref());

    // host-side events were reported
    let mut saw_chat = false;
    let mut saw_auth_ok = false;
    let mut saw_upload_done = false;
    while let Ok(ev) = ev_rx.try_recv() {
        match ev {
            Ev::Chat(t) => saw_chat |= t == "olá host",
            Ev::Auth(ok) => saw_auth_ok |= ok,
            Ev::Transfer(t) => {
                saw_upload_done |=
                    t.id == 10 && matches!(t.state, breakdesk_core::host::TransferState::Done)
            }
            _ => {}
        }
    }
    assert!(saw_chat && saw_auth_ok && saw_upload_done);

    // --- video: only verifiable when a display is present (e.g. under Xvfb)
    if std::env::var("DISPLAY").is_ok() || std::env::var("BREAKDESK_TEST_VIDEO").is_ok() {
        let mut bytes = 0usize;
        let deadline = tokio::time::Instant::now() + Duration::from_secs(15);
        while bytes < 1000 && tokio::time::Instant::now() < deadline {
            if let Ok(Some(n)) = timeout(Duration::from_secs(1), rtp_rx.recv()).await {
                bytes += n;
            }
        }
        assert!(
            bytes >= 1000,
            "expected H.264 RTP payload, got {bytes} bytes"
        );
        let stats = next_text(&mut dc_rx, "control", "stats").await;
        assert!(stats["width"].as_u64().unwrap() > 0, "stats: {stats}");
        eprintln!("video OK: {bytes} RTP payload bytes, stats {stats}");
    } else {
        eprintln!("DISPLAY not set: skipping video assertions");
    }

    session.stop("test_done").await;
    let bye = next_text(&mut dc_rx, "control", "bye").await;
    assert_eq!(bye["reason"], "test_done");
    assert!(session.is_closed());
    let _ = viewer.close().await;
}

fn password_session(
    id: &str,
    access: Arc<AccessKeys>,
    allow_click: bool,
    ev_tx: mpsc::UnboundedSender<Ev>,
) -> HostSession {
    password_session_with(id, access, allow_click, ev_tx, Arc::new(SystemControls))
}

fn password_session_with(
    id: &str,
    access: Arc<AccessKeys>,
    allow_click: bool,
    ev_tx: mpsc::UnboundedSender<Ev>,
    controls: Arc<dyn LocalControls>,
) -> HostSession {
    HostSession::start(
        HostConfig {
            session_id: id.into(),
            mode: SessionMode::Password,
            ice_servers: vec![],
            permissions: Permissions::default(),
            viewer_id: "444555666".into(),
            viewer_name: "Viewer".into(),
            host_name: "Host".into(),
            os: "Linux".into(),
            access,
            allow_click,
            allowed_device_ids: vec![],
            auth_guard: Arc::new(AuthGuard::new()),
            receive_dir: std::env::temp_dir(),
            quality: QualityPreset::Speed,
            fps: 15,
            force_relay: false,
            store: None,
            input: InputHandle::spawn(),
            controls,
            login_screen: false,
        },
        Arc::new(Sink(ev_tx)),
    )
}

/// The temporary password (memory only) unlocks the session; a renewed one replaces it at once.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn temporary_password_session() {
    let access = Arc::new(AccessKeys::new(8));
    let old = access.temp().unwrap();
    let current = access.renew_temp().unwrap();
    let (ev_tx, mut ev_rx) = mpsc::unbounded_channel();
    let session = password_session("s-temp", access.clone(), false, ev_tx);
    let (_viewer, control, _files, mut dc_rx, _rtp) = connect_viewer(&session, &mut ev_rx).await;

    let req = next_text(&mut dc_rx, "control", "auth_required").await;
    assert_eq!(req["methods"], json!(["password"]));

    control
        .send_text(json!({"t":"auth","password": old}).to_string())
        .await
        .unwrap();
    let r = next_text(&mut dc_rx, "control", "auth_result").await;
    assert_eq!(r["ok"], false, "a renewed-away password must not work");

    control
        .send_text(json!({"t":"auth","password": current}).to_string())
        .await
        .unwrap();
    let r = next_text(&mut dc_rx, "control", "auth_result").await;
    assert_eq!(r["ok"], true);
    assert_eq!(r["method"], "password");
    next_text(&mut dc_rx, "control", "hello").await;
    session.stop("test").await;
}

/// "Senha ou aceite": the owner approves on screen while the viewer is asked for a password.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn approval_on_screen_session() {
    let access = Arc::new(AccessKeys::new(8));
    let (ev_tx, mut ev_rx) = mpsc::unbounded_channel();
    let session = password_session("s-click", access, true, ev_tx);
    let (_viewer, control, _files, mut dc_rx, _rtp) = connect_viewer(&session, &mut ev_rx).await;

    let req = next_text(&mut dc_rx, "control", "auth_required").await;
    assert_eq!(req["methods"], json!(["password", "click"]));
    assert!(!session.is_authorized());

    // a wrong password does not end the session; the owner can still approve
    control
        .send_text(json!({"t":"auth","password":"errada"}).to_string())
        .await
        .unwrap();
    assert_eq!(
        next_text(&mut dc_rx, "control", "auth_result").await["ok"],
        false
    );

    let perms = Permissions {
        input: false,
        files: false,
        chat: true,
    };
    session.approve(perms).await.unwrap();
    let r = next_text(&mut dc_rx, "control", "auth_result").await;
    assert_eq!(r["ok"], true);
    assert_eq!(r["method"], "click");
    let hello = next_text(&mut dc_rx, "control", "hello").await;
    assert_eq!(hello["permissions"]["input"], false);
    assert_eq!(hello["permissions"]["chat"], true);
    assert!(session.is_authorized());
    session.stop("test").await;
}

/// Without `allow_click` the owner cannot approve on screen (approval mode "somente senha").
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn approval_refused_when_not_allowed() {
    let (ev_tx, _ev_rx) = mpsc::unbounded_channel();
    let session = password_session("s-noclick", Arc::new(AccessKeys::new(8)), false, ev_tx);
    assert!(session.approve(Permissions::default()).await.is_err());
    assert!(!session.is_authorized());
    session.stop("test").await;
}

/// Records what the session asks of the computer.
#[derive(Default)]
struct FakeControls {
    blocked: Arc<Mutex<bool>>,
    release: Mutex<Option<OnLocalRelease>>,
    volume: Mutex<Option<Volume>>,
    /// Changed resolution (`None`: the user's own).
    display: Mutex<Option<(u32, u32)>>,
    restart: Mutex<Option<Comeback>>,
    tracking: Mutex<bool>,
    sites: Mutex<bool>,
    blocked_sites: Mutex<Vec<String>>,
}

struct FakeGuard(Arc<Mutex<bool>>);
impl Drop for FakeGuard {
    fn drop(&mut self) {
        *self.0.lock().unwrap() = false;
    }
}

impl FakeControls {
    fn is_blocked(&self) -> bool {
        *self.blocked.lock().unwrap()
    }
    /// The local user pressed the shortcut.
    fn press_shortcut(&self) {
        self.release.lock().unwrap().take().unwrap()();
    }
}

impl LocalControls for FakeControls {
    fn can_block_input(&self) -> bool {
        true
    }
    fn block_input(&self, on_local_release: OnLocalRelease) -> anyhow::Result<BlockGuard> {
        *self.blocked.lock().unwrap() = true;
        *self.release.lock().unwrap() = Some(on_local_release);
        Ok(Box::new(FakeGuard(self.blocked.clone())))
    }
    fn volume(&self) -> Option<Volume> {
        *self.volume.lock().unwrap()
    }
    fn set_volume(&self, level: Option<u8>, muted: Option<bool>) -> anyhow::Result<()> {
        let mut v = self.volume.lock().unwrap();
        let v = v.as_mut().ok_or_else(|| anyhow::anyhow!("sem áudio"))?;
        v.level = level.unwrap_or(v.level);
        v.muted = muted.unwrap_or(v.muted);
        Ok(())
    }
    fn display(&self, _: i32, _: i32) -> Option<Display> {
        Some(Display {
            current: self.display.lock().unwrap().unwrap_or((1920, 1080)),
            own: (1920, 1080),
            modes: vec![(1920, 1080), (1280, 720)],
        })
    }
    fn set_display(&self, _: i32, _: i32, size: (u32, u32)) -> anyhow::Result<()> {
        anyhow::ensure!(size == (1280, 720), "modo inexistente");
        *self.display.lock().unwrap() = Some(size);
        Ok(())
    }
    fn restore_displays(&self) {
        *self.display.lock().unwrap() = None;
    }
    fn restart_support(&self) -> RestartSupport {
        RestartSupport::Yes
    }
    fn restart(&self, ticket: Comeback) -> anyhow::Result<()> {
        *self.restart.lock().unwrap() = Some(ticket);
        Ok(())
    }
    fn usage(&self, until: Option<String>) -> anyhow::Result<UsageReport> {
        let day = until.unwrap_or("2026-12-29".into());
        Ok(UsageReport {
            tracking: *self.tracking.lock().unwrap(),
            sites: *self.sites.lock().unwrap(),
            today: "2026-12-29".into(),
            days: vec![DayUsage::new(&day)],
        })
    }
    fn block_sites(&self, block: Vec<String>, allow: Vec<String>) -> anyhow::Result<Vec<String>> {
        let mut b = self.blocked_sites.lock().unwrap();
        b.retain(|s| !allow.contains(s));
        b.extend(block);
        Ok(b.clone())
    }
    fn track(&self, what: Track) -> anyhow::Result<()> {
        match what {
            Track::Usage(on) => *self.tracking.lock().unwrap() = on,
            Track::Sites(on) => *self.sites.lock().unwrap() = on,
        }
        Ok(())
    }
}

/// Block of the physical mouse/keyboard and volume: permission, local release and clean-up.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn local_controls_session() {
    let fake = Arc::new(FakeControls::default());
    *fake.volume.lock().unwrap() = Some(Volume {
        level: 80,
        muted: false,
    });
    let access = Arc::new(AccessKeys::new(8));
    let pw = access.temp().unwrap();
    let (ev_tx, mut ev_rx) = mpsc::unbounded_channel();
    let session = password_session_with("s-ctl", access, false, ev_tx, fake.clone());
    let (_viewer, control, _files, mut dc_rx, _rtp) = connect_viewer(&session, &mut ev_rx).await;
    let send = |v: Value| {
        let control = control.clone();
        async move { control.send_text(v.to_string()).await.unwrap() }
    };
    next_text(&mut dc_rx, "control", "auth_required").await;

    // Nothing happens before authentication.
    send(json!({"t":"block_input","on":true})).await;
    send(json!({"t":"volume","level":0})).await;
    send(json!({"t":"auth","password":pw})).await;
    let c = next_text(&mut dc_rx, "control", "controls").await;
    assert_eq!(c["canBlockInput"], true);
    assert_eq!(c["inputBlocked"], false);
    assert_eq!(c["volume"], json!({"level":80,"muted":false}));
    assert!(!fake.is_blocked());

    // Volume: level and mute are independent.
    send(json!({"t":"volume","level":25})).await;
    let volume = json!({"level":25,"muted":false});
    controls_with(&mut dc_rx, json!({"volume": volume})).await;
    send(json!({"t":"volume","muted":true})).await;
    let volume = json!({"level":25,"muted":true});
    controls_with(&mut dc_rx, json!({"volume": volume})).await;

    // Block and unblock from the viewer.
    send(json!({"t":"block_input","on":true})).await;
    controls_with(&mut dc_rx, json!({"inputBlocked": true})).await;
    assert!(fake.is_blocked());
    send(json!({"t":"block_input","on":false})).await;
    controls_with(&mut dc_rx, json!({"inputBlocked": false})).await;
    assert!(!fake.is_blocked());

    // Removing the input permission unblocks, and without it nothing is accepted.
    send(json!({"t":"block_input","on":true})).await;
    controls_with(&mut dc_rx, json!({"inputBlocked": true})).await;
    session
        .set_permissions(Permissions {
            input: false,
            ..Default::default()
        })
        .await;
    assert!(!fake.is_blocked());
    controls_with(&mut dc_rx, json!({"inputBlocked": false})).await;
    send(json!({"t":"block_input","on":true})).await;
    send(json!({"t":"volume","level":99})).await;
    send(json!({"t":"ping","id":1,"ts":1})).await;
    next_text(&mut dc_rx, "control", "pong").await;
    assert!(!fake.is_blocked());
    assert_eq!(fake.volume().unwrap().level, 25);
    session.set_permissions(Permissions::default()).await;
    next_text(&mut dc_rx, "control", "controls").await;

    // Whoever is at the computer has the last word: unblocks and cannot be blocked again.
    send(json!({"t":"block_input","on":true})).await;
    controls_with(&mut dc_rx, json!({"inputBlocked": true})).await;
    fake.press_shortcut();
    let c = controls_with(&mut dc_rx, json!({"reason": "local_release"})).await;
    assert_eq!(c["inputBlocked"], false);
    assert_eq!(c["canBlockInput"], false);
    send(json!({"t":"block_input","on":true})).await;
    controls_with(&mut dc_rx, json!({"inputBlocked": false})).await;
    assert!(!fake.is_blocked());

    let mut seen = vec![];
    while let Ok(ev) = ev_rx.try_recv() {
        if let Ev::Blocked(b) = ev {
            seen.push(b);
        }
    }
    assert_eq!(seen, [true, false, true, false, true, false]);
    session.stop("test").await;
}

/// The time of use is only for whoever proved the permanent password.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn time_of_use_needs_the_permanent_password() {
    for permanent in [false, true] {
        let fake = Arc::new(FakeControls::default());
        let access = Arc::new(AccessKeys::new(8));
        access.set_permanent_hash(Some(hash_password("senha-forte-123").unwrap()));
        let pw = if permanent {
            "senha-forte-123".to_string()
        } else {
            access.temp().unwrap()
        };
        let (ev_tx, mut ev_rx) = mpsc::unbounded_channel();
        let session = password_session_with("s-usage", access, false, ev_tx, fake.clone());
        let (_viewer, control, _files, mut dc_rx, _rtp) =
            connect_viewer(&session, &mut ev_rx).await;
        let send = |v: Value| {
            let control = control.clone();
            async move { control.send_text(v.to_string()).await.unwrap() }
        };
        next_text(&mut dc_rx, "control", "auth_required").await;
        send(json!({"t":"track_usage","on":true})).await; // too early: ignored
        send(json!({"t":"auth","password":pw})).await;
        next_text(&mut dc_rx, "control", "hello").await;
        send(json!({"t":"usage","until":"2026-12-20"})).await;
        let u = next_text(&mut dc_rx, "control", "usage").await;
        if permanent {
            assert_eq!(u["report"]["tracking"], false);
            assert_eq!(u["report"]["days"][0]["day"], "2026-12-20");
            send(json!({"t":"track_usage","on":true})).await;
            let u = next_text(&mut dc_rx, "control", "usage").await;
            assert_eq!(u["report"]["tracking"], true);
            assert_eq!(u["report"]["sites"], false);
            send(json!({"t":"track_sites","on":true})).await;
            let u = next_text(&mut dc_rx, "control", "usage").await;
            assert_eq!(u["report"]["sites"], true);
            send(json!({"t":"blocked_sites","block":["a.com"]})).await;
            let b = next_text(&mut dc_rx, "control", "blocked_sites").await;
            assert_eq!(b, json!({"t":"blocked_sites","sites":["a.com"]}));
            send(json!({"t":"blocked_sites"})).await;
            let b = next_text(&mut dc_rx, "control", "blocked_sites").await;
            assert_eq!(b["sites"], json!(["a.com"]));
        } else {
            send(json!({"t":"track_sites","on":true})).await;
            let u = next_text(&mut dc_rx, "control", "usage").await;
            assert_eq!(u["reason"], "password");
            send(json!({"t":"blocked_sites","block":["a.com"]})).await;
            let b = next_text(&mut dc_rx, "control", "blocked_sites").await;
            assert_eq!(b, json!({"t":"blocked_sites","reason":"password"}));
            assert_eq!(u, json!({"t":"usage","reason":"password"}));
            send(json!({"t":"track_usage","on":true})).await;
            let u = next_text(&mut dc_rx, "control", "usage").await;
            assert_eq!(u["reason"], "password");
        }
        assert_eq!(*fake.tracking.lock().unwrap(), permanent);
        assert_eq!(*fake.sites.lock().unwrap(), permanent);
        assert_eq!(fake.blocked_sites.lock().unwrap().is_empty(), !permanent);
        session.stop("test").await;
    }
}

/// Restart: needs the input permission, and the ticket opens the next session once Windows is
/// back, even on a computer that accepts no password.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn restart_and_come_back() {
    let fake = Arc::new(FakeControls::default());
    let access = Arc::new(AccessKeys::new(8));
    let pw = access.temp().unwrap();
    let (ev_tx, mut ev_rx) = mpsc::unbounded_channel();
    let session = password_session_with("s-restart", access, false, ev_tx, fake.clone());
    let (_viewer, control, _files, mut dc_rx, _rtp) = connect_viewer(&session, &mut ev_rx).await;
    let send = |v: Value| {
        let control = control.clone();
        async move { control.send_text(v.to_string()).await.unwrap() }
    };
    next_text(&mut dc_rx, "control", "auth_required").await;
    send(json!({"t":"restart"})).await;
    send(json!({"t":"auth","password":pw})).await;
    let c = next_text(&mut dc_rx, "control", "controls").await;
    assert_eq!(c["restart"], "yes");
    session
        .set_permissions(Permissions {
            input: false,
            ..Default::default()
        })
        .await;
    send(json!({"t":"restart"})).await;
    send(json!({"t":"ping","id":1,"ts":1})).await;
    next_text(&mut dc_rx, "control", "pong").await;
    assert!(fake.restart.lock().unwrap().is_none(), "not allowed yet");
    session.set_permissions(Permissions::default()).await;

    send(json!({"t":"restart"})).await;
    let c = next_text(&mut dc_rx, "control", "comeback").await;
    assert_eq!(c["after"], "restart");
    let ticket = c["ticket"].as_str().unwrap().to_string();
    session.stop("test").await;

    let access = Arc::new(AccessKeys::new(8));
    access.configure(false, false, 8);
    access.set_comeback(fake.restart.lock().unwrap().take());
    let (ev_tx, mut ev_rx) = mpsc::unbounded_channel();
    let session = password_session("s-back", access, false, ev_tx);
    let (_viewer, control, _files, mut dc_rx, _rtp) = connect_viewer(&session, &mut ev_rx).await;
    next_text(&mut dc_rx, "control", "auth_required").await;
    control
        .send_text(json!({"t":"auth","password":ticket}).to_string())
        .await
        .unwrap();
    let r = next_text(&mut dc_rx, "control", "auth_result").await;
    assert_eq!(r["ok"], true);
    session.stop("test").await;
}

/// The end of the session gives mouse and keyboard back.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn session_end_unblocks_input() {
    let fake = Arc::new(FakeControls::default());
    let access = Arc::new(AccessKeys::new(8));
    let pw = access.temp().unwrap();
    let (ev_tx, mut ev_rx) = mpsc::unbounded_channel();
    let session = password_session_with("s-ctl-end", access, false, ev_tx, fake.clone());
    let (_viewer, control, _files, mut dc_rx, _rtp) = connect_viewer(&session, &mut ev_rx).await;
    next_text(&mut dc_rx, "control", "auth_required").await;
    for m in [
        json!({"t":"auth","password":pw}),
        json!({"t":"block_input","on":true}),
    ] {
        control.send_text(m.to_string()).await.unwrap();
    }
    let c = next_text(&mut dc_rx, "control", "controls").await;
    assert_eq!(c["volume"], Value::Null, "no output device");
    let c = next_text(&mut dc_rx, "control", "controls").await;
    assert_eq!(c["inputBlocked"], true);
    assert!(fake.is_blocked());
    session.stop("test").await;
    assert!(!fake.is_blocked());
}

/// Resolution of the monitor being watched: change, refusal, and back to the user's own at the end.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn display_resolution_session() {
    if std::env::var("DISPLAY").is_err() {
        eprintln!("DISPLAY not set: skipped");
        return;
    }
    let fake = Arc::new(FakeControls::default());
    let access = Arc::new(AccessKeys::new(8));
    let pw = access.temp().unwrap();
    let (ev_tx, mut ev_rx) = mpsc::unbounded_channel();
    let session = password_session_with("s-display", access, false, ev_tx, fake.clone());
    let (_viewer, control, _files, mut dc_rx, _rtp) = connect_viewer(&session, &mut ev_rx).await;
    let send = |v: Value| {
        let control = control.clone();
        async move { control.send_text(v.to_string()).await.unwrap() }
    };
    next_text(&mut dc_rx, "control", "auth_required").await;
    send(json!({"t":"auth","password":pw})).await;
    // Known once the capture has opened the monitor.
    next_text(&mut dc_rx, "control", "monitor_changed").await;
    let c = next_text(&mut dc_rx, "control", "controls").await;
    assert_eq!(c["display"]["current"], json!([1920, 1080]));
    assert_eq!(c["display"]["modes"], json!([[1920, 1080], [1280, 720]]));

    send(json!({"t":"display","size":[1280,720]})).await;
    next_text(&mut dc_rx, "control", "monitor_changed").await;
    let c = next_text(&mut dc_rx, "control", "controls").await;
    assert_eq!(c["display"]["current"], json!([1280, 720]));
    assert_eq!(c["display"]["own"], json!([1920, 1080]));

    send(json!({"t":"display","size":[5,5]})).await;
    let c = next_text(&mut dc_rx, "control", "controls").await;
    assert_eq!(c["reason"], "failed");
    assert_eq!(c["display"]["current"], json!([1280, 720]));

    session.stop("test").await;
    assert_eq!(*fake.display.lock().unwrap(), None, "restored");
}
