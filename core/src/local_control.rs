//! Controls over the host computer itself, requested by the viewer: blocking the local
//! (physical) mouse and keyboard, the system output volume and the monitor resolution.
//!
//! Safety rules enforced here and in the host session:
//! - only *physical* events are blocked; the remote input (injected) keeps working;
//! - whoever is at the computer can always unblock with [`RELEASE_HOTKEY`] (and Windows never
//!   lets anyone block Ctrl+Alt+Del);
//! - the block lives in a guard: dropping it, or the process dying, unblocks.

use std::any::Any;
use std::collections::HashSet;

use crate::ipc::Comeback;
use crate::protocol::RestartSupport;
use crate::usage::{Track, UsageReport};
use parking_lot::Mutex;
use std::time::{Duration, Instant};

/// Shortcut that unblocks from the physical keyboard, as shown to the local user.
pub const RELEASE_HOTKEY: &str = "Ctrl+Alt+L";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Volume {
    /// 0..=100
    pub level: u8,
    pub muted: bool,
}

pub type Size = (u32, u32);

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Display {
    pub current: Size,
    /// What the user has configured; the session goes back to it when it ends.
    pub own: Size,
    /// Largest first.
    pub modes: Vec<Size>,
}

/// Sorted, without duplicates (each size repeats per refresh rate) nor sizes too small to use.
pub fn tidy_modes(modes: impl Iterator<Item = Size>) -> Vec<Size> {
    let mut v: Vec<Size> = modes.filter(|m| m.0 >= 1024 && m.1 >= 600).collect();
    v.sort_unstable_by_key(|&(w, h)| std::cmp::Reverse((u64::from(w) * u64::from(h), w)));
    v.dedup();
    v
}

/// Keeps the block active while alive.
pub type BlockGuard = Box<dyn Any + Send>;
pub type OnLocalRelease = Box<dyn FnOnce() + Send>;

static RESTART_ASKED: Mutex<Option<Instant>> = Mutex::new(None);

/// Windows is about to restart: no new session until then. Expires in case someone cancels it.
pub fn restarting() -> bool {
    RESTART_ASKED
        .lock()
        .is_some_and(|t| t.elapsed() < Duration::from_secs(120))
}

/// Platform operations, behind a trait so the session rules can be tested without Windows.
/// Every method may block for a few milliseconds: call from a blocking thread.
pub trait LocalControls: Send + Sync + 'static {
    fn can_block_input(&self) -> bool;
    /// `on_local_release` runs once if the local user presses [`RELEASE_HOTKEY`]; by then the
    /// block is already off. It must not drop the guard itself.
    fn block_input(&self, on_local_release: OnLocalRelease) -> anyhow::Result<BlockGuard>;
    /// `None` when there is no output device or the platform is not supported.
    fn volume(&self) -> Option<Volume>;
    fn set_volume(&self, level: Option<u8>, muted: Option<bool>) -> anyhow::Result<()>;
    /// Monitor whose top-left corner is at `(x, y)`; `None` if it cannot be changed.
    fn display(&self, _x: i32, _y: i32) -> Option<Display> {
        None
    }
    fn set_display(&self, _x: i32, _y: i32, _size: Size) -> anyhow::Result<()> {
        anyhow::bail!("troca de resolução disponível só no Windows")
    }
    /// Gives every monitor its own resolution back.
    fn restore_displays(&self) {}
    /// Whether this computer can restart and be reached again without anyone in front of it.
    fn restart_support(&self) -> RestartSupport {
        RestartSupport::No
    }
    /// Restarts in a few seconds, keeping the ticket for whoever asked.
    fn restart(&self, _ticket: Comeback) -> anyhow::Result<()> {
        anyhow::bail!("reinício disponível só com o serviço do BreakDesk")
    }
    /// Time of use of the seven days ending in `until` (without it, today).
    fn usage(&self, _until: Option<String>) -> anyhow::Result<UsageReport> {
        anyhow::bail!("tempo de uso disponível só com o serviço do BreakDesk")
    }
    fn track(&self, _what: Track) -> anyhow::Result<()> {
        anyhow::bail!("tempo de uso disponível só com o serviço do BreakDesk")
    }
    /// Changes the sites this computer does not open and answers with all of them.
    fn block_sites(&self, _block: Vec<String>, _allow: Vec<String>) -> anyhow::Result<Vec<String>> {
        anyhow::bail!("bloqueio de sites disponível só com o serviço do BreakDesk")
    }
}

/// The real computer.
pub struct SystemControls;

#[cfg(windows)]
impl LocalControls for SystemControls {
    fn can_block_input(&self) -> bool {
        true
    }
    fn block_input(&self, on_local_release: OnLocalRelease) -> anyhow::Result<BlockGuard> {
        crate::win::block::start(on_local_release)
    }
    fn volume(&self) -> Option<Volume> {
        crate::win::volume::get()
            .map_err(|e| tracing::debug!("volume: {e}"))
            .ok()
    }
    fn set_volume(&self, level: Option<u8>, muted: Option<bool>) -> anyhow::Result<()> {
        crate::win::volume::set(level, muted)
    }
    fn display(&self, x: i32, y: i32) -> Option<Display> {
        crate::win::display::get(x, y)
            .map_err(|e| tracing::debug!("display: {e}"))
            .ok()
    }
    fn set_display(&self, x: i32, y: i32, size: Size) -> anyhow::Result<()> {
        crate::win::display::set(x, y, size)
    }
    fn restore_displays(&self) {
        crate::win::display::restore();
    }
    fn restart_support(&self) -> RestartSupport {
        match crate::win::service::call(crate::ipc::ServiceMsg::Status) {
            Ok(s) if s.is_server => RestartSupport::Server,
            Ok(_) => RestartSupport::Yes,
            Err(_) => RestartSupport::No,
        }
    }
    fn restart(&self, ticket: Comeback) -> anyhow::Result<()> {
        crate::win::service::call(crate::ipc::ServiceMsg::Restart(ticket))?;
        *RESTART_ASKED.lock() = Some(Instant::now());
        Ok(())
    }
    fn usage(&self, until: Option<String>) -> anyhow::Result<UsageReport> {
        crate::win::service::call(crate::ipc::ServiceMsg::Usage(until))?
            .usage
            .ok_or_else(|| anyhow::anyhow!("sem resposta"))
    }
    fn block_sites(&self, block: Vec<String>, allow: Vec<String>) -> anyhow::Result<Vec<String>> {
        let msg = crate::ipc::ServiceMsg::BlockSites { block, allow };
        crate::win::service::call(msg).map(|r| r.blocked)
    }
    fn track(&self, what: Track) -> anyhow::Result<()> {
        use crate::ipc::ServiceMsg::{TrackSites, TrackUsage};
        crate::win::service::call(match what {
            Track::Usage(on) => TrackUsage(on),
            Track::Sites(on) => TrackSites(on),
        })
        .map(drop)
    }
}

#[cfg(not(windows))]
impl LocalControls for SystemControls {
    fn can_block_input(&self) -> bool {
        false
    }
    fn block_input(&self, _: OnLocalRelease) -> anyhow::Result<BlockGuard> {
        anyhow::bail!("bloqueio de entrada disponível só no Windows")
    }
    fn volume(&self) -> Option<Volume> {
        None
    }
    fn set_volume(&self, _: Option<u8>, _: Option<bool>) -> anyhow::Result<()> {
        anyhow::bail!("controle de volume disponível só no Windows")
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Verdict {
    Pass,
    Swallow,
    /// The local user pressed the release shortcut.
    Release,
}

/// Decides what happens to each event while blocked. Pure logic, used by the Windows hooks.
///
/// Only swallows the "up" of what it swallowed "down": a key or button that was already held
/// when the block started is still released normally, so nothing stays stuck.
#[derive(Default)]
pub struct BlockFilter {
    keys: HashSet<u32>,
    buttons: HashSet<u32>,
    ctrl: HashSet<u32>,
    alt: HashSet<u32>,
}

const VK_L: u32 = 0x4C;

impl BlockFilter {
    /// `vk`: Windows virtual key code. `injected`: produced by software (the remote input).
    pub fn key(&mut self, vk: u32, down: bool, injected: bool) -> Verdict {
        if injected {
            return Verdict::Pass;
        }
        let modifier = match vk {
            0x11 | 0xA2 | 0xA3 => Some(&mut self.ctrl),
            0x12 | 0xA4 | 0xA5 => Some(&mut self.alt),
            _ => None,
        };
        if let Some(set) = modifier {
            if down {
                set.insert(vk);
            } else {
                set.remove(&vk);
            }
        }
        if down {
            if vk == VK_L && !self.ctrl.is_empty() && !self.alt.is_empty() {
                return Verdict::Release;
            }
            self.keys.insert(vk);
            Verdict::Swallow
        } else if self.keys.remove(&vk) {
            Verdict::Swallow
        } else {
            Verdict::Pass
        }
    }

    /// `button`: `None` for movement and wheel, `Some((id, down))` for buttons.
    pub fn mouse(&mut self, button: Option<(u32, bool)>, injected: bool) -> Verdict {
        if injected {
            return Verdict::Pass;
        }
        match button {
            Some((b, true)) => {
                self.buttons.insert(b);
                Verdict::Swallow
            }
            Some((b, false)) if !self.buttons.remove(&b) => Verdict::Pass,
            _ => Verdict::Swallow,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn modes_are_unique_and_largest_first() {
        let m = [
            (1920, 1080),
            (640, 480),
            (1280, 720),
            (1920, 1080),
            (1920, 1200),
            (1024, 768),
        ];
        assert_eq!(
            tidy_modes(m.into_iter()),
            [(1920, 1200), (1920, 1080), (1280, 720), (1024, 768)]
        );
    }

    const CTRL: u32 = 0xA2;
    const ALT: u32 = 0xA4;

    #[test]
    fn blocks_physical_and_passes_remote_input() {
        let mut f = BlockFilter::default();
        assert_eq!(f.key(0x41, true, false), Verdict::Swallow);
        assert_eq!(f.key(0x41, false, false), Verdict::Swallow);
        assert_eq!(f.key(0x41, true, true), Verdict::Pass);
        assert_eq!(f.mouse(None, false), Verdict::Swallow);
        assert_eq!(f.mouse(None, true), Verdict::Pass);
        assert_eq!(f.mouse(Some((0, true)), false), Verdict::Swallow);
        assert_eq!(f.mouse(Some((0, false)), false), Verdict::Swallow);
    }

    #[test]
    fn keys_held_before_the_block_are_released() {
        let mut f = BlockFilter::default();
        assert_eq!(f.key(0x41, false, false), Verdict::Pass);
        assert_eq!(f.mouse(Some((0, false)), false), Verdict::Pass);
    }

    #[test]
    fn local_shortcut_releases() {
        let mut f = BlockFilter::default();
        assert_eq!(f.key(CTRL, true, false), Verdict::Swallow);
        assert_eq!(f.key(VK_L, true, false), Verdict::Swallow); // Ctrl+L alone does not
        assert_eq!(f.key(VK_L, false, false), Verdict::Swallow);
        assert_eq!(f.key(ALT, true, false), Verdict::Swallow);
        assert_eq!(f.key(VK_L, true, false), Verdict::Release);
    }

    #[test]
    fn remote_keys_never_trigger_the_shortcut() {
        let mut f = BlockFilter::default();
        f.key(CTRL, true, true);
        f.key(ALT, true, true);
        assert_eq!(f.key(VK_L, true, false), Verdict::Swallow);
        f.key(CTRL, true, false);
        f.key(ALT, true, false);
        assert_eq!(f.key(VK_L, true, true), Verdict::Pass);
    }

    #[test]
    fn released_modifier_does_not_count() {
        let mut f = BlockFilter::default();
        f.key(CTRL, true, false);
        f.key(ALT, true, false);
        f.key(CTRL, false, false);
        assert_eq!(f.key(VK_L, true, false), Verdict::Swallow);
    }
}
