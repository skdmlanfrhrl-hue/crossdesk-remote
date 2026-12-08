use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use mdns_sd::{ServiceDaemon, ServiceEvent, ServiceInfo};

use crate::protocol::PeerInfo;

const SERVICE_TYPE: &str = "_crossdesk._tcp.local.";

pub struct LanDiscovery {
    daemon: ServiceDaemon,
    peers: Arc<Mutex<HashMap<String, PeerInfo>>>,
    own_device_id: String,
    service_fullname: Mutex<Option<String>>,
}

impl LanDiscovery {
    pub fn new(own_device_id: String) -> Result<Self, String> {
        let daemon = ServiceDaemon::new().map_err(|e| format!("mDNS daemon init failed: {e}"))?;
        let peers = Arc::new(Mutex::new(HashMap::new()));

        let receiver = daemon
            .browse(SERVICE_TYPE)
            .map_err(|e| format!("mDNS browse failed: {e}"))?;

        let peers_clone = Arc::clone(&peers);
        let self_id = own_device_id.clone();

        std::thread::spawn(move || {
            while let Ok(event) = receiver.recv() {
                match event {
                    ServiceEvent::ServiceResolved(info) => {
                        let props = info.get_properties();
                        let device_id = props
                            .get_property_val_str("device_id")
                            .unwrap_or_default()
                            .to_string();

                        if device_id.is_empty() || device_id == self_id {
                            continue;
                        }

                        let device_name = props
                            .get_property_val_str("device_name")
                            .unwrap_or("Remote Device")
                            .to_string();
                        let os = props
                            .get_property_val_str("os")
                            .unwrap_or("unknown")
                            .to_string();

                        let ip = info
                            .get_addresses_v4()
                            .into_iter()
                            .next()
                            .map(|ip| ip.to_string())
                            .or_else(|| {
                                info.get_addresses()
                                    .into_iter()
                                    .next()
                                    .map(|ip| ip.to_string())
                            });

                        if let Some(ip) = ip {
                            let peer = PeerInfo {
                                device_id: device_id.clone(),
                                device_name,
                                os,
                                ip,
                                port: info.get_port(),
                            };
                            if let Ok(mut guard) = peers_clone.lock() {
                                guard.insert(info.get_fullname().to_string(), peer);
                            }
                        }
                    }
                    ServiceEvent::ServiceRemoved(_, fullname) => {
                        if let Ok(mut guard) = peers_clone.lock() {
                            guard.remove(&fullname);
                        }
                    }
                    _ => {}
                }
            }
        });

        Ok(Self {
            daemon,
            peers,
            own_device_id,
            service_fullname: Mutex::new(None),
        })
    }

    pub fn advertise(&self, device_name: &str, os: &str, lan_ip: &str, port: u16) -> Result<(), String> {
        let host_label = format!("{}.local.", self.own_device_id);
        let instance_name = format!("CrossDesk-{}", self.own_device_id);
        let properties = [
            ("device_id", self.own_device_id.as_str()),
            ("device_name", device_name),
            ("os", os),
        ];

        let info = ServiceInfo::new(
            SERVICE_TYPE,
            &instance_name,
            &host_label,
            lan_ip,
            port,
            &properties[..],
        )
        .map_err(|e| format!("ServiceInfo error: {e}"))?;

        let fullname = info.get_fullname().to_string();
        self.daemon
            .register(info)
            .map_err(|e| format!("mDNS register failed: {e}"))?;

        if let Ok(mut guard) = self.service_fullname.lock() {
            *guard = Some(fullname);
        }
        Ok(())
    }

    pub fn unadvertise(&self) {
        if let Ok(mut guard) = self.service_fullname.lock() {
            if let Some(fullname) = guard.take() {
                let _ = self.daemon.unregister(&fullname);
            }
        }
    }

    pub fn list_peers(&self) -> Vec<PeerInfo> {
        self.peers
            .lock()
            .map(|guard| guard.values().cloned().collect())
            .unwrap_or_default()
    }
}
