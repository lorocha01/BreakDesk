//! H.264 with Media Foundation transforms (MFT).
//!
//! Order of preference: the GPU's hardware MFT (Intel Quick Sync, NVIDIA NVENC, AMD AMF — usually
//! asynchronous, event driven), then Microsoft's software MFT (synchronous). Input is NV12 in
//! system memory; output is an Annex-B access unit per frame, Constrained Baseline, low-latency,
//! CBR. Any runtime failure disables Media Foundation for the rest of the process, so the stream
//! loop falls back to OpenH264 instead of retrying a broken driver forever.

use std::mem::ManuallyDrop;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Once;
use std::time::{Duration, Instant};

use anyhow::{bail, Context, Result};
use windows::core::{Interface, GUID, PWSTR};
use windows::Win32::Media::MediaFoundation::*;
use windows::Win32::System::Com::{CoInitializeEx, CoTaskMemFree, COINIT_MULTITHREADED};
use windows::Win32::System::Variant::VARIANT;

use crate::convert::I420Frame;
use crate::encoder::{nal_types, EncodedFrame, EncoderParams, VideoEncoder};

/// Set after a runtime failure: later `open()` calls fail fast (→ OpenH264).
static DISABLED: AtomicBool = AtomicBool::new(false);
static STARTUP: Once = Once::new();
static STARTUP_OK: AtomicBool = AtomicBool::new(false);

/// How long to wait for a hardware MFT to ask for input before dropping a frame.
const INPUT_WAIT: Duration = Duration::from_millis(50);

pub struct MfEncoder {
    mft: IMFTransform,
    activate: IMFActivate,
    events: Option<IMFMediaEventGenerator>,
    codec: Option<ICodecAPI>,
    params: EncoderParams,
    name: String,
    in_id: u32,
    out_id: u32,
    provides_samples: bool,
    out_size: u32,
    need_input: u32,
    frame_no: i64,
    force_idr: bool,
    starved: u32,
    seq_header: Option<Vec<u8>>,
    nv12: Vec<u8>,
}

fn startup() -> Result<()> {
    // SAFETY: COM init for this thread (S_FALSE / RPC_E_CHANGED_MODE are fine: COM is usable).
    unsafe {
        let _ = CoInitializeEx(None, COINIT_MULTITHREADED);
    }
    STARTUP.call_once(|| {
        // SAFETY: process-wide init, never shut down (MF objects may outlive any single encoder).
        let ok = unsafe { MFStartup(MF_VERSION, MFSTARTUP_LITE) }.is_ok();
        STARTUP_OK.store(ok, Ordering::SeqCst);
    });
    if STARTUP_OK.load(Ordering::SeqCst) {
        Ok(())
    } else {
        bail!("MFStartup failed (Media Foundation not installed?)")
    }
}

fn pack(hi: u32, lo: u32) -> u64 {
    ((hi as u64) << 32) | lo as u64
}

fn enum_encoders(hardware: bool) -> Result<Vec<IMFActivate>> {
    let input = MFT_REGISTER_TYPE_INFO {
        guidMajorType: MFMediaType_Video,
        guidSubtype: MFVideoFormat_NV12,
    };
    let output = MFT_REGISTER_TYPE_INFO {
        guidMajorType: MFMediaType_Video,
        guidSubtype: MFVideoFormat_H264,
    };
    let kind = if hardware {
        MFT_ENUM_FLAG_HARDWARE
    } else {
        MFT_ENUM_FLAG_SYNCMFT
    };
    let flags = MFT_ENUM_FLAG(kind.0 | MFT_ENUM_FLAG_SORTANDFILTER.0);
    let mut arr: *mut Option<IMFActivate> = std::ptr::null_mut();
    let mut n = 0u32;
    // SAFETY: out-pointers valid; the returned array is CoTaskMem-allocated and owns one
    // reference per element, which we move out before freeing the array.
    unsafe {
        MFTEnumEx(
            MFT_CATEGORY_VIDEO_ENCODER,
            flags,
            Some(&input),
            Some(&output),
            &mut arr,
            &mut n,
        )
        .context("MFTEnumEx")?;
        let mut v = Vec::with_capacity(n as usize);
        if !arr.is_null() {
            for i in 0..n as usize {
                if let Some(a) = std::ptr::read(arr.add(i)) {
                    v.push(a);
                }
            }
            CoTaskMemFree(Some(arr as *const _));
        }
        Ok(v)
    }
}

fn friendly_name(act: &IMFActivate) -> Option<String> {
    let mut p = PWSTR::null();
    let mut len = 0u32;
    // SAFETY: GetAllocatedString returns a CoTaskMem string we free right after copying.
    unsafe {
        act.GetAllocatedString(&MFT_FRIENDLY_NAME_Attribute, &mut p, &mut len)
            .ok()?;
        let s = p.to_string().ok();
        CoTaskMemFree(Some(p.0 as *const _));
        s.map(|s| s.trim().to_string()).filter(|s| !s.is_empty())
    }
}

fn set_codec(c: &ICodecAPI, api: &GUID, v: VARIANT) -> bool {
    // SAFETY: valid GUID and VARIANT pointers for the call.
    unsafe { c.SetValue(api, &v) }.is_ok()
}

impl MfEncoder {
    pub fn open(params: EncoderParams) -> Result<Self> {
        if DISABLED.load(Ordering::Relaxed) {
            bail!("disabled after an earlier failure");
        }
        startup()?;
        let mut errors = Vec::new();
        for hardware in [true, false] {
            for act in enum_encoders(hardware)? {
                let name = friendly_name(&act).unwrap_or_else(|| {
                    if hardware {
                        "hardware MFT"
                    } else {
                        "software MFT"
                    }
                    .to_string()
                });
                match Self::configure(act.clone(), name.clone(), params) {
                    Ok(e) => return Ok(e),
                    Err(e) => {
                        // SAFETY: releases the (possibly half-configured) hardware instance.
                        unsafe {
                            let _ = act.ShutdownObject();
                        }
                        errors.push(format!("{name}: {e:#}"));
                    }
                }
            }
        }
        if errors.is_empty() {
            bail!("no H.264 encoder MFT installed");
        }
        bail!("no usable H.264 MFT ({})", errors.join("; "))
    }

    fn configure(activate: IMFActivate, name: String, params: EncoderParams) -> Result<Self> {
        let (w, h, fps) = (params.width, params.height, params.fps.clamp(1, 60));
        if w % 2 != 0 || h % 2 != 0 {
            bail!("odd frame size {w}x{h}");
        }
        // SAFETY (whole block): COM calls on interfaces we own, with valid arguments.
        unsafe {
            let mft: IMFTransform = activate.ActivateObject().context("ActivateObject")?;
            let mut events = None;
            if let Ok(attrs) = mft.GetAttributes() {
                if attrs.GetUINT32(&MF_TRANSFORM_ASYNC).unwrap_or(0) != 0 {
                    attrs
                        .SetUINT32(&MF_TRANSFORM_ASYNC_UNLOCK, 1)
                        .context("unlock async MFT")?;
                    events = Some(
                        mft.cast::<IMFMediaEventGenerator>()
                            .context("async MFT without event generator")?,
                    );
                }
                let _ = attrs.SetUINT32(&MF_LOW_LATENCY, 1);
            }
            let (mut in_id, mut out_id) = (0u32, 0u32);
            let (mut ins, mut outs) = ([0u32], [0u32]);
            if mft.GetStreamIDs(&mut ins, &mut outs).is_ok() {
                in_id = ins[0];
                out_id = outs[0];
            }

            // Rate control must be chosen before the media types on several encoders.
            let codec = mft.cast::<ICodecAPI>().ok();
            if let Some(c) = &codec {
                set_codec(c, &CODECAPI_AVLowLatencyMode, VARIANT::from(true));
                set_codec(
                    c,
                    &CODECAPI_AVEncCommonRateControlMode,
                    VARIANT::from(eAVEncCommonRateControlMode_CBR.0 as u32),
                );
                set_codec(
                    c,
                    &CODECAPI_AVEncCommonMeanBitRate,
                    VARIANT::from(params.bitrate_bps),
                );
                set_codec(c, &CODECAPI_AVEncMPVGOPSize, VARIANT::from(fps * 2));
                set_codec(
                    c,
                    &CODECAPI_AVEncMPVDefaultBPictureCount,
                    VARIANT::from(0u32),
                );
            }

            let out = MFCreateMediaType()?;
            out.SetGUID(&MF_MT_MAJOR_TYPE, &MFMediaType_Video)?;
            out.SetGUID(&MF_MT_SUBTYPE, &MFVideoFormat_H264)?;
            out.SetUINT32(&MF_MT_AVG_BITRATE, params.bitrate_bps)?;
            out.SetUINT64(&MF_MT_FRAME_SIZE, pack(w, h))?;
            out.SetUINT64(&MF_MT_FRAME_RATE, pack(fps, 1))?;
            out.SetUINT64(&MF_MT_PIXEL_ASPECT_RATIO, pack(1, 1))?;
            out.SetUINT32(&MF_MT_INTERLACE_MODE, MFVideoInterlace_Progressive.0 as u32)?;
            out.SetUINT32(&MF_MT_MPEG2_PROFILE, eAVEncH264VProfile_Base.0 as u32)?;
            mft.SetOutputType(out_id, &out, 0)
                .context("SetOutputType")?;

            let input = MFCreateMediaType()?;
            input.SetGUID(&MF_MT_MAJOR_TYPE, &MFMediaType_Video)?;
            input.SetGUID(&MF_MT_SUBTYPE, &MFVideoFormat_NV12)?;
            Self::fill_video_type(&input, w, h, fps)?;
            if let Err(first) = mft.SetInputType(in_id, &input, 0) {
                // Some encoders want one of their own proposed types, completed with our size.
                let mut done = false;
                let mut i = 0;
                while let Ok(t) = mft.GetInputAvailableType(in_id, i) {
                    i += 1;
                    if t.GetGUID(&MF_MT_SUBTYPE).ok() != Some(MFVideoFormat_NV12) {
                        continue;
                    }
                    Self::fill_video_type(&t, w, h, fps)?;
                    if mft.SetInputType(in_id, &t, 0).is_ok() {
                        done = true;
                        break;
                    }
                }
                if !done {
                    return Err(first).context("SetInputType (NV12)");
                }
            }

            let info = mft
                .GetOutputStreamInfo(out_id)
                .context("GetOutputStreamInfo")?;
            let provides_samples = info.dwFlags
                & (MFT_OUTPUT_STREAM_PROVIDES_SAMPLES.0 | MFT_OUTPUT_STREAM_CAN_PROVIDE_SAMPLES.0)
                    as u32
                != 0;
            mft.ProcessMessage(MFT_MESSAGE_NOTIFY_BEGIN_STREAMING, 0)
                .context("BEGIN_STREAMING")?;
            mft.ProcessMessage(MFT_MESSAGE_NOTIFY_START_OF_STREAM, 0)
                .context("START_OF_STREAM")?;

            let mut enc = Self {
                mft,
                activate,
                events,
                codec,
                params,
                name,
                in_id,
                out_id,
                provides_samples,
                out_size: info.cbSize.max(w * h * 3 / 2 + 4096),
                need_input: 0,
                frame_no: 0,
                force_idr: true,
                starved: 0,
                seq_header: None,
                nv12: Vec::new(),
            };
            // Hardware MFTs announce readiness with METransformNeedInput right after START.
            if let Some(ev) = enc.events.clone() {
                let mut sink = Vec::new();
                enc.pump(&ev, Duration::from_millis(200), &mut sink, |s, _| {
                    s.need_input > 0
                })?;
                if enc.need_input == 0 {
                    bail!("async MFT never asked for input");
                }
            }
            Ok(enc)
        }
    }

    unsafe fn fill_video_type(t: &IMFMediaType, w: u32, h: u32, fps: u32) -> Result<()> {
        // SAFETY: caller passes a valid media type.
        unsafe {
            t.SetUINT64(&MF_MT_FRAME_SIZE, pack(w, h))?;
            t.SetUINT64(&MF_MT_FRAME_RATE, pack(fps, 1))?;
            t.SetUINT64(&MF_MT_PIXEL_ASPECT_RATIO, pack(1, 1))?;
            t.SetUINT32(&MF_MT_INTERLACE_MODE, MFVideoInterlace_Progressive.0 as u32)?;
            t.SetUINT32(&MF_MT_DEFAULT_STRIDE, w)?;
        }
        Ok(())
    }

    /// I420 → NV12 (Y plane as is, U/V interleaved).
    fn fill_nv12(&mut self, f: &I420Frame) {
        let (w, h) = (f.width, f.height);
        let (cw, ch) = (w / 2, h / 2);
        self.nv12.resize(w * h + w * ch, 0);
        self.nv12[..w * h].copy_from_slice(&f.y[..w * h]);
        let uv = &mut self.nv12[w * h..];
        for row in 0..ch {
            let dst = &mut uv[row * w..row * w + cw * 2];
            let (u, v) = (
                &f.u[row * cw..(row + 1) * cw],
                &f.v[row * cw..(row + 1) * cw],
            );
            for (i, pair) in dst.as_chunks_mut::<2>().0.iter_mut().enumerate() {
                pair[0] = u[i];
                pair[1] = v[i];
            }
        }
    }

    fn make_sample(&mut self) -> Result<IMFSample> {
        let len = self.nv12.len() as u32;
        let dur = 10_000_000i64 / self.params.fps.clamp(1, 60) as i64;
        // SAFETY: the buffer is locked for exactly `len` bytes while we copy into it.
        unsafe {
            let buf = MFCreateMemoryBuffer(len)?;
            let mut p: *mut u8 = std::ptr::null_mut();
            buf.Lock(&mut p, None, None)?;
            std::ptr::copy_nonoverlapping(self.nv12.as_ptr(), p, len as usize);
            buf.Unlock()?;
            buf.SetCurrentLength(len)?;
            let s = MFCreateSample()?;
            s.AddBuffer(&buf)?;
            s.SetSampleTime(self.frame_no * dur)?;
            s.SetSampleDuration(dur)?;
            self.frame_no += 1;
            Ok(s)
        }
    }

    /// Handles queued MFT events; keeps polling up to `wait` until `until` holds.
    fn pump(
        &mut self,
        ev: &IMFMediaEventGenerator,
        wait: Duration,
        out: &mut Vec<EncodedFrame>,
        until: fn(&Self, usize) -> bool,
    ) -> Result<()> {
        let deadline = Instant::now() + wait;
        loop {
            // SAFETY: COM call on a valid interface.
            match unsafe { ev.GetEvent(MF_EVENT_FLAG_NO_WAIT) } {
                Ok(e) => {
                    // SAFETY: COM call on a valid interface.
                    let t = unsafe { e.GetType() }? as i32;
                    if t == METransformNeedInput.0 {
                        self.need_input += 1;
                    } else if t == METransformHaveOutput.0 {
                        self.pull_output(out)?;
                    }
                }
                Err(e) if e.code() == MF_E_NO_EVENTS_AVAILABLE => {
                    if until(self, out.len()) || Instant::now() >= deadline {
                        return Ok(());
                    }
                    std::thread::sleep(Duration::from_millis(1));
                }
                Err(e) => return Err(e).context("GetEvent"),
            }
        }
    }

    /// One ProcessOutput call. `Ok(false)` = the MFT needs more input.
    fn pull_output(&mut self, out: &mut Vec<EncodedFrame>) -> Result<bool> {
        let provided = if self.provides_samples {
            None
        } else {
            // SAFETY: plain MF allocations.
            unsafe {
                let s = MFCreateSample()?;
                s.AddBuffer(&MFCreateMemoryBuffer(self.out_size)?)?;
                Some(s)
            }
        };
        let mut buf = [MFT_OUTPUT_DATA_BUFFER {
            dwStreamID: self.out_id,
            pSample: ManuallyDrop::new(provided),
            dwStatus: 0,
            pEvents: ManuallyDrop::new(None),
        }];
        let mut status = 0u32;
        // SAFETY: `buf` is a valid one-element array; we take back ownership of both COM
        // pointers afterwards so they are released exactly once.
        let r = unsafe { self.mft.ProcessOutput(0, &mut buf, &mut status) };
        let sample = unsafe { ManuallyDrop::take(&mut buf[0].pSample) };
        drop(unsafe { ManuallyDrop::take(&mut buf[0].pEvents) });
        match r {
            Ok(()) => {}
            Err(e) if e.code() == MF_E_TRANSFORM_NEED_MORE_INPUT => return Ok(false),
            Err(e) if e.code() == MF_E_TRANSFORM_STREAM_CHANGE => {
                // SAFETY: renegotiates the output type the MFT proposes.
                unsafe {
                    let t = self.mft.GetOutputAvailableType(self.out_id, 0)?;
                    self.mft.SetOutputType(self.out_id, &t, 0)?;
                    let info = self.mft.GetOutputStreamInfo(self.out_id)?;
                    self.out_size = info.cbSize.max(self.out_size);
                }
                self.seq_header = None;
                return Ok(true);
            }
            Err(e) => return Err(e).context("ProcessOutput"),
        }
        let Some(sample) = sample else {
            return Ok(true);
        };
        // SAFETY: the contiguous buffer is locked while we copy `len` bytes out of it.
        let (bytes, clean) = unsafe {
            let b = sample.ConvertToContiguousBuffer()?;
            let mut p: *mut u8 = std::ptr::null_mut();
            let mut len = 0u32;
            b.Lock(&mut p, None, Some(&mut len))?;
            let v = std::slice::from_raw_parts(p, len as usize).to_vec();
            b.Unlock()?;
            (
                v,
                sample.GetUINT32(&MFSampleExtension_CleanPoint).unwrap_or(0) != 0,
            )
        };
        let mut data = to_annexb(bytes);
        if data.is_empty() {
            return Ok(true);
        }
        let types: Vec<u8> = nal_types(&data).collect();
        let keyframe = clean || types.contains(&5);
        if keyframe && !types.contains(&7) {
            if let Some(h) = self.sequence_header() {
                let mut v = h;
                v.extend_from_slice(&data);
                data = v;
            }
        }
        out.push(EncodedFrame { data, keyframe });
        Ok(true)
    }

    /// SPS/PPS from the output type, for encoders that do not repeat them before each IDR.
    fn sequence_header(&mut self) -> Option<Vec<u8>> {
        if self.seq_header.is_none() {
            // SAFETY: COM calls on a valid interface with a correctly sized buffer.
            let blob = unsafe {
                let t = self.mft.GetOutputCurrentType(self.out_id).ok()?;
                let n = t.GetBlobSize(&MF_MT_MPEG_SEQUENCE_HEADER).ok()? as usize;
                let mut v = vec![0u8; n];
                t.GetBlob(&MF_MT_MPEG_SEQUENCE_HEADER, &mut v, None).ok()?;
                v
            };
            self.seq_header = Some(to_annexb(blob));
        }
        self.seq_header.clone().filter(|h| !h.is_empty())
    }

    fn encode_inner(&mut self, frame: &I420Frame) -> Result<Vec<EncodedFrame>> {
        if frame.width as u32 != self.params.width || frame.height as u32 != self.params.height {
            bail!("frame size does not match encoder");
        }
        self.fill_nv12(frame);
        let sample = self.make_sample()?;
        let mut out = Vec::new();
        match self.events.clone() {
            None => {
                self.request_idr_now();
                // SAFETY: COM call with a valid sample.
                match unsafe { self.mft.ProcessInput(self.in_id, &sample, 0) } {
                    Ok(()) => {}
                    Err(e) if e.code() == MF_E_NOTACCEPTING => {
                        self.drain(&mut out)?;
                        // SAFETY: as above.
                        unsafe { self.mft.ProcessInput(self.in_id, &sample, 0) }
                            .context("ProcessInput")?;
                    }
                    Err(e) => return Err(e).context("ProcessInput"),
                }
                self.drain(&mut out)?;
            }
            Some(ev) => {
                self.pump(&ev, Duration::ZERO, &mut out, |_, _| true)?;
                if self.need_input == 0 {
                    self.pump(&ev, INPUT_WAIT, &mut out, |s, _| s.need_input > 0)?;
                }
                if self.need_input > 0 {
                    self.request_idr_now();
                    // SAFETY: COM call with a valid sample; we hold a NeedInput credit.
                    unsafe { self.mft.ProcessInput(self.in_id, &sample, 0) }
                        .context("ProcessInput")?;
                    self.need_input -= 1;
                    // Low-latency hardware usually answers within a few ms.
                    let budget =
                        Duration::from_millis((1000 / self.params.fps.max(1) as u64).min(40));
                    self.pump(&ev, budget, &mut out, |_, n| n > 0)?;
                }
            }
        }
        if out.is_empty() {
            self.starved += 1;
            if self.starved > self.params.fps.max(1) * 3 {
                bail!("no output for 3 s");
            }
        } else {
            self.starved = 0;
        }
        Ok(out)
    }

    fn request_idr_now(&mut self) {
        if self.force_idr {
            self.force_idr = false;
            if let Some(c) = &self.codec {
                set_codec(c, &CODECAPI_AVEncVideoForceKeyFrame, VARIANT::from(1u32));
            }
        }
    }

    fn drain(&mut self, out: &mut Vec<EncodedFrame>) -> Result<()> {
        for _ in 0..8 {
            if !self.pull_output(out)? {
                break;
            }
        }
        Ok(())
    }
}

impl VideoEncoder for MfEncoder {
    fn params(&self) -> EncoderParams {
        self.params
    }

    fn request_keyframe(&mut self) {
        self.force_idr = true;
    }

    fn encode(&mut self, frame: &I420Frame) -> Result<Vec<EncodedFrame>> {
        let r = self.encode_inner(frame);
        if r.is_err() {
            DISABLED.store(true, Ordering::Relaxed);
        }
        r
    }

    fn backend(&self) -> &str {
        &self.name
    }
}

impl Drop for MfEncoder {
    fn drop(&mut self) {
        // SAFETY: COM calls on interfaces we own; errors are irrelevant at this point.
        unsafe {
            let _ = self.mft.ProcessMessage(MFT_MESSAGE_NOTIFY_END_OF_STREAM, 0);
            let _ = self.mft.ProcessMessage(MFT_MESSAGE_COMMAND_FLUSH, 0);
            let _ = self.activate.ShutdownObject();
        }
    }
}

/// Converts 4-byte length-prefixed NAL units (AVCC) to Annex-B; Annex-B input is returned as is.
pub(crate) fn to_annexb(data: Vec<u8>) -> Vec<u8> {
    if data.starts_with(&[0, 0, 1]) || data.starts_with(&[0, 0, 0, 1]) || data.len() < 5 {
        return data;
    }
    let mut out = Vec::with_capacity(data.len() + 16);
    let mut i = 0usize;
    while i + 4 <= data.len() {
        let n = u32::from_be_bytes([data[i], data[i + 1], data[i + 2], data[i + 3]]) as usize;
        i += 4;
        if n == 0 || i + n > data.len() {
            return data; // not AVCC after all: leave untouched
        }
        out.extend_from_slice(&[0, 0, 0, 1]);
        out.extend_from_slice(&data[i..i + n]);
        i += n;
    }
    if i != data.len() {
        return data;
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn avcc_to_annexb() {
        let avcc = vec![0, 0, 0, 2, 0x67, 1, 0, 0, 0, 1, 0x68];
        assert_eq!(to_annexb(avcc), vec![0, 0, 0, 1, 0x67, 1, 0, 0, 0, 1, 0x68]);
        let annexb = vec![0, 0, 0, 1, 0x65, 9, 9];
        assert_eq!(to_annexb(annexb.clone()), annexb);
        let junk = vec![9, 9, 9, 9, 9, 9];
        assert_eq!(to_annexb(junk.clone()), junk);
    }

    /// Runs only on Windows machines with an H.264 MFT (skips otherwise, e.g. Server Core).
    #[test]
    fn encodes_with_media_foundation_when_available() {
        let params = EncoderParams {
            width: 640,
            height: 360,
            bitrate_bps: 1_500_000,
            fps: 30,
        };
        let mut enc = match MfEncoder::open(params) {
            Ok(e) => e,
            Err(e) => {
                eprintln!("skipping: {e:#}");
                return;
            }
        };
        let mut f = I420Frame::new();
        let (w, h) = (640usize, 360usize);
        let mut img = vec![0u8; w * h * 4];
        let mut got = Vec::new();
        for i in 0..60u8 {
            for (j, p) in img.chunks_mut(4).enumerate() {
                p.copy_from_slice(&[(j as u8).wrapping_add(i * 3), i, 200, 255]);
            }
            crate::convert::to_i420(
                &img,
                w,
                h,
                w * 4,
                crate::convert::PixelOrder::Rgba,
                w,
                h,
                &mut f,
            );
            if i == 30 {
                enc.request_keyframe();
            }
            got.extend(enc.encode(&f).unwrap());
        }
        assert!(got.len() >= 30, "{} via {}", got.len(), enc.backend());
        let first: Vec<u8> = nal_types(&got[0].data).collect();
        assert!(
            got[0].keyframe && first.contains(&7) && first.contains(&8),
            "{first:?}"
        );
        assert!(
            got.iter().skip(1).any(|f| f.keyframe),
            "forced keyframe missing"
        );
    }
}
