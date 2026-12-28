//! Master volume of the default output device (Core Audio).

use anyhow::Result;
use windows::Win32::Media::Audio::Endpoints::IAudioEndpointVolume;
use windows::Win32::Media::Audio::{eMultimedia, eRender, IMMDeviceEnumerator, MMDeviceEnumerator};
use windows::Win32::System::Com::{
    CoCreateInstance, CoInitializeEx, CoUninitialize, CLSCTX_ALL, COINIT_MULTITHREADED,
};

use crate::local_control::Volume;

fn endpoint() -> Result<IAudioEndpointVolume> {
    unsafe {
        let en: IMMDeviceEnumerator = CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL)?;
        let dev = en.GetDefaultAudioEndpoint(eRender, eMultimedia)?;
        Ok(dev.Activate(CLSCTX_ALL, None)?)
    }
}

/// Runs `f` with the endpoint of the *current* default device (it changes when a headset is
/// plugged in, so it is never cached). Every COM object is dropped before `CoUninitialize`.
fn with_endpoint<T>(f: impl FnOnce(IAudioEndpointVolume) -> Result<T>) -> Result<T> {
    let init = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) };
    let r = endpoint().and_then(f);
    if init.is_ok() {
        unsafe { CoUninitialize() };
    }
    r
}

pub fn get() -> Result<Volume> {
    with_endpoint(|v| unsafe {
        Ok(Volume {
            level: (v.GetMasterVolumeLevelScalar()? * 100.0)
                .round()
                .clamp(0.0, 100.0) as u8,
            muted: v.GetMute()?.as_bool(),
        })
    })
}

pub fn set(level: Option<u8>, muted: Option<bool>) -> Result<()> {
    with_endpoint(|v| unsafe {
        if let Some(l) = level {
            v.SetMasterVolumeLevelScalar(f32::from(l.min(100)) / 100.0, std::ptr::null())?;
        }
        if let Some(m) = muted {
            v.SetMute(m, std::ptr::null())?;
        }
        Ok(())
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Needs an output device; without one, only checks that it fails instead of crashing.
    #[test]
    fn reads_and_writes_the_same_volume() {
        let Ok(v) = get() else {
            eprintln!("no output device: skipped");
            return;
        };
        set(Some(v.level), Some(v.muted)).unwrap();
        assert_eq!(get().unwrap(), v);
    }
}
