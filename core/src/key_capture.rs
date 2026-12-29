//! While the technician is working on the remote screen, the whole keyboard belongs to it,
//! including what Windows would otherwise use for itself (Win+R, Alt+Tab, Ctrl+Esc). This part
//! decides what to do with each key; `win::keys` installs the hook.

use std::collections::HashSet;

use crate::keymap::KEYS;

const VK_CANCEL: u32 = 0x03;
const VK_PAUSE: u32 = 0x13;
const VK_SNAPSHOT: u32 = 0x2C;
const VK_LWIN: u32 = 0x5B;
const VK_RWIN: u32 = 0x5C;
const VK_NUMLOCK: u32 = 0x90;
const VK_RSHIFT: u32 = 0xA1;
/// Text typed by another program: the character comes in place of the scancode.
const VK_PACKET: u32 = 0xE7;
/// Keys Windows makes up by itself (the Ctrl of AltGr, the Shift around the numeric keypad).
const MADE_UP: u32 = 0x200;

/// DOM code of a key as the low-level hook reports it. `None`: leave it to this computer.
fn code_of(vk: u32, scan: u32, extended: bool) -> Option<&'static str> {
    if vk == VK_PACKET {
        return None;
    }
    // The hook reports these with scancodes of other keys, or with none.
    let special = match vk {
        VK_LWIN => "MetaLeft",
        VK_RWIN => "MetaRight",
        VK_PAUSE | VK_CANCEL => "Pause",
        VK_SNAPSHOT => "PrintScreen",
        VK_NUMLOCK => "NumLock",
        VK_RSHIFT => "ShiftRight",
        _ => "",
    };
    if !special.is_empty() {
        return Some(special);
    }
    let scan = u16::try_from(scan)
        .ok()
        .filter(|s| (1..0x100).contains(s))?;
    let scan = if extended { 0xE000 | scan } else { scan };
    let code = KEYS.iter().find(|k| k.win_scan == scan)?.code;
    // Volume, media and power buttons keep working here.
    let local = [
        "Audio", "Media", "Browser", "Launch", "Power", "Sleep", "WakeUp",
    ];
    (!local.iter().any(|p| code.starts_with(p))).then_some(code)
}

#[derive(Debug, PartialEq, Eq)]
pub enum Taken {
    /// Not ours: Windows goes on as usual.
    Pass,
    /// Nobody gets it.
    Drop,
    /// Only the remote computer gets it.
    Send(&'static str, bool),
}

#[derive(Default)]
pub struct KeyCapture {
    held: HashSet<&'static str>,
}

impl KeyCapture {
    /// `active`: our window is in front. A key goes up on the side where it went down.
    pub fn event(&mut self, vk: u32, scan: u32, extended: bool, down: bool, active: bool) -> Taken {
        if vk != VK_PACKET && scan & MADE_UP != 0 {
            return if active { Taken::Drop } else { Taken::Pass };
        }
        let Some(code) = code_of(vk, scan, extended) else {
            return Taken::Pass;
        };
        if down && active {
            self.held.insert(code);
            Taken::Send(code, true)
        } else if !down && self.held.remove(code) {
            Taken::Send(code, false)
        } else {
            Taken::Pass
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names_the_keys_the_hook_reports() {
        for (vk, scan, ext, code) in [
            (0x5B, 0x5B, true, "MetaLeft"),
            (0x52, 0x13, false, "KeyR"),
            (0x4C, 0x26, false, "KeyL"),
            (0x09, 0x0F, false, "Tab"),
            (0xA4, 0x38, false, "AltLeft"),
            (0xA5, 0x38, true, "AltRight"),
            (0xA3, 0x1D, true, "ControlRight"),
            // Reported as an extended key, or with the scancode of another one.
            (0xA1, 0x36, true, "ShiftRight"),
            (0x90, 0x45, true, "NumLock"),
            (0x13, 0x45, false, "Pause"),
            (0x2C, 0x54, false, "PrintScreen"),
            (0x25, 0x4B, true, "ArrowLeft"),
            (0x64, 0x4B, false, "Numpad4"),
            (0x0D, 0x1C, true, "NumpadEnter"),
            // Brazilian keyboard: "/ ?" and the keypad's "."
            (0xC1, 0x73, false, "IntlRo"),
            (0xC2, 0x7E, false, "NumpadComma"),
        ] {
            assert_eq!(code_of(vk, scan, ext), Some(code));
        }
        // Text sent by other programs, and volume keys.
        assert_eq!(code_of(VK_PACKET, 0x41, false), None);
        assert_eq!(code_of(0x41, 0, false), None);
        assert_eq!(code_of(0xAF, 0x30, true), None);
    }

    #[test]
    fn keys_go_up_where_they_went_down() {
        let mut c = KeyCapture::default();
        let win = |c: &mut KeyCapture, down, active| c.event(0x5B, 0x5B, true, down, active);
        // Pressed here before the capture: released here.
        assert_eq!(win(&mut c, true, false), Taken::Pass);
        assert_eq!(win(&mut c, false, true), Taken::Pass);
        // Win+R, with the window losing the focus in the middle.
        assert_eq!(win(&mut c, true, true), Taken::Send("MetaLeft", true));
        let r = c.event(0x52, 0x13, false, true, true);
        assert_eq!(r, Taken::Send("KeyR", true));
        assert_eq!(win(&mut c, false, false), Taken::Send("MetaLeft", false));
        assert_eq!(win(&mut c, false, false), Taken::Pass);
        // AltGr: only the real key.
        assert_eq!(c.event(0xA2, 0x21D, false, true, true), Taken::Drop);
        let alt = c.event(0xA5, 0x38, true, true, true);
        assert_eq!(alt, Taken::Send("AltRight", true));
    }
}
