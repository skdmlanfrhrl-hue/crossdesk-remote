use std::collections::HashMap;
use std::fs;
use std::path::PathBuf;
use std::sync::Mutex;

use rand::RngExt;
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TrustedClientRecord {
    pub device_id: String,
    pub device_name: String,
    pub trust_token: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TrustedClientView {
    pub device_id: String,
    pub device_name: String,
}

pub struct TrustedStore {
    path: PathBuf,
    records: Mutex<HashMap<String, TrustedClientRecord>>,
}

impl TrustedStore {
    pub fn load(path: PathBuf) -> Self {
        let mut map = HashMap::new();
        if let Ok(content) = fs::read_to_string(&path) {
            if let Ok(list) = serde_json::from_str::<Vec<TrustedClientRecord>>(&content) {
                for rec in list {
                    map.insert(rec.device_id.clone(), rec);
                }
            }
        }
        Self {
            path,
            records: Mutex::new(map),
        }
    }

    pub fn verify(&self, device_id: &str, trust_token: &str) -> bool {
        if device_id.is_empty() || trust_token.is_empty() {
            return false;
        }
        self.records
            .lock()
            .ok()
            .and_then(|guard| guard.get(device_id).map(|r| r.trust_token == trust_token))
            .unwrap_or(false)
    }

    pub fn issue_or_update(&self, device_id: &str, device_name: &str) -> String {
        let token = generate_trust_token();
        if let Ok(mut guard) = self.records.lock() {
            guard.insert(
                device_id.to_string(),
                TrustedClientRecord {
                    device_id: device_id.to_string(),
                    device_name: device_name.to_string(),
                    trust_token: token.clone(),
                },
            );
            self.persist(&guard);
        }
        token
    }

    pub fn list_views(&self) -> Vec<TrustedClientView> {
        self.records
            .lock()
            .map(|guard| {
                guard
                    .values()
                    .map(|r| TrustedClientView {
                        device_id: r.device_id.clone(),
                        device_name: r.device_name.clone(),
                    })
                    .collect()
            })
            .unwrap_or_default()
    }

    pub fn remove(&self, device_id: &str) {
        if let Ok(mut guard) = self.records.lock() {
            guard.remove(device_id);
            self.persist(&guard);
        }
    }

    fn persist(&self, map: &HashMap<String, TrustedClientRecord>) {
        if let Some(parent) = self.path.parent() {
            let _ = fs::create_dir_all(parent);
        }
        let list: Vec<&TrustedClientRecord> = map.values().collect();
        if let Ok(json) = serde_json::to_string_pretty(&list) {
            let _ = fs::write(&self.path, json);
        }
    }
}

fn generate_trust_token() -> String {
    let mut rng = rand::rng();
    let bytes: [u8; 24] = rng.random();
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_trusted_store_issue_verify_remove() {
        let temp_path = std::env::temp_dir().join("crossdesk_test_trusted_clients.json");
        let _ = fs::remove_file(&temp_path);

        let store = TrustedStore::load(temp_path.clone());
        let token = store.issue_or_update("111-222-333", "My Windows PC");
        assert!(store.verify("111-222-333", &token));
        assert!(!store.verify("111-222-333", "wrong-token"));

        let reloaded = TrustedStore::load(temp_path.clone());
        assert!(reloaded.verify("111-222-333", &token));
        assert_eq!(reloaded.list_views().len(), 1);

        reloaded.remove("111-222-333");
        assert!(!reloaded.verify("111-222-333", &token));
        let _ = fs::remove_file(&temp_path);
    }
}
