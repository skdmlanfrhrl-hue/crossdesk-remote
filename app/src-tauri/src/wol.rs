use std::net::UdpSocket;

pub fn get_primary_mac_address() -> Option<String> {
    mac_address::get_mac_address()
        .ok()
        .flatten()
        .map(|m| m.to_string())
}

pub fn parse_mac_address(mac: &str) -> Result<[u8; 6], String> {
    let cleaned: String = mac
        .chars()
        .filter(|c| c.is_ascii_hexdigit())
        .collect();

    if cleaned.len() != 12 {
        return Err(format!("유효하지 않은 MAC 주소 형식입니다: {mac}"));
    }

    let mut bytes = [0u8; 6];
    for (i, slot) in bytes.iter_mut().enumerate() {
        let slice = &cleaned[i * 2..i * 2 + 2];
        *slot = u8::from_str_radix(slice, 16)
            .map_err(|_| format!("MAC 주소 파싱 오류: {mac}"))?;
    }
    Ok(bytes)
}

pub fn build_magic_packet(mac_bytes: [u8; 6]) -> [u8; 102] {
    let mut packet = [0u8; 102];
    packet[..6].fill(0xFF);
    for chunk in packet[6..].chunks_exact_mut(6) {
        chunk.copy_from_slice(&mac_bytes);
    }
    packet
}

pub fn send_wol_packet(mac: &str) -> Result<(), String> {
    let mac_bytes = parse_mac_address(mac)?;
    let packet = build_magic_packet(mac_bytes);

    let socket = UdpSocket::bind("0.0.0.0:0")
        .map_err(|e| format!("UDP 소켓 생성 실패: {e}"))?;
    socket
        .set_broadcast(true)
        .map_err(|e| format!("브로드캐스트 설정 실패: {e}"))?;

    let mut sent = false;
    for target in ["255.255.255.255:9", "255.255.255.255:7"] {
        if socket.send_to(&packet, target).is_ok() {
            sent = true;
        }
    }

    if !sent {
        return Err("매직 패킷 전송에 실패했습니다.".to_string());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_parse_mac_address_formats() {
        assert_eq!(
            parse_mac_address("AA:BB:CC:DD:EE:FF").unwrap(),
            [0xAA, 0xBB, 0xCC, 0xDD, 0xEE, 0xFF]
        );
        assert_eq!(
            parse_mac_address("aa-bb-cc-dd-ee-ff").unwrap(),
            [0xAA, 0xBB, 0xCC, 0xDD, 0xEE, 0xFF]
        );
        assert!(parse_mac_address("invalid").is_err());
    }

    #[test]
    fn test_build_magic_packet() {
        let mac = [0x01, 0x02, 0x03, 0x04, 0x05, 0x06];
        let packet = build_magic_packet(mac);
        assert_eq!(&packet[..6], &[0xFF; 6]);
        for chunk in packet[6..].chunks_exact(6) {
            assert_eq!(chunk, &mac);
        }
    }
}
