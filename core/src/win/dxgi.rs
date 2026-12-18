//! Screen capture with DXGI Desktop Duplication (Windows 8+).
//!
//! The GPU copies the desktop into a staging texture that we map and read; only frames that
//! actually changed are copied (an unchanged screen costs almost nothing). The image comes
//! without the mouse pointer, like the GDI path (the viewer draws its own pointer).
//!
//! Errors that require reopening (resolution change, switch to the secure desktop/UAC, lost
//! device) surface as `Err` from `capture()`; the stream loop then reopens the capturer, and
//! `open_capturer` falls back to GDI when duplication is not available at all.

use anyhow::{anyhow, bail, Context, Result};
use windows::core::Interface;
use windows::Win32::Foundation::HMODULE;
use windows::Win32::Graphics::Direct3D::{
    D3D_DRIVER_TYPE_UNKNOWN, D3D_FEATURE_LEVEL, D3D_FEATURE_LEVEL_10_0, D3D_FEATURE_LEVEL_10_1,
    D3D_FEATURE_LEVEL_11_0, D3D_FEATURE_LEVEL_9_3,
};
use windows::Win32::Graphics::Direct3D11::{
    D3D11CreateDevice, ID3D11Device, ID3D11DeviceContext, ID3D11Texture2D, D3D11_CPU_ACCESS_READ,
    D3D11_CREATE_DEVICE_BGRA_SUPPORT, D3D11_MAPPED_SUBRESOURCE, D3D11_MAP_READ, D3D11_SDK_VERSION,
    D3D11_TEXTURE2D_DESC, D3D11_USAGE_STAGING,
};
use windows::Win32::Graphics::Dxgi::Common::{
    DXGI_FORMAT_B8G8R8A8_UNORM, DXGI_MODE_ROTATION_IDENTITY, DXGI_MODE_ROTATION_UNSPECIFIED,
    DXGI_SAMPLE_DESC,
};
use windows::Win32::Graphics::Dxgi::{
    CreateDXGIFactory1, IDXGIAdapter1, IDXGIFactory1, IDXGIOutput, IDXGIOutput1,
    IDXGIOutputDuplication, IDXGIResource, DXGI_ERROR_WAIT_TIMEOUT, DXGI_OUTDUPL_FRAME_INFO,
};
use windows::Win32::UI::HiDpi::{
    SetThreadDpiAwarenessContext, DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2,
};

use crate::capture::{sorted_xcap_monitors, Capturer, Frame};
use crate::convert::PixelOrder;
use crate::protocol::MonitorInfo;

/// Wait for the very first image of a duplication (the desktop may be idle).
const FIRST_FRAME_TIMEOUT_MS: u32 = 500;

pub struct DxgiCapturer {
    info: MonitorInfo,
    context: ID3D11DeviceContext,
    device: ID3D11Device,
    dup: IDXGIOutputDuplication,
    staging: Option<(ID3D11Texture2D, u32, u32)>,
    frame: Frame,
    has_frame: bool,
}

impl DxgiCapturer {
    /// Opens monitor `index` in the same order as `capture::list_monitors` (primary first).
    pub fn open(index: usize) -> Result<Self> {
        // Physical pixels regardless of how the process was started (hostd has no DPI manifest).
        // SAFETY: plain Win32 call; affects only this (capture) thread.
        unsafe {
            SetThreadDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
        }
        let mut all = sorted_xcap_monitors()?;
        let pick = if index < all.len() { index } else { 0 };
        let (info, monitor) = all.swap_remove(pick);
        // xcap's monitor id on Windows is the HMONITOR, which DXGI reports for each output.
        let hmonitor = monitor.id().map_err(|e| anyhow!("monitor id: {e}"))?;
        let (adapter, output) = find_output(hmonitor, &info)?;

        let levels: [D3D_FEATURE_LEVEL; 4] = [
            D3D_FEATURE_LEVEL_11_0,
            D3D_FEATURE_LEVEL_10_1,
            D3D_FEATURE_LEVEL_10_0,
            D3D_FEATURE_LEVEL_9_3,
        ];
        let mut device = None;
        let mut context = None;
        // SAFETY: out-pointers are valid for the duration of the call.
        unsafe {
            D3D11CreateDevice(
                &adapter,
                D3D_DRIVER_TYPE_UNKNOWN,
                HMODULE::default(),
                D3D11_CREATE_DEVICE_BGRA_SUPPORT,
                Some(&levels),
                D3D11_SDK_VERSION,
                Some(&mut device),
                None,
                Some(&mut context),
            )
            .context("D3D11CreateDevice")?;
        }
        let device = device.ok_or_else(|| anyhow!("no D3D11 device"))?;
        let context = context.ok_or_else(|| anyhow!("no D3D11 context"))?;
        let output1: IDXGIOutput1 = output.cast().context("IDXGIOutput1")?;
        // SAFETY: COM call on valid interfaces.
        let dup = unsafe { output1.DuplicateOutput(&device) }.context("DuplicateOutput")?;
        // SAFETY: COM call on a valid interface.
        let desc = unsafe { dup.GetDesc() };
        if desc.Rotation != DXGI_MODE_ROTATION_IDENTITY
            && desc.Rotation != DXGI_MODE_ROTATION_UNSPECIFIED
        {
            bail!(
                "rotated display ({:?}) not supported by this backend",
                desc.Rotation
            );
        }
        Ok(Self {
            info,
            context,
            device,
            dup,
            staging: None,
            frame: Frame::empty(),
            has_frame: false,
        })
    }

    fn staging_for(&mut self, w: u32, h: u32) -> Result<ID3D11Texture2D> {
        if let Some((t, sw, sh)) = &self.staging {
            if (*sw, *sh) == (w, h) {
                return Ok(t.clone());
            }
        }
        let desc = D3D11_TEXTURE2D_DESC {
            Width: w,
            Height: h,
            MipLevels: 1,
            ArraySize: 1,
            Format: DXGI_FORMAT_B8G8R8A8_UNORM,
            SampleDesc: DXGI_SAMPLE_DESC {
                Count: 1,
                Quality: 0,
            },
            Usage: D3D11_USAGE_STAGING,
            BindFlags: 0,
            CPUAccessFlags: D3D11_CPU_ACCESS_READ.0 as u32,
            MiscFlags: 0,
        };
        let mut tex = None;
        // SAFETY: `desc` and the out-pointer are valid for the call.
        unsafe { self.device.CreateTexture2D(&desc, None, Some(&mut tex)) }
            .context("CreateTexture2D (staging)")?;
        let tex = tex.ok_or_else(|| anyhow!("no staging texture"))?;
        self.staging = Some((tex.clone(), w, h));
        Ok(tex)
    }

    /// Copies the acquired desktop texture into `self.frame`.
    fn read(&mut self, resource: IDXGIResource) -> Result<()> {
        let tex: ID3D11Texture2D = resource.cast().context("desktop texture")?;
        let mut desc = D3D11_TEXTURE2D_DESC::default();
        // SAFETY: valid out-pointer.
        unsafe { tex.GetDesc(&mut desc) };
        if desc.Format != DXGI_FORMAT_B8G8R8A8_UNORM {
            bail!("unsupported desktop format {:?}", desc.Format);
        }
        let staging = self.staging_for(desc.Width, desc.Height)?;
        // SAFETY: both textures belong to `self.device`; the frame stays acquired until
        // `ReleaseFrame` in `capture()`, after this copy is queued.
        unsafe { self.context.CopyResource(&staging, &tex) };
        let mut mapped = D3D11_MAPPED_SUBRESOURCE::default();
        // SAFETY: staging texture has CPU read access; `mapped` is a valid out-pointer.
        unsafe {
            self.context
                .Map(&staging, 0, D3D11_MAP_READ, 0, Some(&mut mapped))
                .context("Map")?;
        }
        let (w, h) = (desc.Width as usize, desc.Height as usize);
        let pitch = mapped.RowPitch as usize;
        let len = pitch * h;
        self.frame.data.resize(len, 0);
        // SAFETY: the mapped subresource is `RowPitch * Height` bytes long until `Unmap`.
        unsafe {
            std::ptr::copy_nonoverlapping(
                mapped.pData as *const u8,
                self.frame.data.as_mut_ptr(),
                len,
            );
            self.context.Unmap(&staging, 0);
        }
        self.frame.width = w;
        self.frame.height = h;
        self.frame.stride = pitch;
        self.frame.order = PixelOrder::Bgra;
        self.has_frame = true;
        Ok(())
    }
}

impl Capturer for DxgiCapturer {
    fn info(&self) -> &MonitorInfo {
        &self.info
    }

    fn backend(&self) -> &'static str {
        "DXGI"
    }

    fn capture(&mut self) -> Result<&Frame> {
        // Never block once we have an image: the stream loop paces itself.
        let timeout = if self.has_frame {
            0
        } else {
            FIRST_FRAME_TIMEOUT_MS
        };
        let mut info = DXGI_OUTDUPL_FRAME_INFO::default();
        let mut resource: Option<IDXGIResource> = None;
        // SAFETY: valid out-pointers; every successful acquire is released below.
        match unsafe { self.dup.AcquireNextFrame(timeout, &mut info, &mut resource) } {
            Ok(()) => {}
            Err(e) if e.code() == DXGI_ERROR_WAIT_TIMEOUT => {
                if self.has_frame {
                    return Ok(&self.frame);
                }
                bail!("no desktop image yet");
            }
            // ACCESS_LOST (mode change, secure desktop, …) and anything else: reopen.
            Err(e) => return Err(e).context("AcquireNextFrame"),
        }
        // LastPresentTime == 0: only the pointer moved; the image is unchanged.
        let result = match resource {
            Some(r) if info.LastPresentTime != 0 || !self.has_frame => self.read(r),
            _ => Ok(()),
        };
        // SAFETY: matches the successful AcquireNextFrame above.
        let released = unsafe { self.dup.ReleaseFrame() };
        result?;
        released.context("ReleaseFrame")?;
        if !self.has_frame {
            bail!("no desktop image yet");
        }
        Ok(&self.frame)
    }
}

/// Finds the adapter/output pair that drives `hmonitor` (falls back to the desktop position).
fn find_output(hmonitor: u32, info: &MonitorInfo) -> Result<(IDXGIAdapter1, IDXGIOutput)> {
    // SAFETY: plain factory creation.
    let factory: IDXGIFactory1 = unsafe { CreateDXGIFactory1() }.context("CreateDXGIFactory1")?;
    let mut by_position = None;
    let mut a = 0;
    // SAFETY: enumeration stops at the first error (DXGI_ERROR_NOT_FOUND).
    while let Ok(adapter) = unsafe { factory.EnumAdapters1(a) } {
        let mut o = 0;
        while let Ok(output) = unsafe { adapter.EnumOutputs(o) } {
            // SAFETY: COM call on a valid interface.
            if let Ok(desc) = unsafe { output.GetDesc() } {
                if desc.AttachedToDesktop.as_bool() {
                    if desc.Monitor.0 as usize as u32 == hmonitor {
                        return Ok((adapter, output));
                    }
                    let r = desc.DesktopCoordinates;
                    if by_position.is_none() && r.left == info.x && r.top == info.y {
                        by_position = Some((adapter.clone(), output.clone()));
                    }
                }
            }
            o += 1;
        }
        a += 1;
    }
    by_position.ok_or_else(|| anyhow!("no DXGI output for monitor {:?}", info.name))
}
