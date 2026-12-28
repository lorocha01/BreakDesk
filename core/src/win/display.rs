//! Resolution of a monitor. Changes are temporary (`CDS_FULLSCREEN`): nothing is written to the
//! registry, so a restart — or [`restore`] — always brings the user's own mode back.

use anyhow::{anyhow, bail, Result};
use windows::core::PCWSTR;
use windows::Win32::Graphics::Gdi::*;

use crate::local_control::{Display, Size};

fn mode(device: &[u16], n: ENUM_DISPLAY_SETTINGS_MODE) -> Option<DEVMODEW> {
    let mut m = DEVMODEW {
        dmSize: std::mem::size_of::<DEVMODEW>() as u16,
        ..Default::default()
    };
    unsafe { EnumDisplaySettingsW(PCWSTR(device.as_ptr()), n, &mut m) }
        .as_bool()
        .then_some(m)
}

fn size(m: &DEVMODEW) -> Size {
    (m.dmPelsWidth, m.dmPelsHeight)
}

/// Name (`\\.\DISPLAYn`, NUL-terminated) of the monitor whose top-left corner is at `(x, y)`.
fn device_at(x: i32, y: i32) -> Result<Vec<u16>> {
    for i in 0.. {
        let mut d = DISPLAY_DEVICEW {
            cb: std::mem::size_of::<DISPLAY_DEVICEW>() as u32,
            ..Default::default()
        };
        if !unsafe { EnumDisplayDevicesW(PCWSTR::null(), i, &mut d, 0) }.as_bool() {
            break;
        }
        let name = d.DeviceName.to_vec();
        let pos = mode(&name, ENUM_CURRENT_SETTINGS)
            .map(|m| unsafe { m.Anonymous1.Anonymous2.dmPosition });
        if d.StateFlags.contains(DISPLAY_DEVICE_ATTACHED_TO_DESKTOP)
            && pos.is_some_and(|p| (p.x, p.y) == (x, y))
        {
            return Ok(name);
        }
    }
    Err(anyhow!("monitor não encontrado"))
}

pub fn get(x: i32, y: i32) -> Result<Display> {
    let dev = device_at(x, y)?;
    let current = mode(&dev, ENUM_CURRENT_SETTINGS).ok_or_else(|| anyhow!("modo atual"))?;
    let own = mode(&dev, ENUM_REGISTRY_SETTINGS).unwrap_or(current);
    let modes = (0..)
        .map_while(|i| mode(&dev, ENUM_DISPLAY_SETTINGS_MODE(i)))
        .filter(|m| m.dmBitsPerPel == 32)
        .map(|m| size(&m));
    Ok(Display {
        current: size(&current),
        own: size(&own),
        modes: crate::local_control::tidy_modes(modes),
    })
}

pub fn set(x: i32, y: i32, (w, h): Size) -> Result<()> {
    let dev = device_at(x, y)?;
    let mut m = (0..)
        .map_while(|i| mode(&dev, ENUM_DISPLAY_SETTINGS_MODE(i)))
        .find(|m| m.dmBitsPerPel == 32 && size(m) == (w, h))
        .ok_or_else(|| anyhow!("resolução {w}x{h} não suportada pelo monitor"))?;
    // Only the size: Windows keeps a refresh rate that the monitor accepts.
    m.dmFields = DM_PELSWIDTH | DM_PELSHEIGHT;
    for flags in [CDS_TEST, CDS_FULLSCREEN] {
        let r =
            unsafe { ChangeDisplaySettingsExW(PCWSTR(dev.as_ptr()), Some(&m), None, flags, None) };
        if r != DISP_CHANGE_SUCCESSFUL {
            bail!("o Windows recusou {w}x{h} (código {})", r.0);
        }
    }
    Ok(())
}

/// Back to the modes the user chose, on every monitor.
pub fn restore() {
    unsafe {
        let _ = ChangeDisplaySettingsExW(PCWSTR::null(), None, None, CDS_TYPE(0), None);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_the_primary_and_refuses_an_impossible_mode() {
        let Ok(d) = get(0, 0) else {
            eprintln!("no display: skipped");
            return;
        };
        assert!(d.current.0 > 0 && d.modes.contains(&d.current), "{d:?}");
        assert!(set(0, 0, (12345, 678)).is_err());
        assert_eq!(get(0, 0).unwrap().current, d.current);
        restore();
    }
}
