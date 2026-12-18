//! H.264 encoders producing Annex-B access units (one per frame, SPS/PPS before every IDR).
//!
//! - OpenH264 (built from source): every platform, always available.
//! - Media Foundation (Windows, `crate::win::mf`): hardware MFT of the GPU (Intel Quick Sync,
//!   NVIDIA NVENC, AMD AMF) or Microsoft's software MFT. Preferred on Windows when it works; any
//!   failure falls back to OpenH264 for the rest of the process.
//!
//! `BREAKDESK_ENCODER=openh264` forces the software encoder; `=mf` skips OpenH264 as a fallback
//! (diagnostics only).

use anyhow::{anyhow, Result};
use openh264::encoder::{
    BitRate, Complexity, Encoder, EncoderConfig, FrameRate, FrameType, IntraFramePeriod, Profile,
    RateControlMode, SpsPpsStrategy, UsageType,
};
use openh264::formats::YUVSlices;
use openh264::OpenH264API;

use crate::convert::I420Frame;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct EncoderParams {
    pub width: u32,
    pub height: u32,
    pub bitrate_bps: u32,
    pub fps: u32,
}

pub struct EncodedFrame {
    pub data: Vec<u8>,
    pub keyframe: bool,
}

/// A configured H.264 encoder. Lives on the capture thread (COM objects are not `Send`).
pub trait VideoEncoder {
    fn params(&self) -> EncoderParams;
    fn request_keyframe(&mut self);
    /// Encodes one frame. Returns the access units that became ready: usually one, none when the
    /// rate controller skipped the frame or a hardware encoder is still working on it.
    fn encode(&mut self, frame: &I420Frame) -> Result<Vec<EncodedFrame>>;
    /// Human-readable backend ("OpenH264", "Media Foundation: Intel® Quick Sync Video H.264 Encoder MFT").
    fn backend(&self) -> &str;
}

/// Opens the best available encoder for `params`.
pub fn open_encoder(params: EncoderParams) -> Result<Box<dyn VideoEncoder>> {
    let pref = std::env::var("BREAKDESK_ENCODER").unwrap_or_default();
    #[cfg(windows)]
    {
        if pref != "openh264" {
            match crate::win::mf::MfEncoder::open(params) {
                Ok(e) => return Ok(Box::new(e)),
                Err(e) if pref == "mf" => return Err(e),
                Err(e) => {
                    tracing::info!("Media Foundation H.264 unavailable, using OpenH264: {e:#}")
                }
            }
        }
    }
    let _ = pref;
    Ok(Box::new(H264Encoder::new(params)?))
}

pub struct H264Encoder {
    enc: Encoder,
    params: EncoderParams,
    force_idr: bool,
}

impl H264Encoder {
    pub fn new(params: EncoderParams) -> Result<Self> {
        let fps = params.fps.clamp(1, 60);
        let cfg = EncoderConfig::new()
            .usage_type(UsageType::ScreenContentRealTime)
            .profile(Profile::Baseline)
            .rate_control_mode(RateControlMode::Bitrate)
            .bitrate(BitRate::from_bps(params.bitrate_bps))
            .max_frame_rate(FrameRate::from_hz(fps as f32))
            .intra_frame_period(IntraFramePeriod::from_num_frames(fps * 2))
            .sps_pps_strategy(SpsPpsStrategy::ConstantId)
            .complexity(Complexity::Low)
            .adaptive_quantization(false)
            .background_detection(false)
            .skip_frames(true)
            .num_threads(0);
        let enc = Encoder::with_api_config(OpenH264API::from_source(), cfg)
            .map_err(|e| anyhow!("openh264 init: {e}"))?;
        Ok(Self {
            enc,
            params,
            force_idr: true,
        })
    }

    pub fn params(&self) -> EncoderParams {
        self.params
    }

    pub fn request_keyframe(&mut self) {
        self.force_idr = true;
    }

    /// Encodes one frame. Returns `None` when the rate controller skipped it.
    pub fn encode_one(&mut self, frame: &I420Frame) -> Result<Option<EncodedFrame>> {
        if frame.width as u32 != self.params.width || frame.height as u32 != self.params.height {
            return Err(anyhow!("frame size does not match encoder"));
        }
        if self.force_idr {
            self.enc.force_intra_frame();
            self.force_idr = false;
        }
        let src = YUVSlices::new(
            (&frame.y, &frame.u, &frame.v),
            (frame.width, frame.height),
            frame.strides(),
        );
        let bs = self.enc.encode(&src).map_err(|e| anyhow!("encode: {e}"))?;
        let ft = bs.frame_type();
        if matches!(ft, FrameType::Skip | FrameType::Invalid) {
            return Ok(None);
        }
        let mut data = Vec::with_capacity(64 * 1024);
        bs.write_vec(&mut data);
        if data.is_empty() {
            return Ok(None);
        }
        Ok(Some(EncodedFrame {
            data,
            keyframe: matches!(ft, FrameType::IDR | FrameType::I),
        }))
    }
}

impl VideoEncoder for H264Encoder {
    fn params(&self) -> EncoderParams {
        self.params
    }
    fn request_keyframe(&mut self) {
        self.force_idr = true;
    }
    fn encode(&mut self, frame: &I420Frame) -> Result<Vec<EncodedFrame>> {
        Ok(self.encode_one(frame)?.into_iter().collect())
    }
    fn backend(&self) -> &str {
        "OpenH264"
    }
}

/// NAL unit types present in an Annex-B buffer (for keyframe/SPS checks).
pub fn nal_types(data: &[u8]) -> impl Iterator<Item = u8> + '_ {
    let mut i = 0usize;
    std::iter::from_fn(move || {
        while i + 3 < data.len() {
            if data[i] == 0 && data[i + 1] == 0 && data[i + 2] == 1 {
                i += 3;
                return Some(data[i] & 0x1f);
            }
            i += 1;
        }
        None
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::convert::{to_i420, PixelOrder};

    #[test]
    fn encodes_idr_with_sps_pps_then_p_frames() {
        let (w, h) = (320usize, 240usize);
        let mut img = vec![0u8; w * h * 4];
        let mut frame = I420Frame::new();
        let mut enc = H264Encoder::new(EncoderParams {
            width: 320,
            height: 240,
            bitrate_bps: 1_000_000,
            fps: 30,
        })
        .unwrap();
        let mut sizes = vec![];
        for i in 0..10u8 {
            for (j, p) in img.chunks_mut(4).enumerate() {
                p.copy_from_slice(&[(j as u8).wrapping_add(i * 9), i * 20, 128, 255]);
            }
            to_i420(&img, w, h, w * 4, PixelOrder::Rgba, w, h, &mut frame);
            if let Some(f) = enc.encode_one(&frame).unwrap() {
                if sizes.is_empty() {
                    assert!(f.keyframe, "first frame must be IDR");
                    assert_eq!(&f.data[..4], &[0, 0, 0, 1], "Annex-B start code");
                    // SPS (type 7) with profile_idc 66 (baseline) must be present
                    let sps = f
                        .data
                        .windows(5)
                        .find(|w| w[..4] == [0, 0, 0, 1] && (w[4] & 0x1f) == 7);
                    assert!(sps.is_some());
                }
                sizes.push(f.data.len());
            }
        }
        assert!(sizes.len() >= 5);
        enc.request_keyframe();
        let f = enc.encode_one(&frame).unwrap().unwrap();
        assert!(f.keyframe);
        let types: Vec<u8> = nal_types(&f.data).collect();
        assert!(
            types.contains(&7) && types.contains(&8) && types.contains(&5),
            "{types:?}"
        );
    }

    #[test]
    fn nal_type_scanner() {
        let d = [
            0, 0, 0, 1, 0x67, 1, 2, 0, 0, 1, 0x68, 3, 0, 0, 0, 1, 0x65, 9,
        ];
        assert_eq!(nal_types(&d).collect::<Vec<_>>(), vec![7, 8, 5]);
        assert_eq!(nal_types(&[0, 0, 1]).count(), 0);
    }
}
