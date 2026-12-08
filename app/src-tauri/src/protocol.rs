use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceInfo {
    pub device_id: String,
    pub device_name: String,
    pub os: String,
    pub lan_ip: String,
    pub mac_address: Option<String>,
    pub host_port: u16,
    pub pin: String,
    pub host_running: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PeerInfo {
    pub device_id: String,
    pub device_name: String,
    pub os: String,
    pub ip: String,
    pub port: u16,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PermissionStatus {
    pub os: String,
    pub screen_recording: bool,
    pub accessibility: bool,
    pub needs_setup: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "kebab-case")]
pub enum ClientMessage {
    Auth {
        #[serde(default)]
        pin: String,
        #[serde(rename = "clientName")]
        client_name: String,
        #[serde(default, rename = "clientDeviceId")]
        client_device_id: String,
        #[serde(default, rename = "trustToken")]
        trust_token: Option<String>,
        #[serde(default, rename = "rememberDevice")]
        remember_device: bool,
        #[serde(default, rename = "isLocalBridge")]
        is_local_bridge: bool,
    },
    MouseMove {
        x: f64,
        y: f64,
    },
    MouseDown {
        x: f64,
        y: f64,
        button: String,
    },
    MouseUp {
        x: f64,
        y: f64,
        button: String,
    },
    MouseWheel {
        #[serde(rename = "deltaX")]
        delta_x: f64,
        #[serde(rename = "deltaY")]
        delta_y: f64,
    },
    KeyDown {
        code: String,
        key: String,
        #[serde(default, rename = "mapCmdToCtrl")]
        map_cmd_to_ctrl: bool,
    },
    KeyUp {
        code: String,
        key: String,
        #[serde(default, rename = "mapCmdToCtrl")]
        map_cmd_to_ctrl: bool,
    },
    ClipboardSet {
        text: String,
    },
    SetQuality {
        #[serde(rename = "maxWidth")]
        max_width: u32,
        quality: u8,
    },
    Ping,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "kebab-case")]
pub enum HostMessage {
    AuthOk {
        #[serde(rename = "deviceId")]
        device_id: String,
        #[serde(rename = "deviceName")]
        device_name: String,
        os: String,
        width: u32,
        height: u32,
        #[serde(skip_serializing_if = "Option::is_none", rename = "macAddress")]
        mac_address: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none", rename = "issuedTrustToken")]
        issued_trust_token: Option<String>,
    },
    AuthErr {
        reason: String,
    },
    ClipboardSync {
        text: String,
    },
    Pong,
}

/// Converts normalized coordinates `[0.0, 1.0]` to clamped pixel coordinates on the target screen.
pub fn normalized_to_pixel(nx: f64, ny: f64, width: i32, height: i32) -> (i32, i32) {
    let clamped_x = nx.clamp(0.0, 1.0);
    let clamped_y = ny.clamp(0.0, 1.0);
    let max_x = (width - 1).max(0) as f64;
    let max_y = (height - 1).max(0) as f64;
    ((clamped_x * max_x).round() as i32, (clamped_y * max_y).round() as i32)
}

/// Maps a browser `KeyboardEvent.code` to a canonical key identifier,
/// optionally translating macOS Meta (`Cmd`) <-> `Ctrl` across OS boundaries.
pub fn normalize_key_code(code: &str, map_cmd_to_ctrl: bool) -> &str {
    if map_cmd_to_ctrl {
        match code {
            "MetaLeft" => return "ControlLeft",
            "MetaRight" => return "ControlRight",
            _ => {}
        }
    }
    code
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_normalized_to_pixel_clamps_and_scales() {
        assert_eq!(normalized_to_pixel(0.0, 0.0, 1920, 1080), (0, 0));
        assert_eq!(normalized_to_pixel(1.0, 1.0, 1920, 1080), (1919, 1079));
        assert_eq!(normalized_to_pixel(0.5, 0.5, 1920, 1080), (960, 540));
        assert_eq!(normalized_to_pixel(-0.5, 1.5, 1920, 1080), (0, 1079));
    }

    #[test]
    fn test_normalize_key_code_cmd_to_ctrl() {
        assert_eq!(normalize_key_code("MetaLeft", true), "ControlLeft");
        assert_eq!(normalize_key_code("MetaRight", true), "ControlRight");
        assert_eq!(normalize_key_code("MetaLeft", false), "MetaLeft");
        assert_eq!(normalize_key_code("KeyC", true), "KeyC");
    }

    #[test]
    fn test_client_message_roundtrip() {
        let json = r#"{"type":"mouse-move","x":0.25,"y":0.75}"#;
        let parsed: ClientMessage = serde_json::from_str(json).unwrap();
        match parsed {
            ClientMessage::MouseMove { x, y } => {
                assert!((x - 0.25).abs() < f64::EPSILON);
                assert!((y - 0.75).abs() < f64::EPSILON);
            }
            _ => panic!("Unexpected variant"),
        }
    }
}
