//! breakdesk-hostd — headless unattended host agent.
//!
//! Registers this machine with a BreakDesk server, keeps a signaling connection open and accepts
//! every request in password mode; the viewer must then authenticate end-to-end with the configured
//! password over the encrypted data channel. Nobody is in front of the screen, so there is no
//! on-screen approval and no temporary password: only the permanent one.
//!
//! `--selftest N` captures and encodes N frames locally (no server) and prints timings.

use anyhow::{anyhow, bail, Result};
use clap::Parser;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Instant;

use breakdesk_core::agent::{Agent, AgentConfig};
use breakdesk_core::auth::{hash_password, AccessKeys};
use breakdesk_core::identity::Identity;
use breakdesk_core::protocol::{Permissions, QualityPreset};
use breakdesk_core::settings::Store;

#[derive(Parser, Debug)]
#[command(
    name = "breakdesk-hostd",
    version,
    about = "BreakDesk headless unattended host agent"
)]
struct Args {
    /// Server base URL (http(s)://host:port)
    #[arg(
        long,
        env = "BREAKDESK_SERVER",
        default_value = "http://localhost:8080"
    )]
    server: String,
    /// Directory for the device key, audit log and received files
    #[arg(
        long,
        env = "BREAKDESK_DATA_DIR",
        default_value = "./breakdesk-hostd-data"
    )]
    data_dir: PathBuf,
    /// Unattended-access password (min. 8 chars). Prefer the BREAKDESK_PASSWORD env var.
    #[arg(long, env = "BREAKDESK_PASSWORD", hide_env_values = true)]
    password: Option<String>,
    /// Device name shown to viewers
    #[arg(long, env = "BREAKDESK_NAME")]
    name: Option<String>,
    /// Only these viewer IDs may connect (repeatable or comma-separated)
    #[arg(long, value_delimiter = ',')]
    allow: Vec<String>,
    /// Folder for uploaded files (default: <data-dir>/received)
    #[arg(long)]
    receive_dir: Option<PathBuf>,
    #[arg(long, default_value_t = 30)]
    fps: u32,
    /// Disable remote input (view-only)
    #[arg(long)]
    view_only: bool,
    /// Only use the relay (TURN): hides this computer's IP; works where only TURN/TLS 443 is open
    #[arg(long, env = "BREAKDESK_FORCE_RELAY")]
    force_relay: bool,
    /// Capture+encode N frames locally and exit (no server)
    #[arg(long, value_name = "FRAMES")]
    selftest: Option<u32>,
}

#[tokio::main]
async fn main() -> Result<()> {
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env().unwrap_or_else(|_| {
                "info,webrtc=warn,webrtc_ice=error,webrtc_sctp=warn,webrtc_dtls=warn".into()
            }),
        )
        .with_writer(std::io::stderr)
        .init();
    let args = Args::parse();
    if let Some(n) = args.selftest {
        return selftest(n.max(1));
    }
    let password = args
        .password
        .clone()
        .ok_or_else(|| anyhow!("--password or BREAKDESK_PASSWORD is required"))?;
    if password.chars().count() < 8 {
        bail!("password must have at least 8 characters");
    }
    // Permanent password only: there is no screen to show a temporary one.
    let access = AccessKeys::default();
    access.configure(false, true, 8);
    access.set_permanent_hash(Some(hash_password(&password)?));
    let agent = Agent::new(AgentConfig {
        identity: Arc::new(Identity::load_or_create(&args.data_dir)?),
        store: Arc::new(Store::new(&args.data_dir)?),
        access: Arc::new(access),
        name: args.name.unwrap_or_else(breakdesk_core::hostname),
        server: args.server,
        discover: false,
        allowed_device_ids: args.allow,
        permissions: Permissions {
            input: !args.view_only,
            files: true,
            chat: true,
        },
        receive_dir: args
            .receive_dir
            .unwrap_or_else(|| args.data_dir.join("received")),
        fps: args.fps,
        force_relay: args.force_relay,
        login_screen: false,
        on_authorized: None,
    })?;
    let (_keep, stop) = tokio::sync::watch::channel(None);
    agent.run(stop).await
}

/// Captures and encodes `frames` frames with the same backends a session would pick, and checks
/// the bitstream. Run on a real machine (e.g. Windows CI) to verify DXGI / Media Foundation.
fn selftest(frames: u32) -> Result<()> {
    use breakdesk_core::capture::{list_monitors, open_capturer};
    use breakdesk_core::convert::{to_i420, I420Frame};
    use breakdesk_core::encoder::{nal_types, open_encoder, EncoderParams};
    use breakdesk_core::host::stream::encode_size;

    let monitors = list_monitors()?;
    for m in &monitors {
        println!(
            "monitor #{} {:?} {}x{} @({},{}) scale={} primary={}",
            m.index, m.name, m.width, m.height, m.x, m.y, m.scale, m.primary
        );
    }
    let mut cap = open_capturer(0)?;
    println!("capture backend: {}", cap.backend());
    let mut frame = I420Frame::new();
    let mut enc = None;
    let (mut total, mut produced, mut keyframes, mut t_cap, mut t_conv, mut t_enc) =
        (0usize, 0u32, 0u32, 0f64, 0f64, 0f64);
    let mut first_checked = false;
    let mut idr_requested_at: Option<u32> = None;
    let mut idr_after_request = false;
    let start = Instant::now();
    for i in 0..frames {
        let t0 = Instant::now();
        let raw = cap.capture()?;
        let t1 = Instant::now();
        let (rw, rh) = (raw.width, raw.height);
        let (w, h) = encode_size(rw as u32, rh as u32, QualityPreset::Balanced, (0, 0));
        to_i420(
            &raw.data, rw, rh, raw.stride, raw.order, w as usize, h as usize, &mut frame,
        );
        let t2 = Instant::now();
        let e = match &mut enc {
            Some(e) => e,
            None => {
                let e = open_encoder(EncoderParams {
                    width: w,
                    height: h,
                    bitrate_bps: 4_000_000,
                    fps: 30,
                })?;
                println!("encoder backend: {}", e.backend());
                enc.insert(e)
            }
        };
        if i == frames / 2 && frames >= 10 {
            e.request_keyframe();
            idr_requested_at = Some(i);
        }
        let out = e.encode(&frame)?;
        let t3 = Instant::now();
        t_cap += (t1 - t0).as_secs_f64();
        t_conv += (t2 - t1).as_secs_f64();
        t_enc += (t3 - t2).as_secs_f64();
        if out.is_empty() {
            println!("frame {i}: no output yet");
        }
        for f in out {
            let types: Vec<u8> = nal_types(&f.data).collect();
            if !(f.data.starts_with(&[0, 0, 1]) || f.data.starts_with(&[0, 0, 0, 1])) {
                bail!("frame {i}: not Annex-B");
            }
            if !first_checked {
                first_checked = true;
                if !(f.keyframe && types.contains(&7) && types.contains(&8) && types.contains(&5)) {
                    bail!("first access unit must be an IDR with SPS/PPS (NAL types {types:?})");
                }
            }
            if f.keyframe && idr_requested_at.is_some() {
                idr_after_request = true;
            }
            total += f.data.len();
            produced += 1;
            keyframes += f.keyframe as u32;
            if i < 3 || f.keyframe {
                println!(
                    "frame {i}: {rw}x{rh} -> {w}x{h} {} bytes NAL {types:?}{}",
                    f.data.len(),
                    if f.keyframe { " (IDR)" } else { "" }
                );
            }
        }
    }
    if !first_checked {
        bail!("encoder produced no output");
    }
    if idr_requested_at.is_some() && !idr_after_request {
        bail!("encoder ignored the keyframe request");
    }
    let secs = start.elapsed().as_secs_f64();
    let n = frames as f64;
    println!(
        "SELFTEST OK frames={frames} produced={produced} bytes={total} keyframes={keyframes} fps={:.1} capture={:.1}ms convert={:.1}ms encode={:.1}ms",
        n / secs,
        t_cap / n * 1000.0,
        t_conv / n * 1000.0,
        t_enc / n * 1000.0
    );
    Ok(())
}
