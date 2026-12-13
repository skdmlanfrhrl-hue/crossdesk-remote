use arboard::Clipboard;
use enigo::{Axis, Button, Coordinate, Direction, Enigo, Key, Keyboard, Mouse, Settings};
use image::{codecs::jpeg::JpegEncoder, imageops::FilterType};
use xcap::Monitor;

use crate::protocol::{
    normalize_key_code, normalized_to_pixel_with_origin, ClientMessage, MonitorInfo,
    PermissionStatus,
};

#[cfg(target_os = "macos")]
#[link(name = "CoreGraphics", kind = "framework")]
unsafe extern "C" {
    fn CGPreflightScreenCaptureAccess() -> bool;
}

#[cfg(target_os = "macos")]
#[link(name = "ApplicationServices", kind = "framework")]
unsafe extern "C" {
    fn AXIsProcessTrusted() -> bool;
}

pub fn current_os_name() -> &'static str {
    if cfg!(target_os = "macos") {
        "macos"
    } else if cfg!(target_os = "windows") {
        "windows"
    } else {
        "linux"
    }
}

pub fn check_permissions() -> PermissionStatus {
    #[cfg(target_os = "macos")]
    {
        let screen_recording = unsafe { CGPreflightScreenCaptureAccess() };
        let accessibility = unsafe { AXIsProcessTrusted() };
        PermissionStatus {
            os: "macos".to_string(),
            screen_recording,
            accessibility,
            needs_setup: !screen_recording || !accessibility,
        }
    }
    #[cfg(not(target_os = "macos"))]
    {
        PermissionStatus {
            os: current_os_name().to_string(),
            screen_recording: true,
            accessibility: true,
            needs_setup: false,
        }
    }
}

pub fn list_monitors() -> Vec<MonitorInfo> {
    let Ok(monitors) = Monitor::all() else {
        return Vec::new();
    };
    monitors
        .into_iter()
        .enumerate()
        .map(|(index, m)| MonitorInfo {
            index,
            name: m
                .name()
                .unwrap_or_else(|_| format!("모니터 {}", index + 1)),
            width: m.width().unwrap_or(1920),
            height: m.height().unwrap_or(1080),
            is_primary: m.is_primary().unwrap_or(index == 0),
        })
        .collect()
}

pub fn monitor_bounds(monitor_index: usize) -> Result<(i32, i32, u32, u32), String> {
    let monitors = Monitor::all().map_err(|e| format!("Failed to list monitors: {e}"))?;
    let target = monitors
        .get(monitor_index)
        .or_else(|| monitors.iter().find(|m| m.is_primary().unwrap_or(false)))
        .or_else(|| monitors.first())
        .ok_or_else(|| "No monitors found".to_string())?;

    let x = target.x().unwrap_or(0);
    let y = target.y().unwrap_or(0);
    let w = target.width().map_err(|e| format!("Monitor width error: {e}"))?;
    let h = target.height().map_err(|e| format!("Monitor height error: {e}"))?;
    Ok((x, y, w, h))
}

pub fn get_monitor_handle(monitor_index: usize) -> Result<Monitor, String> {
    let monitors = Monitor::all().map_err(|e| format!("Monitor::all failed: {e}"))?;
    monitors
        .into_iter()
        .nth(monitor_index)
        .or_else(|| {
            Monitor::all()
                .ok()
                .and_then(|v| v.into_iter().find(|m| m.is_primary().unwrap_or(false)))
        })
        .or_else(|| Monitor::all().ok().and_then(|v| v.into_iter().next()))
        .ok_or_else(|| "No monitors available".to_string())
}

/// Encodes an RGBA frame buffer to JPEG, using a single-pass downscaler for fast modes.
pub fn encode_rgba_frame_to_jpeg(
    raw: &[u8],
    orig_w: u32,
    orig_h: u32,
    max_width: u32,
    quality: u8,
    fast_resize: bool,
) -> Result<Vec<u8>, String> {
    if orig_w == 0 || orig_h == 0 || raw.len() < (orig_w * orig_h * 4) as usize {
        return Err("Invalid frame buffer".to_string());
    }

    let (rgb_bytes, out_w, out_h) = if orig_w > max_width {
        let target_h = ((orig_h as f64) * (max_width as f64 / orig_w as f64)).round() as u32;
        let target_h = target_h.max(1);
        if fast_resize && max_width <= 1600 {
            // Single-pass nearest-neighbor RGBA -> RGB downscale (minimal CPU & 1 allocation)
            let mut rgb = Vec::with_capacity((max_width * target_h * 3) as usize);
            for ty in 0..target_h {
                let sy = ((ty as u64 * orig_h as u64) / target_h as u64) as usize;
                let row_off = sy * orig_w as usize * 4;
                for tx in 0..max_width {
                    let sx = ((tx as u64 * orig_w as u64) / max_width as u64) as usize;
                    let idx = row_off + sx * 4;
                    rgb.extend_from_slice(&raw[idx..idx + 3]);
                }
            }
            (rgb, max_width, target_h)
        } else {
            let rgba_img = image::RgbaImage::from_raw(orig_w, orig_h, raw.to_vec())
                .ok_or_else(|| "Failed to wrap RGBA frame".to_string())?;
            let filter = if fast_resize {
                FilterType::Triangle
            } else {
                FilterType::CatmullRom
            };
            let resized_rgba = image::imageops::resize(&rgba_img, max_width, target_h, filter);
            let w = resized_rgba.width();
            let h = resized_rgba.height();
            let mut rgb = Vec::with_capacity((w * h * 3) as usize);
            for px in resized_rgba.as_raw().chunks_exact(4) {
                rgb.extend_from_slice(&px[..3]);
            }
            (rgb, w, h)
        }
    } else {
        let mut rgb = Vec::with_capacity((orig_w * orig_h * 3) as usize);
        for px in raw.chunks_exact(4) {
            rgb.extend_from_slice(&px[..3]);
        }
        (rgb, orig_w, orig_h)
    };

    let mut buf = Vec::with_capacity(96 * 1024);
    let mut encoder = JpegEncoder::new_with_quality(&mut buf, quality);
    encoder
        .encode(&rgb_bytes, out_w, out_h, image::ExtendedColorType::Rgb8)
        .map_err(|e| format!("JPEG encode failed: {e}"))?;

    Ok(buf)
}

/// Captures from a cached `Monitor` handle, resizes before RGB conversion to minimize copies, and encodes as JPEG.
pub fn capture_from_monitor(
    target: &Monitor,
    max_width: u32,
    quality: u8,
    fast_resize: bool,
) -> Result<(Vec<u8>, u32, u32), String> {
    let rgba = target
        .capture_image()
        .map_err(|e| format!("Screen capture failed: {e}"))?;

    let orig_w = rgba.width();
    let orig_h = rgba.height();
    let buf = encode_rgba_frame_to_jpeg(rgba.as_raw(), orig_w, orig_h, max_width, quality, fast_resize)?;
    Ok((buf, orig_w, orig_h))
}

pub fn get_clipboard_text() -> Result<String, String> {
    let mut clipboard = Clipboard::new().map_err(|e| format!("Clipboard init failed: {e}"))?;
    clipboard.get_text().map_err(|e| format!("Clipboard read failed: {e}"))
}

pub fn set_clipboard_text(text: &str) -> Result<(), String> {
    let mut clipboard = Clipboard::new().map_err(|e| format!("Clipboard init failed: {e}"))?;
    clipboard
        .set_text(text.to_string())
        .map_err(|e| format!("Clipboard write failed: {e}"))
}

pub struct InputInjector {
    enigo: Enigo,
}

impl InputInjector {
    pub fn new() -> Result<Self, String> {
        let enigo =
            Enigo::new(&Settings::default()).map_err(|e| format!("Enigo init failed: {e}"))?;
        Ok(Self { enigo })
    }

    pub fn handle_message(
        &mut self,
        msg: &ClientMessage,
        origin_x: i32,
        origin_y: i32,
        screen_w: i32,
        screen_h: i32,
    ) {
        match msg {
            ClientMessage::MouseMove { x, y } => {
                let (px, py) =
                    normalized_to_pixel_with_origin(*x, *y, origin_x, origin_y, screen_w, screen_h);
                let _ = self.enigo.move_mouse(px, py, Coordinate::Abs);
            }
            ClientMessage::MouseDown { x, y, button } => {
                let (px, py) =
                    normalized_to_pixel_with_origin(*x, *y, origin_x, origin_y, screen_w, screen_h);
                let _ = self.enigo.move_mouse(px, py, Coordinate::Abs);
                let _ = self.enigo.button(parse_mouse_button(button), Direction::Press);
            }
            ClientMessage::MouseUp { x, y, button } => {
                let (px, py) =
                    normalized_to_pixel_with_origin(*x, *y, origin_x, origin_y, screen_w, screen_h);
                let _ = self.enigo.move_mouse(px, py, Coordinate::Abs);
                let _ = self.enigo.button(parse_mouse_button(button), Direction::Release);
            }
            ClientMessage::MouseWheel { delta_x, delta_y } => {
                if delta_y.abs() > 0.01 {
                    let steps = (*delta_y / 40.0).round() as i32;
                    if steps != 0 {
                        let _ = self.enigo.scroll(steps, Axis::Vertical);
                    }
                }
                if delta_x.abs() > 0.01 {
                    let steps = (*delta_x / 40.0).round() as i32;
                    if steps != 0 {
                        let _ = self.enigo.scroll(steps, Axis::Horizontal);
                    }
                }
            }
            ClientMessage::KeyDown {
                code,
                key,
                map_cmd_to_ctrl,
                map_caps_to_hangul,
            } => {
                if code == "CapsLock" && *map_caps_to_hangul {
                    #[cfg(target_os = "windows")]
                    {
                        let _ = self.enigo.key(Key::Hangul, Direction::Click);
                    }
                    #[cfg(not(target_os = "windows"))]
                    {
                        let _ = self.enigo.key(Key::CapsLock, Direction::Click);
                    }
                    return;
                }
                if let Some(k) = map_web_key(code, key, *map_cmd_to_ctrl) {
                    if matches!(k, Key::Unicode(_)) {
                        let _ = self.enigo.key(k, Direction::Click);
                    } else {
                        let _ = self.enigo.key(k, Direction::Press);
                    }
                }
            }
            ClientMessage::KeyUp {
                code,
                key,
                map_cmd_to_ctrl,
                map_caps_to_hangul,
            } => {
                if code == "CapsLock" && *map_caps_to_hangul {
                    return;
                }
                if let Some(k) = map_web_key(code, key, *map_cmd_to_ctrl) {
                    if !matches!(k, Key::Unicode(_)) {
                        let _ = self.enigo.key(k, Direction::Release);
                    }
                }
            }
            ClientMessage::SendCombo { keys } => {
                let mapped: Vec<Key> = keys
                    .iter()
                    .filter_map(|k| map_web_key(k, k, false))
                    .collect();
                for k in &mapped {
                    let _ = self.enigo.key(*k, Direction::Press);
                }
                for k in mapped.iter().rev() {
                    let _ = self.enigo.key(*k, Direction::Release);
                }
            }
            ClientMessage::ClipboardSet { text } => {
                let _ = set_clipboard_text(text);
            }
            ClientMessage::Auth { .. }
            | ClientMessage::Ping { .. }
            | ClientMessage::SetQuality { .. }
            | ClientMessage::SetCodec { .. }
            | ClientMessage::SelectMonitor { .. }
            | ClientMessage::FileUpload { .. }
            | ClientMessage::FileChunkStart { .. }
            | ClientMessage::FileChunkData { .. }
            | ClientMessage::FileChunkEnd { .. }
            | ClientMessage::ListDir { .. }
            | ClientMessage::DownloadFile { .. } => {}
        }
    }
}

fn parse_mouse_button(button: &str) -> Button {
    match button {
        "right" => Button::Right,
        "middle" => Button::Middle,
        _ => Button::Left,
    }
}

fn map_web_key(code: &str, key: &str, map_cmd_to_ctrl: bool) -> Option<Key> {
    let normalized = normalize_key_code(code, map_cmd_to_ctrl);
    match normalized {
        "Enter" | "NumpadEnter" => Some(Key::Return),
        "Tab" => Some(Key::Tab),
        "Space" => Some(Key::Space),
        "Backspace" => Some(Key::Backspace),
        "Delete" => Some(Key::Delete),
        "Escape" => Some(Key::Escape),
        "ArrowUp" => Some(Key::UpArrow),
        "ArrowDown" => Some(Key::DownArrow),
        "ArrowLeft" => Some(Key::LeftArrow),
        "ArrowRight" => Some(Key::RightArrow),
        "Home" => Some(Key::Home),
        "End" => Some(Key::End),
        "PageUp" => Some(Key::PageUp),
        "PageDown" => Some(Key::PageDown),
        "ShiftLeft" | "ShiftRight" => Some(Key::Shift),
        "ControlLeft" | "ControlRight" => Some(Key::Control),
        "AltLeft" | "AltRight" => Some(Key::Alt),
        "MetaLeft" | "MetaRight" => Some(Key::Meta),
        "CapsLock" => Some(Key::CapsLock),
        "F1" => Some(Key::F1),
        "F2" => Some(Key::F2),
        "F3" => Some(Key::F3),
        "F4" => Some(Key::F4),
        "F5" => Some(Key::F5),
        "F6" => Some(Key::F6),
        "F7" => Some(Key::F7),
        "F8" => Some(Key::F8),
        "F9" => Some(Key::F9),
        "F10" => Some(Key::F10),
        "F11" => Some(Key::F11),
        "F12" => Some(Key::F12),
        #[cfg(target_os = "windows")]
        "KeyA" => Some(Key::A),
        #[cfg(target_os = "windows")]
        "KeyB" => Some(Key::B),
        #[cfg(target_os = "windows")]
        "KeyC" => Some(Key::C),
        #[cfg(target_os = "windows")]
        "KeyD" => Some(Key::D),
        #[cfg(target_os = "windows")]
        "KeyE" => Some(Key::E),
        #[cfg(target_os = "windows")]
        "KeyF" => Some(Key::F),
        #[cfg(target_os = "windows")]
        "KeyG" => Some(Key::G),
        #[cfg(target_os = "windows")]
        "KeyH" => Some(Key::H),
        #[cfg(target_os = "windows")]
        "KeyI" => Some(Key::I),
        #[cfg(target_os = "windows")]
        "KeyJ" => Some(Key::J),
        #[cfg(target_os = "windows")]
        "KeyK" => Some(Key::K),
        #[cfg(target_os = "windows")]
        "KeyL" => Some(Key::L),
        #[cfg(target_os = "windows")]
        "KeyM" => Some(Key::M),
        #[cfg(target_os = "windows")]
        "KeyN" => Some(Key::N),
        #[cfg(target_os = "windows")]
        "KeyO" => Some(Key::O),
        #[cfg(target_os = "windows")]
        "KeyP" => Some(Key::P),
        #[cfg(target_os = "windows")]
        "KeyQ" => Some(Key::Q),
        #[cfg(target_os = "windows")]
        "KeyR" => Some(Key::R),
        #[cfg(target_os = "windows")]
        "KeyS" => Some(Key::S),
        #[cfg(target_os = "windows")]
        "KeyT" => Some(Key::T),
        #[cfg(target_os = "windows")]
        "KeyU" => Some(Key::U),
        #[cfg(target_os = "windows")]
        "KeyV" => Some(Key::V),
        #[cfg(target_os = "windows")]
        "KeyW" => Some(Key::W),
        #[cfg(target_os = "windows")]
        "KeyX" => Some(Key::X),
        #[cfg(target_os = "windows")]
        "KeyY" => Some(Key::Y),
        #[cfg(target_os = "windows")]
        "KeyZ" => Some(Key::Z),
        #[cfg(target_os = "windows")]
        "Digit0" => Some(Key::Num0),
        #[cfg(target_os = "windows")]
        "Digit1" => Some(Key::Num1),
        #[cfg(target_os = "windows")]
        "Digit2" => Some(Key::Num2),
        #[cfg(target_os = "windows")]
        "Digit3" => Some(Key::Num3),
        #[cfg(target_os = "windows")]
        "Digit4" => Some(Key::Num4),
        #[cfg(target_os = "windows")]
        "Digit5" => Some(Key::Num5),
        #[cfg(target_os = "windows")]
        "Digit6" => Some(Key::Num6),
        #[cfg(target_os = "windows")]
        "Digit7" => Some(Key::Num7),
        #[cfg(target_os = "windows")]
        "Digit8" => Some(Key::Num8),
        #[cfg(target_os = "windows")]
        "Digit9" => Some(Key::Num9),
        #[cfg(target_os = "windows")]
        "Semicolon" => Some(Key::OEM1),
        #[cfg(target_os = "windows")]
        "Equal" => Some(Key::OEMPlus),
        #[cfg(target_os = "windows")]
        "Comma" => Some(Key::OEMComma),
        #[cfg(target_os = "windows")]
        "Minus" => Some(Key::OEMMinus),
        #[cfg(target_os = "windows")]
        "Period" => Some(Key::OEMPeriod),
        #[cfg(target_os = "windows")]
        "Slash" => Some(Key::OEM2),
        #[cfg(target_os = "windows")]
        "Backquote" => Some(Key::OEM3),
        #[cfg(target_os = "windows")]
        "BracketLeft" => Some(Key::OEM4),
        #[cfg(target_os = "windows")]
        "Backslash" => Some(Key::OEM5),
        #[cfg(target_os = "windows")]
        "BracketRight" => Some(Key::OEM6),
        #[cfg(target_os = "windows")]
        "Quote" => Some(Key::OEM7),
        _ => {
            if let Some(ch) = physical_code_to_char(normalized) {
                return Some(Key::Unicode(ch));
            }
            let mut chars = key.chars();
            if let (Some(ch), None) = (chars.next(), chars.next()) {
                Some(Key::Unicode(ch))
            } else {
                None
            }
        }
    }
}

fn physical_code_to_char(code: &str) -> Option<char> {
    if let Some(rest) = code.strip_prefix("Key") {
        if rest.len() == 1 {
            return rest.chars().next().map(|c| c.to_ascii_lowercase());
        }
    }
    if let Some(rest) = code.strip_prefix("Digit") {
        if rest.len() == 1 {
            return rest.chars().next();
        }
    }
    None
}
