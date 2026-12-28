//! Controls over the host computer itself, requested by the viewer: blocking the local
//! (physical) mouse and keyboard, and the system output volume.
//!
//! Safety rules enforced here and in the host session:
//! - only *physical* events are blocked; the remote input (injected) keeps working;
//! - whoever is at the computer can always unblock with [`RELEASE_HOTKEY`] (and Windows never
//!   lets anyone block Ctrl+Alt+Del);
//! - the block lives in a guard: dropping it, or the process dying, unblocks.

use std::any::Any;
use std::collections::HashSet;

/// Shortcut that unblocks from the physical keyboard, as shown to the local user.
pub const RELEASE_HOTKEY: &str = "Ctrl+Alt+L";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Volume {
    /// 0..=100
    pub level: u8,
    pub muted: bool,
}

/// Keeps the block active while alive.
pub type BlockGuard = Box<dyn Any + Send>;
pub type OnLocalRelease = Box<dyn FnOnce() + Send>;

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
