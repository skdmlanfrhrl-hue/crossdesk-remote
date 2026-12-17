use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceInfo {
    pub device_id: String,
    pub device_name: String,
    pub os: String,
    pub lan_ip: String,
    pub tailscale_ip: Option<String>,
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
pub struct MonitorInfo {
    pub index: usize,
    pub name: String,
    pub width: u32,
    pub height: u32,
    pub is_primary: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteFileEntry {
    pub name: String,
    pub is_dir: bool,
    pub size: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SavedPcRecord {
    pub device_id: String,
    pub device_name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub nickname: Option<String>,
    pub os: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_ip: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_port: Option<u16>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mac_address: Option<String>,
    pub trust_token: String,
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
        #[serde(default, rename = "supportsH264")]
        supports_h264: bool,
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
        #[serde(default, rename = "mapCapsToHangul")]
        map_caps_to_hangul: bool,
    },
    KeyUp {
        code: String,
        key: String,
        #[serde(default, rename = "mapCmdToCtrl")]
        map_cmd_to_ctrl: bool,
        #[serde(default, rename = "mapCapsToHangul")]
        map_caps_to_hangul: bool,
    },
    SendCombo {
        keys: Vec<String>,
    },
    ClipboardSet {
        text: String,
    },
    SetQuality {
        #[serde(rename = "maxWidth")]
        max_width: u32,
        quality: u8,
        #[serde(default)]
        fps: Option<u8>,
    },
    SetCodec {
        codec: String,
    },
    SelectMonitor {
        index: usize,
    },
    FileUpload {
        name: String,
        #[serde(rename = "dataBase64")]
        data_base64: String,
    },
    FileChunkStart {
        #[serde(rename = "transferId")]
        transfer_id: String,
        name: String,
        #[serde(rename = "totalSize")]
        total_size: u64,
    },
    FileChunkData {
        #[serde(rename = "transferId")]
        transfer_id: String,
        #[serde(rename = "dataBase64")]
        data_base64: String,
    },
    FileChunkEnd {
        #[serde(rename = "transferId")]
        transfer_id: String,
    },
    ListDir {
        #[serde(default)]
        path: Option<String>,
    },
    DownloadFile {
        path: String,
    },
    Ping {
        #[serde(default)]
        ts: Option<u64>,
    },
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
        #[serde(default)]
        monitors: Vec<MonitorInfo>,
        #[serde(skip_serializing_if = "Option::is_none", rename = "macAddress")]
        mac_address: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none", rename = "issuedTrustToken")]
        issued_trust_token: Option<String>,
    },
    AuthErr {
        reason: String,
    },
    MonitorChanged {
        index: usize,
        width: u32,
        height: u32,
    },
    FileSaved {
        name: String,
        path: String,
    },
    DirList {
        path: String,
        parent: Option<String>,
        entries: Vec<RemoteFileEntry>,
    },
    DownloadChunkStart {
        #[serde(rename = "transferId")]
        transfer_id: String,
        name: String,
        #[serde(rename = "totalSize")]
        total_size: u64,
    },
    DownloadChunkData {
        #[serde(rename = "transferId")]
        transfer_id: String,
        #[serde(rename = "dataBase64")]
        data_base64: String,
    },
    DownloadChunkEnd {
        #[serde(rename = "transferId")]
        transfer_id: String,
    },
    DownloadErr {
        message: String,
    },
    ClipboardSync {
        text: String,
    },
    Pong {
        #[serde(default)]
        ts: Option<u64>,
    },
}

/// Converts normalized coordinates `[0.0, 1.0]` to clamped pixel coordinates on the target monitor,
/// accounting for multi-monitor virtual desktop offsets `(origin_x, origin_y)`.
pub fn normalized_to_pixel_with_origin(
    nx: f64,
    ny: f64,
    origin_x: i32,
    origin_y: i32,
    width: i32,
    height: i32,
) -> (i32, i32) {
    let clamped_x = nx.clamp(0.0, 1.0);
    let clamped_y = ny.clamp(0.0, 1.0);
    let max_x = (width - 1).max(0) as f64;
    let max_y = (height - 1).max(0) as f64;
    (
        origin_x + (clamped_x * max_x).round() as i32,
        origin_y + (clamped_y * max_y).round() as i32,
    )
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

/// Decodes a standard base64 string into bytes.
pub fn decode_base64(input: &str) -> Result<Vec<u8>, String> {
    fn val(b: u8) -> Result<u8, String> {
        match b {
            b'A'..=b'Z' => Ok(b - b'A'),
            b'a'..=b'z' => Ok(b - b'a' + 26),
            b'0'..=b'9' => Ok(b - b'0' + 52),
            b'+' => Ok(62),
            b'/' => Ok(63),
            _ => Err("Invalid base64 character".to_string()),
        }
    }

    let bytes: Vec<u8> = input
        .bytes()
        .filter(|b| !b.is_ascii_whitespace())
        .collect();
    if bytes.len() % 4 != 0 {
        return Err("Invalid base64 length".to_string());
    }

    let mut out = Vec::with_capacity((bytes.len() / 4) * 3);
    for chunk in bytes.chunks_exact(4) {
        let a = val(chunk[0])?;
        let b = val(chunk[1])?;
        out.push((a << 2) | (b >> 4));
        if chunk[2] != b'=' {
            let c = val(chunk[2])?;
            out.push((b << 4) | (c >> 2));
            if chunk[3] != b'=' {
                let d = val(chunk[3])?;
                out.push((c << 6) | d);
            }
        }
    }
    Ok(out)
}

/// Encodes bytes into a standard base64 string.
pub fn encode_base64(input: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(input.len().div_ceil(3) * 4);
    for chunk in input.chunks(3) {
        let b0 = chunk[0] as usize;
        let b1 = if chunk.len() > 1 { chunk[1] as usize } else { 0 };
        let b2 = if chunk.len() > 2 { chunk[2] as usize } else { 0 };
        out.push(TABLE[(b0 >> 2) & 0x3F] as char);
        out.push(TABLE[((b0 << 4) | (b1 >> 4)) & 0x3F] as char);
        out.push(if chunk.len() > 1 {
            TABLE[((b1 << 2) | (b2 >> 6)) & 0x3F] as char
        } else {
            '='
        });
        out.push(if chunk.len() > 2 {
            TABLE[b2 & 0x3F] as char
        } else {
            '='
        });
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_normalized_to_pixel_with_origin() {
        assert_eq!(
            normalized_to_pixel_with_origin(0.0, 0.0, 1920, 0, 1920, 1080),
            (1920, 0)
        );
        assert_eq!(
            normalized_to_pixel_with_origin(1.0, 1.0, 0, 0, 1920, 1080),
            (1919, 1079)
        );
        assert_eq!(
            normalized_to_pixel_with_origin(0.5, 0.5, 0, 0, 1920, 1080),
            (960, 540)
        );
    }

    #[test]
    fn test_normalize_key_code_cmd_to_ctrl() {
        assert_eq!(normalize_key_code("MetaLeft", true), "ControlLeft");
        assert_eq!(normalize_key_code("MetaRight", true), "ControlRight");
        assert_eq!(normalize_key_code("MetaLeft", false), "MetaLeft");
        assert_eq!(normalize_key_code("KeyC", true), "KeyC");
    }

    #[test]
    fn test_decode_base64() {
        assert_eq!(decode_base64("SGVsbG8=").unwrap(), b"Hello");
        assert_eq!(decode_base64("Q3Jvc3NEZXNr").unwrap(), b"CrossDesk");
        assert_eq!(encode_base64(b"Hello"), "SGVsbG8=");
        assert_eq!(encode_base64(b"CrossDesk"), "Q3Jvc3NEZXNr");
        assert_eq!(decode_base64(&encode_base64(b"A")).unwrap(), b"A");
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
