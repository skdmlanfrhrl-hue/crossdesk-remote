use std::fs;
use std::path::PathBuf;
use std::sync::Mutex;

use crate::protocol::SavedPcRecord;

pub struct SavedPcsStore {
    path: PathBuf,
    records: Mutex<Vec<SavedPcRecord>>,
}

impl SavedPcsStore {
    pub fn load(path: PathBuf) -> Self {
        let records = fs::read_to_string(&path)
            .ok()
            .and_then(|s| serde_json::from_str::<Vec<SavedPcRecord>>(&s).ok())
            .unwrap_or_default();
        Self {
            path,
            records: Mutex::new(records),
        }
    }

    pub fn list(&self) -> Vec<SavedPcRecord> {
        self.records
            .lock()
            .map(|g| g.clone())
            .unwrap_or_default()
    }

    pub fn upsert(&self, mut incoming: SavedPcRecord) -> Vec<SavedPcRecord> {
        if let Ok(mut guard) = self.records.lock() {
            if let Some(existing) = guard.iter().find(|r| r.device_id == incoming.device_id) {
                if incoming.nickname.is_none() {
                    incoming.nickname = existing.nickname.clone();
                }
                if incoming.last_ip.is_none() {
                    incoming.last_ip = existing.last_ip.clone();
                }
                if incoming.last_port.is_none() {
                    incoming.last_port = existing.last_port;
                }
                if incoming.mac_address.is_none() {
                    incoming.mac_address = existing.mac_address.clone();
                }
            }
            guard.retain(|r| r.device_id != incoming.device_id);
            guard.insert(0, incoming);
            self.persist(&guard);
            return guard.clone();
        }
        Vec::new()
    }

    pub fn set_nickname(&self, device_id: &str, nickname: Option<String>) -> Vec<SavedPcRecord> {
        let cleaned = nickname
            .map(|n| n.trim().to_string())
            .filter(|n| !n.is_empty());
        if let Ok(mut guard) = self.records.lock() {
            if let Some(rec) = guard.iter_mut().find(|r| r.device_id == device_id) {
                rec.nickname = cleaned;
                self.persist(&guard);
            }
            return guard.clone();
        }
        Vec::new()
    }

    pub fn remove(&self, device_id: &str) -> Vec<SavedPcRecord> {
        if let Ok(mut guard) = self.records.lock() {
            guard.retain(|r| r.device_id != device_id);
            self.persist(&guard);
            return guard.clone();
        }
        Vec::new()
    }

    pub fn merge_if_empty(&self, items: Vec<SavedPcRecord>) -> Vec<SavedPcRecord> {
        if let Ok(mut guard) = self.records.lock() {
            if guard.is_empty() && !items.is_empty() {
                *guard = items;
                self.persist(&guard);
            }
            return guard.clone();
        }
        Vec::new()
    }

    fn persist(&self, list: &[SavedPcRecord]) {
        if let Some(parent) = self.path.parent() {
            let _ = fs::create_dir_all(parent);
        }
        if let Ok(json) = serde_json::to_string_pretty(list) {
            let _ = fs::write(&self.path, json);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_saved_pcs_upsert_nickname_and_persist() {
        let path = std::env::temp_dir().join("crossdesk_test_saved_pcs.json");
        let _ = fs::remove_file(&path);

        let store = SavedPcsStore::load(path.clone());
        store.upsert(SavedPcRecord {
            device_id: "100-200-300".into(),
            device_name: "DESKTOP-WIN".into(),
            nickname: None,
            os: "windows".into(),
            last_ip: Some("192.168.0.10".into()),
            last_port: Some(47832),
            mac_address: Some("AA:BB:CC:DD:EE:FF".into()),
            trust_token: "tok123".into(),
        });

        store.set_nickname("100-200-300", Some("거실 윈도우".into()));

        // Re-upsert without nickname should preserve existing nickname
        store.upsert(SavedPcRecord {
            device_id: "100-200-300".into(),
            device_name: "DESKTOP-WIN".into(),
            nickname: None,
            os: "windows".into(),
            last_ip: None,
            last_port: None,
            mac_address: None,
            trust_token: "tok456".into(),
        });

        let reloaded = SavedPcsStore::load(path.clone());
        let list = reloaded.list();
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].nickname.as_deref(), Some("거실 윈도우"));
        assert_eq!(list[0].trust_token, "tok456");
        assert_eq!(list[0].mac_address.as_deref(), Some("AA:BB:CC:DD:EE:FF"));

        let _ = fs::remove_file(&path);
    }
}
