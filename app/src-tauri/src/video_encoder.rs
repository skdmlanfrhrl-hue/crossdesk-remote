use openh264::encoder::{BitRate, Encoder, EncoderConfig, FrameRate, FrameType, IntraFramePeriod, RateControlMode, UsageType};
use openh264::formats::{RgbaSliceU8, YUVBuffer};
use openh264::OpenH264API;

pub struct H264ScreenEncoder {
    encoder: Encoder,
    width: usize,
    height: usize,
    yuv: YUVBuffer,
    rgba_scratch: Vec<u8>,
}

impl H264ScreenEncoder {
    pub fn new(width: u32, height: u32, bitrate_bps: u32, fps: u8) -> Result<Self, String> {
        let w = ((width.max(16)) & !1) as usize;
        let h = ((height.max(16)) & !1) as usize;

        let config = EncoderConfig::new()
            .bitrate(BitRate::from_bps(bitrate_bps))
            .max_frame_rate(FrameRate::from_hz(fps as f32))
            .usage_type(UsageType::ScreenContentRealTime)
            .rate_control_mode(RateControlMode::Bitrate)
            .intra_frame_period(IntraFramePeriod::from_num_frames(fps as u32 * 2))
            .skip_frames(false);

        let encoder = Encoder::with_api_config(OpenH264API::from_source(), config)
            .map_err(|e| format!("OpenH264 init failed: {e}"))?;

        Ok(Self {
            encoder,
            width: w,
            height: h,
            yuv: YUVBuffer::new(w, h),
            rgba_scratch: Vec::with_capacity(w * h * 4),
        })
    }

    pub fn dimensions(&self) -> (u32, u32) {
        (self.width as u32, self.height as u32)
    }

    pub fn force_keyframe(&mut self) {
        self.encoder.force_intra_frame();
    }

    /// Downscales `raw_rgba` (if `orig_w > max_width`) into `self.width x self.height`,
    /// converts to YUV420, encodes as Annex-B H.264, and returns `(is_keyframe, payload_with_header)`.
    pub fn encode_rgba(
        &mut self,
        raw_rgba: &[u8],
        orig_w: u32,
        orig_h: u32,
    ) -> Result<Option<Vec<u8>>, String> {
        if orig_w == 0 || orig_h == 0 || raw_rgba.len() < (orig_w * orig_h * 4) as usize {
            return Err("Invalid RGBA frame".to_string());
        }

        let target_w = self.width;
        let target_h = self.height;

        if orig_w as usize == target_w && orig_h as usize == target_h {
            self.yuv
                .read_rgba8(RgbaSliceU8::new(raw_rgba, (target_w, target_h)));
        } else {
            self.rgba_scratch.clear();
            self.rgba_scratch.resize(target_w * target_h * 4, 0);
            for ty in 0..target_h {
                let sy = (ty * orig_h as usize) / target_h;
                let src_row = sy * orig_w as usize * 4;
                let dst_row = ty * target_w * 4;
                for tx in 0..target_w {
                    let sx = (tx * orig_w as usize) / target_w;
                    let s_idx = src_row + sx * 4;
                    let d_idx = dst_row + tx * 4;
                    self.rgba_scratch[d_idx..d_idx + 4]
                        .copy_from_slice(&raw_rgba[s_idx..s_idx + 4]);
                }
            }
            self.yuv
                .read_rgba8(RgbaSliceU8::new(&self.rgba_scratch, (target_w, target_h)));
        }

        let bitstream = self
            .encoder
            .encode(&self.yuv)
            .map_err(|e| format!("H.264 encode failed: {e}"))?;

        let frame_type = bitstream.frame_type();
        if matches!(frame_type, FrameType::Skip | FrameType::Invalid) {
            return Ok(None);
        }

        let is_key = matches!(frame_type, FrameType::IDR | FrameType::I);
        let nal_len = 5;
        let mut out = Vec::with_capacity(nal_len + 16384);
        out.push(if is_key { 0x01 } else { 0x02 });
        out.extend_from_slice(&(target_w as u16).to_be_bytes());
        out.extend_from_slice(&(target_h as u16).to_be_bytes());
        bitstream.write_vec(&mut out);

        if out.len() <= 5 {
            return Ok(None);
        }
        Ok(Some(out))
    }
}

pub fn compute_even_target_size(orig_w: u32, orig_h: u32, max_width: u32) -> (u32, u32) {
    let (w, h) = if orig_w > max_width {
        let th = ((orig_h as f64) * (max_width as f64 / orig_w as f64)).round() as u32;
        (max_width, th.max(16))
    } else {
        (orig_w.max(16), orig_h.max(16))
    };
    (w & !1, h & !1)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_h264_encoder_produces_annex_b_keyframe() {
        let mut enc = H264ScreenEncoder::new(320, 240, 1_500_000, 30).unwrap();
        let mut rgba = vec![0u8; 320 * 240 * 4];
        for (i, chunk) in rgba.chunks_exact_mut(4).enumerate() {
            chunk[0] = (i % 255) as u8;
            chunk[1] = 120;
            chunk[2] = 200;
            chunk[3] = 255;
        }
        let packet = enc.encode_rgba(&rgba, 320, 240).unwrap().unwrap();
        assert_eq!(packet[0], 0x01); // Keyframe tag
        assert_eq!(u16::from_be_bytes([packet[1], packet[2]]), 320);
        assert_eq!(u16::from_be_bytes([packet[3], packet[4]]), 240);
        assert!(packet[5..].windows(4).any(|w| w == [0, 0, 0, 1]));
    }
}
