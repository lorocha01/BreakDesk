//! Runs as SYSTEM inside a user's session and lends the app what a normal program cannot do:
//! drawing from the protected screens and typing into them and into administrator windows.

use std::fs::File;
use std::io::Write;
use std::time::Duration;

use anyhow::{ensure, Result};
use breakdesk_core::capture::{open_capturer, Capturer};
use breakdesk_core::convert::PixelOrder;
use breakdesk_core::input::Injector;
use breakdesk_core::ipc::*;
use breakdesk_core::win::{desktop, pipe};
use windows::Win32::UI::HiDpi::*;

use crate::{session, usage};

/// Coordinates and images in real pixels, on whichever desktop is in use.
pub fn prepare_process() {
    let _ = unsafe { SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2) };
    desktop::follow_input_desktop();
}

pub fn run() -> Result<()> {
    prepare_process();
    let session = session::current()?;
    let mut listener = pipe::Listener::new(&helper_pipe(session), pipe::SYSTEM_SDDL)?;
    std::thread::spawn(usage::watch);
    tracing::info!("auxiliar pronto na sessão {session}");
    loop {
        let conn = match listener.accept() {
            Ok(c) => c,
            Err(e) => {
                tracing::warn!("{e:#}");
                std::thread::sleep(Duration::from_millis(500));
                continue;
            }
        };
        std::thread::spawn(move || {
            let r = pipe::check_client(&conn, &["BreakDesk.exe"]).and_then(|peer| {
                ensure!(peer.session == session, "cliente de outra sessão");
                serve(conn)
            });
            if let Err(e) = r {
                tracing::warn!("conexão recusada: {e:#}");
            }
        });
    }
}

fn serve(mut conn: File) -> Result<()> {
    let mut input = Injector::default();
    let mut screen = Screen::default();
    // Any error is the app going away.
    while let Ok(msg) = read_msg::<HelperMsg>(&mut conn) {
        match msg {
            HelperMsg::Input(cmd) => input.handle(cmd),
            HelperMsg::Frame { monitor } => {
                if screen.send(monitor, &mut conn).is_err() {
                    break;
                }
            }
        }
    }
    input.release();
    Ok(())
}

#[derive(Default)]
struct Screen {
    capturer: Option<Box<dyn Capturer>>,
    monitor: usize,
}

impl Screen {
    fn send(&mut self, monitor: usize, out: &mut impl Write) -> Result<()> {
        if self.monitor != monitor {
            self.capturer = None;
            self.monitor = monitor;
        }
        // While Windows switches desktops the first attempts fail.
        let mut error = String::new();
        for _ in 0..15 {
            match self.grab() {
                Ok((header, data)) => {
                    write_msg(out, &header)?;
                    return Ok(out.write_all(data)?);
                }
                Err(e) => error = format!("{e:#}"),
            }
            self.capturer = None;
            std::thread::sleep(Duration::from_millis(60));
        }
        tracing::warn!("captura: {error}");
        let header = FrameHeader {
            error: Some(error),
            ..Default::default()
        };
        Ok(write_msg(out, &header)?)
    }

    fn grab(&mut self) -> Result<(FrameHeader, &[u8])> {
        let c = match self.capturer.take() {
            Some(c) => c,
            None => {
                let c = open_capturer(self.monitor)?;
                tracing::info!("captura {} do monitor {}", c.backend(), self.monitor);
                c
            }
        };
        let c = self.capturer.insert(c);
        let info = c.info().clone();
        let f = c.capture()?;
        let header = FrameHeader {
            error: None,
            monitor: Some(info),
            width: f.width,
            height: f.height,
            stride: f.stride,
            bgra: f.order == PixelOrder::Bgra,
            len: f.data.len(),
        };
        Ok((header, &f.data))
    }
}
