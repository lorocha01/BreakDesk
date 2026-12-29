//! App side of the Windows service: see `crate::ipc`.

use std::fs::File;
use std::io::{Read, Write};
use std::time::{Duration, Instant};

use anyhow::{bail, ensure, Context, Result};
use windows::Win32::System::RemoteDesktop::ProcessIdToSessionId;

use super::{desktop, pipe};
use crate::capture::{Capturer, Frame};
use crate::convert::PixelOrder;
use crate::input::InputCmd;
use crate::ipc::*;
use crate::protocol::MonitorInfo;

/// The image crosses a pipe: a protected screen barely moves and does not need more than this.
const FRAME_INTERVAL: Duration = Duration::from_millis(80);
const MAX_FRAME: usize = 256 << 20;

fn helper() -> Result<File> {
    let mut session = 0;
    unsafe { ProcessIdToSessionId(std::process::id(), &mut session) }?;
    pipe::connect(&helper_pipe(session), true)
}

/// Fails right away when the service is not installed.
pub fn call(msg: ServiceMsg) -> Result<ServiceReply> {
    let mut p = pipe::connect(SERVICE_PIPE, true)?;
    write_msg(&mut p, &msg)?;
    let r: ServiceReply = read_msg(&mut p)?;
    if let Some(e) = r.error {
        bail!(e);
    }
    Ok(r)
}

/// Win+L reaches the remote computer, and not this one, until this is dropped. If the app dies,
/// the connection closes and the service puts everything back.
pub struct WinLHeld(#[allow(dead_code)] File);

pub fn hold_win_l() -> Result<WinLHeld> {
    let mut p = pipe::connect(SERVICE_PIPE, true)?;
    write_msg(&mut p, &ServiceMsg::HoldWinL)?;
    let r: ServiceReply = read_msg(&mut p)?;
    if let Some(e) = r.error {
        bail!(e);
    }
    Ok(WinLHeld(p))
}

/// Installs a published version without asking for administrator rights: the service checks the
/// signature again by itself.
pub fn update(installer: &[u8], signature: &str) -> Result<()> {
    let msg = ServiceMsg::Update {
        signature: signature.into(),
        len: installer.len() as u64,
    };
    let mut p = pipe::connect(SERVICE_PIPE, true)?;
    write_msg(&mut p, &msg)?;
    p.write_all(installer)?;
    match read_msg::<ServiceReply>(&mut p) {
        Ok(ServiceReply { error: Some(e), .. }) => bail!(e),
        // No answer: the installer has already stopped the service to replace it.
        Ok(_) | Err(_) => Ok(()),
    }
}

/// Sends the remote input through the service, which reaches windows opened as administrator and
/// the protected screens. Falls back to this process while the service is not there.
#[derive(Default)]
pub struct InputRelay {
    pipe: Option<File>,
    retry_at: Option<Instant>,
}

impl InputRelay {
    /// `false`: not delivered, inject it here.
    pub fn send(&mut self, cmd: &InputCmd) -> bool {
        if self.pipe.is_none() {
            if self.retry_at.is_some_and(|t| Instant::now() < t) {
                return false;
            }
            match helper() {
                Ok(p) => self.pipe = Some(p),
                Err(e) => {
                    tracing::debug!("input through the service: {e:#}");
                    self.retry_at = Some(Instant::now() + Duration::from_secs(2));
                    return false;
                }
            }
        }
        let p = self.pipe.as_mut().unwrap();
        let ok = write_msg(p, &HelperMsg::Input(cmd.clone())).is_ok();
        if !ok {
            self.pipe = None;
        }
        ok
    }
}

/// Captures the protected screens (UAC, lock) through the service.
pub struct ServiceCapturer {
    pipe: File,
    info: MonitorInfo,
    frame: Frame,
    last: Instant,
}

impl ServiceCapturer {
    pub fn open(index: usize) -> Result<Self> {
        let mut c = Self {
            pipe: helper()?,
            info: MonitorInfo {
                index,
                ..Default::default()
            },
            frame: Frame::empty(),
            last: Instant::now(),
        };
        c.fetch()?;
        Ok(c)
    }

    fn fetch(&mut self) -> Result<()> {
        write_msg(
            &mut self.pipe,
            &HelperMsg::Frame {
                monitor: self.info.index,
            },
        )?;
        let h: FrameHeader = read_msg(&mut self.pipe)?;
        if let Some(e) = h.error {
            bail!("serviço: {e}");
        }
        ensure!(
            h.len <= MAX_FRAME && h.stride >= h.width * 4 && h.len >= h.stride * h.height,
            "imagem inválida do serviço"
        );
        self.frame.data.resize(h.len, 0);
        self.pipe.read_exact(&mut self.frame.data)?;
        self.frame.width = h.width;
        self.frame.height = h.height;
        self.frame.stride = h.stride;
        self.frame.order = if h.bgra {
            PixelOrder::Bgra
        } else {
            PixelOrder::Rgba
        };
        let info = h.monitor.context("monitor")?;
        // Same treatment as a mode change in the other backends: open again.
        let moved = self.info.width > 0 && info != self.info;
        self.info = info;
        self.last = Instant::now();
        ensure!(!moved, "o monitor mudou");
        Ok(())
    }
}

impl Capturer for ServiceCapturer {
    fn info(&self) -> &MonitorInfo {
        &self.info
    }
    fn capture(&mut self) -> Result<&Frame> {
        ensure!(desktop::out_of_reach(), "a área de trabalho voltou");
        if self.last.elapsed() >= FRAME_INTERVAL {
            self.fetch()?;
        }
        Ok(&self.frame)
    }
    fn backend(&self) -> &'static str {
        "Serviço"
    }
}
