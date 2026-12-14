use ring::{digest, hmac};

fn valid_hex(s: &str) -> bool {
    s.len() == 64
        && s.bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

fn credential_id(server_url: &str) -> String {
    let hash = digest::digest(&digest::SHA256, server_url.as_bytes());
    hash.as_ref()
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

#[tauri::command]
pub fn signaling_proof(
    token: Option<String>,
    nonce: String,
    device_id: String,
    server_url: String,
) -> Result<String, String> {
    let token = token
        .or_else(|| vault::load(&credential_id(&server_url)))
        .ok_or("Missing signaling token")?;
    if !valid_hex(&token)
        || !valid_hex(&nonce)
        || !(1..=80).contains(&device_id.len())
        || !device_id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    {
        return Err("Invalid signaling credentials".into());
    }
    let key = hmac::Key::new(hmac::HMAC_SHA256, token.as_bytes());
    let message = format!("crossdesk-v1:{nonce}:{device_id}");
    let proof = hmac::sign(&key, message.as_bytes());
    Ok(proof.as_ref().iter().map(|b| format!("{b:02x}")).collect())
}

#[cfg(windows)]
mod vault {
    use windows_sys::Win32::Security::Credentials::*;

    fn target(id: &str) -> Vec<u16> {
        format!("CrossDesk/Signaling/v2/{id}\0")
            .encode_utf16()
            .collect()
    }

    pub fn save(id: &str, token: &str) -> bool {
        let mut name = target(id);
        let mut blob = token.as_bytes().to_vec();
        // CredWriteW copies both buffers before returning.
        unsafe {
            let mut entry: CREDENTIALW = std::mem::zeroed();
            entry.Type = CRED_TYPE_GENERIC;
            entry.TargetName = name.as_mut_ptr();
            entry.CredentialBlob = blob.as_mut_ptr();
            entry.CredentialBlobSize = blob.len() as u32;
            entry.Persist = CRED_PERSIST_LOCAL_MACHINE;
            CredWriteW(&entry, 0) != 0
        }
    }

    pub fn load(id: &str) -> Option<String> {
        let mut entry: *mut CREDENTIALW = std::ptr::null_mut();
        // CredReadW owns the returned allocation until CredFree.
        unsafe {
            if CredReadW(target(id).as_ptr(), CRED_TYPE_GENERIC, 0, &mut entry) == 0 {
                return None;
            }
            let result = if (*entry).CredentialBlobSize == 64 && !(*entry).CredentialBlob.is_null()
            {
                let bytes = std::slice::from_raw_parts((*entry).CredentialBlob, 64);
                String::from_utf8(bytes.to_vec()).ok()
            } else {
                None
            };
            CredFree(entry.cast());
            result
        }
    }
}

#[cfg(target_os = "macos")]
mod vault {
    use security_framework::passwords::{get_generic_password, set_generic_password};
    const SERVICE: &str = "CrossDesk/Signaling/v2";

    pub fn save(id: &str, token: &str) -> bool {
        set_generic_password(SERVICE, id, token.as_bytes()).is_ok()
    }

    pub fn load(id: &str) -> Option<String> {
        String::from_utf8(get_generic_password(SERVICE, id).ok()?).ok()
    }
}

#[cfg(not(any(windows, target_os = "macos")))]
mod vault {
    pub fn save(_: &str, _: &str) -> bool {
        false
    }
    pub fn load(_: &str) -> Option<String> {
        None
    }
}

#[tauri::command]
pub fn has_signaling_token(server_url: String) -> bool {
    vault::load(&credential_id(&server_url)).is_some()
}

#[tauri::command]
pub fn save_signaling_token(server_url: String, token: String) -> bool {
    valid_hex(&token) && vault::save(&credential_id(&server_url), &token)
}

#[cfg(test)]
mod tests {
    #[test]
    fn matches_server_proof() {
        let proof = super::signaling_proof(
            Some("a".repeat(64)),
            "b".repeat(64),
            "123-456-789".into(),
            "wss://example.com/".into(),
        );
        assert_eq!(
            proof.unwrap(),
            "d6864bfc7f28b8f079db4451fb6f21ad1397cdcb594c72fa6223ef84bbc0b91a"
        );
    }
}
