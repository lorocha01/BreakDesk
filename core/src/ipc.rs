//! Messages between the app and the Windows service. Each one is a length and a JSON body;
//! images and installers follow as raw bytes.

use std::io::{self, Read, Write};

use serde::{de::DeserializeOwned, Deserialize, Serialize};

use crate::input::InputCmd;
use crate::protocol::MonitorInfo;
use crate::usage::UsageReport;

pub const SERVICE_PIPE: &str = r"\\.\pipe\BreakDesk-servico";
/// One helper per Windows session.
pub fn helper_pipe(session: u32) -> String {
    format!(r"\\.\pipe\BreakDesk-tela-{session}")
}

const MAX_JSON: usize = 1 << 20;

pub fn write_msg<T: Serialize>(w: &mut impl Write, msg: &T) -> io::Result<()> {
    let body = serde_json::to_vec(msg)?;
    if body.len() > MAX_JSON {
        return Err(io::Error::other("mensagem grande demais"));
    }
    let mut out = Vec::with_capacity(4 + body.len());
    out.extend_from_slice(&(body.len() as u32).to_le_bytes());
    out.extend_from_slice(&body);
    w.write_all(&out)
}

pub fn read_msg<T: DeserializeOwned>(r: &mut impl Read) -> io::Result<T> {
    let mut len = [0u8; 4];
    r.read_exact(&mut len)?;
    let len = u32::from_le_bytes(len) as usize;
    if len > MAX_JSON {
        return Err(io::Error::other("mensagem grande demais"));
    }
    let mut body = vec![0; len];
    r.read_exact(&mut body)?;
    Ok(serde_json::from_slice(&body)?)
}

/// App → helper. The first message decides what the connection is for.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub enum HelperMsg {
    /// Nothing comes back. Closing the connection releases every key.
    Input(InputCmd),
    /// Answered with [`FrameHeader`] and `len` bytes.
    Frame { monitor: usize },
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct FrameHeader {
    pub error: Option<String>,
    pub monitor: Option<MonitorInfo>,
    pub width: usize,
    pub height: usize,
    pub stride: usize,
    pub bgra: bool,
    pub len: usize,
}

/// What the service needs to keep this computer reachable while nobody is logged on.
#[derive(Clone, Serialize, Deserialize, PartialEq)]
pub struct Unattended {
    /// Device key: the login screen answers with the same ID.
    pub key: String,
    pub server_url: String,
    pub name: String,
    /// Only when the owner's settings accept the permanent password.
    pub permanent_hash: Option<String>,
    pub allowed_device_ids: Vec<String>,
    pub force_relay: bool,
    pub fps: u32,
}

/// Lets one technician come back once after a restart that they asked for, without the owner
/// having to approve again. Only the hash of the ticket is stored.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct Comeback {
    pub viewer_id: String,
    pub hash: String,
    pub expires_ms: i64,
}

#[derive(Serialize, Deserialize)]
pub enum ServiceMsg {
    Status,
    Configure(Unattended),
    /// Ctrl+Alt+Del.
    SecureAttention,
    /// Restarts Windows, keeping a ticket for the technician who asked.
    Restart(Comeback),
    Comeback,
    ForgetComeback,
    /// Win+L does not lock the computer of whoever asks while the connection stays open.
    HoldWinL,
    /// Time of use of the seven days ending in this one (without it, today).
    Usage(Option<String>),
    /// Starts or stops recording the time of use.
    TrackUsage(bool),
    /// Starts or stops recording the sites too.
    TrackSites(bool),
    /// Changes the sites this computer does not open; with both empty, only answers with them.
    BlockSites {
        block: Vec<String>,
        allow: Vec<String>,
    },
    /// Followed by `len` bytes: a published installer and its signature.
    Update {
        signature: String,
        len: u64,
    },
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct ServiceReply {
    pub error: Option<String>,
    pub version: String,
    /// This computer runs the BreakDesk server, which only starts after someone logs on.
    pub is_server: bool,
    pub comeback: Option<Comeback>,
    /// The time of use of this computer is being recorded.
    #[serde(default)]
    pub tracking: bool,
    /// And the sites.
    #[serde(default)]
    pub sites: bool,
    /// Only in the answer to `BlockSites`.
    #[serde(default)]
    pub blocked: Vec<String>,
    #[serde(default)]
    pub usage: Option<UsageReport>,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn frames_messages_and_refuses_oversized_ones() {
        let mut buf = Vec::new();
        let sent = HelperMsg::Input(InputCmd::Combo(vec!["ControlLeft".into(), "KeyC".into()]));
        write_msg(&mut buf, &sent).unwrap();
        write_msg(&mut buf, &HelperMsg::Frame { monitor: 1 }).unwrap();
        let mut r = &buf[..];
        assert!(matches!(
            read_msg::<HelperMsg>(&mut r).unwrap(),
            HelperMsg::Input(InputCmd::Combo(c)) if c.len() == 2
        ));
        assert!(matches!(
            read_msg::<HelperMsg>(&mut r).unwrap(),
            HelperMsg::Frame { monitor: 1 }
        ));
        assert!(read_msg::<HelperMsg>(&mut r).is_err());
        assert!(read_msg::<HelperMsg>(&mut &[255u8, 255, 255, 255][..]).is_err());
    }
}
