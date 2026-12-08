use arboard::Clipboard;
use enigo::{Axis, Button, Coordinate, Direction, Enigo, Key, Keyboard, Mouse, Settings};
use image::{codecs::jpeg::JpegEncoder, imageops::FilterType, DynamicImage};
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

/// Captures the selected display, downscales if wider than `max_width`, and encodes as JPEG.
pub fn capture_monitor_jpeg(
    monitor_index: usize,
    max_width: u32,
    quality: u8,
) -> Result<(Vec<u8>, u32, u32), String> {
    let monitors = Monitor::all().map_err(|e| format!("Monitor::all failed: {e}"))?;
    let target = monitors
        .get(monitor_index)
        .or_else(|| monitors.iter().find(|m| m.is_primary().unwrap_or(false)))
        .or_else(|| monitors.first())
        .ok_or_else(|| "No monitors available".to_string())?;

    let rgba = target
        .capture_image()
        .map_err(|e| format!("Screen capture failed: {e}"))?;

    let orig_w = rgba.width();
    let orig_h = rgba.height();

    let rgb_img = DynamicImage::ImageRgba8(rgba).to_rgb8();
    let resized = if orig_w > max_width {
        let target_h = ((orig_h as f64) * (max_width as f64 / orig_w as f64)).round() as u32;
        image::imageops::resize(&rgb_img, max_width, target_h.max(1), FilterType::CatmullRom)
    } else {
        rgb_img
    };

    let mut buf = Vec::with_capacity(96 * 1024);
    let mut encoder = JpegEncoder::new_with_quality(&mut buf, quality);
    encoder
        .encode(
            resized.as_raw(),
            resized.width(),
            resized.height(),
            image::ExtendedColorType::Rgb8,
        )
        .map_err(|e| format!("JPEG encode failed: {e}"))?;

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
            } => {
                if let Some(k) = map_web_key(code, key, *map_cmd_to_ctrl) {
                    let _ = self.enigo.key(k, Direction::Press);
                }
            }
            ClientMessage::KeyUp {
                code,
                key,
                map_cmd_to_ctrl,
            } => {
                if let Some(k) = map_web_key(code, key, *map_cmd_to_ctrl) {
                    let _ = self.enigo.key(k, Direction::Release);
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
            | ClientMessage::SelectMonitor { .. }
            | ClientMessage::FileUpload { .. } => {}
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
        _ => {
            let mut chars = key.chars();
            if let (Some(ch), None) = (chars.next(), chars.next()) {
                Some(Key::Unicode(ch))
            } else {
                None
            }
        }
    }
}
