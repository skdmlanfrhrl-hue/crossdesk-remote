mod host_server;
mod lan_discovery;
mod os_bridge;
mod protocol;
mod saved_pcs_store;
mod trusted_store;
mod video_encoder;
mod signaling;
mod wol;

use std::fs;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use rand::RngExt;
use tauri::{
    menu::{Menu, MenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    Manager, State, WindowEvent,
};

use crate::host_server::{start_host_server, HostControl};
use crate::lan_discovery::LanDiscovery;
use crate::os_bridge::{
    check_permissions as os_check_permissions, current_os_name, get_clipboard_text,
    set_clipboard_text,
};
use crate::protocol::{DeviceInfo, PeerInfo, PermissionStatus, SavedPcRecord};
use crate::saved_pcs_store::SavedPcsStore;
use crate::trusted_store::{TrustedClientView, TrustedStore};
use crate::wol::{get_primary_mac_address, send_wol_packet};

const DEFAULT_HOST_PORT: u16 = 47832;

struct AppState {
    device_id: String,
    device_name: String,
    lan_ip: String,
    mac_address: Option<String>,
    download_dir: PathBuf,
    pin: Arc<Mutex<String>>,
    host_port: Arc<Mutex<u16>>,
    host_control: Arc<Mutex<Option<Arc<HostControl>>>>,
    lan_discovery: Arc<LanDiscovery>,
    trusted_store: Arc<TrustedStore>,
    saved_pcs_store: Arc<SavedPcsStore>,
}

fn generate_pin() -> String {
    let mut rng = rand::rng();
    format!("{:06}", rng.random_range(100000..=999999))
}

fn load_or_create_device_id(app_dir: &PathBuf) -> String {
    let id_path = app_dir.join("device_id.txt");
    if let Ok(existing) = fs::read_to_string(&id_path) {
        let trimmed = existing.trim();
        if !trimmed.is_empty() {
            return trimmed.to_string();
        }
    }
    let mut rng = rand::rng();
    let new_id = format!(
        "{:03}-{:03}-{:03}",
        rng.random_range(100..=999),
        rng.random_range(100..=999),
        rng.random_range(100..=999)
    );
    let _ = fs::create_dir_all(app_dir);
    let _ = fs::write(&id_path, &new_id);
    new_id
}

fn detect_device_name() -> String {
    std::env::var("COMPUTERNAME")
        .or_else(|_| std::env::var("HOSTNAME"))
        .unwrap_or_else(|_| format!("CrossDesk-{}", current_os_name()))
}

fn is_tailscale_ipv4(ip: std::net::Ipv4Addr) -> bool {
    let octets = ip.octets();
    octets[0] == 100 && (64..=127).contains(&octets[1])
}

fn detect_tailscale_ip() -> Option<String> {
    let interfaces = local_ip_address::list_afinet_netifas().ok()?;
    for (_, ip) in interfaces {
        if let std::net::IpAddr::V4(v4) = ip {
            if is_tailscale_ipv4(v4) {
                return Some(v4.to_string());
            }
        }
    }
    None
}

fn detect_lan_ip() -> String {
    if let Ok(std::net::IpAddr::V4(v4)) = local_ip_address::local_ip() {
        if !is_tailscale_ipv4(v4) {
            return v4.to_string();
        }
    }
    if let Ok(interfaces) = local_ip_address::list_afinet_netifas() {
        for (_, ip) in interfaces {
            if let std::net::IpAddr::V4(v4) = ip {
                if v4.is_private() && !is_tailscale_ipv4(v4) {
                    return v4.to_string();
                }
            }
        }
    }
    local_ip_address::local_ip()
        .map(|ip| ip.to_string())
        .unwrap_or_else(|_| "127.0.0.1".to_string())
}

#[tauri::command]
fn get_device_info(state: State<'_, AppState>) -> DeviceInfo {
    let pin = state.pin.lock().map(|g| g.clone()).unwrap_or_default();
    let host_port = state.host_port.lock().map(|g| *g).unwrap_or(DEFAULT_HOST_PORT);
    let host_running = state
        .host_control
        .lock()
        .ok()
        .and_then(|g| g.as_ref().map(|c| c.is_running()))
        .unwrap_or(false);

    DeviceInfo {
        device_id: state.device_id.clone(),
        device_name: state.device_name.clone(),
        os: current_os_name().to_string(),
        lan_ip: state.lan_ip.clone(),
        tailscale_ip: detect_tailscale_ip(),
        mac_address: state.mac_address.clone(),
        host_port,
        pin,
        host_running,
    }
}

#[tauri::command]
fn regenerate_pin(state: State<'_, AppState>) -> String {
    let new_pin = generate_pin();
    if let Ok(mut guard) = state.pin.lock() {
        *guard = new_pin.clone();
    }
    new_pin
}

#[tauri::command]
fn check_permissions() -> PermissionStatus {
    os_check_permissions()
}

#[tauri::command]
async fn start_host(state: State<'_, AppState>) -> Result<DeviceInfo, String> {
    let already_running = {
        let guard = state.host_control.lock().map_err(|_| "Lock error".to_string())?;
        guard.as_ref().map(|c| c.is_running()).unwrap_or(false)
    };
    if already_running {
        return Ok(get_device_info(state));
    }

    let (bound_port, control) = start_host_server(
        DEFAULT_HOST_PORT,
        state.device_id.clone(),
        state.device_name.clone(),
        Arc::clone(&state.pin),
        Arc::clone(&state.trusted_store),
        state.download_dir.clone(),
    )
    .await?;

    if let Ok(mut port_guard) = state.host_port.lock() {
        *port_guard = bound_port;
    }
    if let Ok(mut ctrl_guard) = state.host_control.lock() {
        *ctrl_guard = Some(control);
    }

    let _ = state.lan_discovery.advertise(
        &state.device_name,
        current_os_name(),
        &state.lan_ip,
        bound_port,
    );

    Ok(get_device_info(state))
}

#[tauri::command]
fn stop_host(state: State<'_, AppState>) -> DeviceInfo {
    if let Ok(mut guard) = state.host_control.lock() {
        if let Some(ctrl) = guard.take() {
            ctrl.stop();
        }
    }
    state.lan_discovery.unadvertise();
    get_device_info(state)
}

#[tauri::command]
fn get_lan_peers(state: State<'_, AppState>) -> Vec<PeerInfo> {
    state.lan_discovery.list_peers()
}

#[tauri::command]
fn list_trusted_clients(state: State<'_, AppState>) -> Vec<TrustedClientView> {
    state.trusted_store.list_views()
}

#[tauri::command]
fn remove_trusted_client(state: State<'_, AppState>, device_id: String) -> Vec<TrustedClientView> {
    state.trusted_store.remove(&device_id);
    state.trusted_store.list_views()
}

#[tauri::command]
fn verify_trusted_client(
    state: State<'_, AppState>,
    device_id: String,
    trust_token: String,
) -> bool {
    state.trusted_store.verify(&device_id, &trust_token)
}

#[tauri::command]
fn get_clipboard() -> Result<String, String> {
    get_clipboard_text()
}

#[tauri::command]
fn set_clipboard(text: String) -> Result<(), String> {
    set_clipboard_text(&text)
}

#[tauri::command]
fn send_wol(mac_address: String) -> Result<(), String> {
    send_wol_packet(&mac_address)
}

#[tauri::command]
fn list_saved_pcs(state: State<'_, AppState>) -> Vec<SavedPcRecord> {
    state.saved_pcs_store.list()
}

#[tauri::command]
fn upsert_saved_pc(state: State<'_, AppState>, record: SavedPcRecord) -> Vec<SavedPcRecord> {
    state.saved_pcs_store.upsert(record)
}

#[tauri::command]
fn set_saved_pc_nickname(
    state: State<'_, AppState>,
    device_id: String,
    nickname: Option<String>,
) -> Vec<SavedPcRecord> {
    state.saved_pcs_store.set_nickname(&device_id, nickname)
}

#[tauri::command]
fn remove_saved_pc(state: State<'_, AppState>, device_id: String) -> Vec<SavedPcRecord> {
    state.saved_pcs_store.remove(&device_id)
}

#[tauri::command]
fn migrate_saved_pcs(state: State<'_, AppState>, items: Vec<SavedPcRecord>) -> Vec<SavedPcRecord> {
    state.saved_pcs_store.merge_if_empty(items)
}

#[tauri::command]
fn save_download_chunk(
    state: State<'_, AppState>,
    name: String,
    data_base64: String,
    append: bool,
) -> Result<String, String> {
    use std::io::Write;
    let safe_name = std::path::Path::new(&name)
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("crossdesk_download")
        .to_string();
    let _ = fs::create_dir_all(&state.download_dir);
    let dest = state.download_dir.join(&safe_name);
    let bytes = crate::protocol::decode_base64(&data_base64)?;
    let mut file = if append {
        fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(&dest)
    } else {
        fs::File::create(&dest)
    }
    .map_err(|e| format!("파일 쓰기 실패: {e}"))?;
    file.write_all(&bytes)
        .map_err(|e| format!("파일 저장 실패: {e}"))?;
    Ok(dest.to_string_lossy().to_string())
}

fn show_main_window(app: &tauri::AppHandle) {
    #[cfg(target_os = "macos")]
    let _ = app.show();

    if let Some(win) = app.get_webview_window("main") {
        let _ = win.unminimize();
        let _ = win.show();
        let _ = win.set_focus();
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(move |app, argv, _cwd| {
            if !argv.iter().any(|a| a == "--minimized") {
                show_main_window(app);
            }
        }))
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_autostart::init(
            tauri_plugin_autostart::MacosLauncher::LaunchAgent,
            Some(vec!["--minimized"]),
        ))
        .on_window_event(|window, event| {
            if window.label() == "main" {
                if let WindowEvent::CloseRequested { api, .. } = event {
                    api.prevent_close();
                    let _ = window.hide();
                }
            }
        })
        .setup(|app| {
            let app_dir = app
                .path()
                .app_data_dir()
                .unwrap_or_else(|_| std::env::temp_dir().join("crossdesk"));
            let download_dir = app
                .path()
                .download_dir()
                .unwrap_or_else(|_| app_dir.join("downloads"));
            let device_id = load_or_create_device_id(&app_dir);
            let device_name = detect_device_name();
            let lan_ip = detect_lan_ip();
            let mac_address = get_primary_mac_address();
            let lan_discovery = Arc::new(
                LanDiscovery::new(device_id.clone())
                    .expect("Failed to initialize LAN mDNS discovery"),
            );
            let trusted_store = Arc::new(TrustedStore::load(app_dir.join("trusted_clients.json")));
            let saved_pcs_store = Arc::new(SavedPcsStore::load(app_dir.join("saved_pcs.json")));

            app.manage(AppState {
                device_id,
                device_name,
                lan_ip,
                mac_address,
                download_dir,
                pin: Arc::new(Mutex::new(generate_pin())),
                host_port: Arc::new(Mutex::new(DEFAULT_HOST_PORT)),
                host_control: Arc::new(Mutex::new(None)),
                lan_discovery,
                trusted_store,
                saved_pcs_store,
            });

            // Build system tray icon & menu
            let open_item = MenuItem::with_id(app, "open", "CrossDesk 열기", true, None::<&str>)?;
            let quit_item = MenuItem::with_id(app, "quit", "완전 종료", true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&open_item, &quit_item])?;

            let mut tray_builder = TrayIconBuilder::new()
                .menu(&menu)
                .show_menu_on_left_click(false)
                .tooltip("CrossDesk")
                .on_menu_event(|app, event| match event.id.as_ref() {
                    "open" => show_main_window(app),
                    "quit" => {
                        app.exit(0);
                    }
                    _ => {}
                })
                .on_tray_icon_event(|tray, event| {
                    if let TrayIconEvent::Click {
                        button: MouseButton::Left,
                        button_state: MouseButtonState::Up,
                        ..
                    } = event
                    {
                        show_main_window(tray.app_handle());
                    }
                });

            if let Some(icon) = app.default_window_icon() {
                tray_builder = tray_builder.icon(icon.clone());
            }
            tray_builder.build(app)?;

            // Start hidden in tray when launched by OS startup (--minimized)
            if std::env::args().any(|a| a == "--minimized") {
                if let Some(win) = app.get_webview_window("main") {
                    let _ = win.hide();
                }
            }

            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            signaling::signaling_proof,
            signaling::save_signaling_token,
            signaling::has_signaling_token,
            get_device_info,
            regenerate_pin,
            check_permissions,
            start_host,
            stop_host,
            get_lan_peers,
            list_trusted_clients,
            remove_trusted_client,
            verify_trusted_client,
            get_clipboard,
            set_clipboard,
            send_wol,
            list_saved_pcs,
            upsert_saved_pc,
            set_saved_pc_nickname,
            remove_saved_pc,
            migrate_saved_pcs,
            save_download_chunk,
        ])
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|app, event| {
            #[cfg(target_os = "macos")]
            if let tauri::RunEvent::Reopen {
                has_visible_windows: false,
                ..
            } = event
            {
                show_main_window(app);
            }
            #[cfg(not(target_os = "macos"))]
            let _ = (app, event);
        });
}
