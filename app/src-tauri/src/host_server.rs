use std::collections::hash_map::DefaultHasher;
use std::collections::HashMap;
use std::fs;
use std::hash::{Hash, Hasher};
use std::io::{Read, Write};
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicI32, AtomicU32, AtomicU8, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use futures_util::{SinkExt, StreamExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{mpsc, watch, Notify};
use tokio_tungstenite::{accept_async, tungstenite::Message};

use crate::os_bridge::{
    capture_from_monitor, current_os_name, encode_rgba_frame_to_jpeg, get_clipboard_text,
    get_monitor_handle, list_monitors, monitor_bounds, InputInjector,
};
use crate::protocol::{decode_base64, encode_base64, ClientMessage, HostMessage, RemoteFileEntry};
use crate::trusted_store::TrustedStore;
use crate::video_encoder::{compute_even_target_size, H264ScreenEncoder};
use crate::wol::get_primary_mac_address;

pub struct HostControl {
    running: Arc<AtomicBool>,
    shutdown: Arc<Notify>,
}

impl HostControl {
    pub fn stop(&self) {
        self.running.store(false, Ordering::SeqCst);
        self.shutdown.notify_waiters();
    }

    pub fn is_running(&self) -> bool {
        self.running.load(Ordering::SeqCst)
    }
}

pub async fn start_host_server(
    preferred_port: u16,
    device_id: String,
    device_name: String,
    pin_state: Arc<Mutex<String>>,
    trusted_store: Arc<TrustedStore>,
    download_dir: PathBuf,
) -> Result<(u16, Arc<HostControl>), String> {
    let listener = match TcpListener::bind(("0.0.0.0", preferred_port)).await {
        Ok(l) => l,
        Err(_) => TcpListener::bind(("0.0.0.0", 0))
            .await
            .map_err(|e| format!("Failed to bind host server: {e}"))?,
    };

    let bound_port = listener
        .local_addr()
        .map_err(|e| format!("Failed to read bound port: {e}"))?
        .port();

    let running = Arc::new(AtomicBool::new(true));
    let shutdown = Arc::new(Notify::new());
    let control = Arc::new(HostControl {
        running: Arc::clone(&running),
        shutdown: Arc::clone(&shutdown),
    });

    tokio::spawn(async move {
        loop {
            if !running.load(Ordering::SeqCst) {
                break;
            }
            tokio::select! {
                _ = shutdown.notified() => break,
                accept_res = listener.accept() => {
                    match accept_res {
                        Ok((stream, addr)) => {
                            let id = device_id.clone();
                            let name = device_name.clone();
                            let pin_ref = Arc::clone(&pin_state);
                            let trust_ref = Arc::clone(&trusted_store);
                            let run_ref = Arc::clone(&running);
                            let dl_dir = download_dir.clone();
                            tokio::spawn(async move {
                                let _ = handle_client(stream, addr, id, name, pin_ref, trust_ref, run_ref, dl_dir).await;
                            });
                        }
                        Err(_) => break,
                    }
                }
            }
        }
    });

    Ok((bound_port, control))
}

async fn handle_client(
    stream: TcpStream,
    addr: SocketAddr,
    host_device_id: String,
    device_name: String,
    pin_state: Arc<Mutex<String>>,
    trusted_store: Arc<TrustedStore>,
    host_running: Arc<AtomicBool>,
    download_dir: PathBuf,
) -> Result<(), String> {
    let ws_stream = accept_async(stream)
        .await
        .map_err(|e| format!("WebSocket handshake failed: {e}"))?;

    let (mut ws_tx, mut ws_rx) = ws_stream.split();

    let first_msg = ws_rx
        .next()
        .await
        .ok_or_else(|| "Client disconnected before auth".to_string())?
        .map_err(|e| format!("WebSocket read error: {e}"))?;

    let (auth_ok, issued_trust_token, client_supports_h264) = match first_msg {
        Message::Text(text) => match serde_json::from_str::<ClientMessage>(&text) {
            Ok(ClientMessage::Auth {
                pin,
                client_name,
                client_device_id,
                trust_token,
                remember_device,
                is_local_bridge,
                supports_h264,
            }) => {
                let is_bridge_ok = is_local_bridge && addr.ip().is_loopback();
                let is_token_ok = trust_token
                    .as_deref()
                    .map(|t| trusted_store.verify(&client_device_id, t))
                    .unwrap_or(false);
                let current_pin = pin_state.lock().map(|g| g.clone()).unwrap_or_default();
                let is_pin_ok = !current_pin.is_empty() && pin == current_pin;

                if is_bridge_ok || is_token_ok || is_pin_ok {
                    let issued =
                        if (is_pin_ok || is_bridge_ok) && remember_device && !client_device_id.is_empty() {
                            Some(trusted_store.issue_or_update(&client_device_id, &client_name))
                        } else {
                            None
                        };
                    (true, issued, supports_h264)
                } else {
                    (false, None, false)
                }
            }
            _ => (false, None, false),
        },
        _ => (false, None, false),
    };

    if !auth_ok {
        let err = serde_json::to_string(&HostMessage::AuthErr {
            reason: "PIN 또는 신뢰 토큰 인증에 실패했습니다.".to_string(),
        })
        .unwrap_or_default();
        let _ = ws_tx.send(Message::Text(err.into())).await;
        return Err("Authentication failed".to_string());
    }

    // Prevent host PC from sleeping while remote session is active
    let _awake_guard = keepawake::Builder::default()
        .display(true)
        .idle(true)
        .reason("CrossDesk remote session active")
        .create()
        .ok();

    let monitors = list_monitors();
    let initial_idx = monitors
        .iter()
        .find(|m| m.is_primary)
        .map(|m| m.index)
        .unwrap_or(0);
    let (init_ox, init_oy, screen_w, screen_h) =
        monitor_bounds(initial_idx).unwrap_or((0, 0, 1920, 1080));

    let ok_payload = serde_json::to_string(&HostMessage::AuthOk {
        device_id: host_device_id,
        device_name,
        os: current_os_name().to_string(),
        width: screen_w,
        height: screen_h,
        monitors,
        mac_address: get_primary_mac_address(),
        issued_trust_token,
    })
    .unwrap_or_default();
    ws_tx
        .send(Message::Text(ok_payload.into()))
        .await
        .map_err(|e| format!("Send AuthOk failed: {e}"))?;

    let origin_x = Arc::new(AtomicI32::new(init_ox));
    let origin_y = Arc::new(AtomicI32::new(init_oy));
    let target_w = Arc::new(AtomicI32::new(screen_w as i32));
    let target_h = Arc::new(AtomicI32::new(screen_h as i32));
    let selected_monitor = Arc::new(AtomicUsize::new(initial_idx));

    // Dedicated thread for OS input injection
    let (input_tx, input_rx) = std::sync::mpsc::channel::<ClientMessage>();
    let in_ox = Arc::clone(&origin_x);
    let in_oy = Arc::clone(&origin_y);
    let in_w = Arc::clone(&target_w);
    let in_h = Arc::clone(&target_h);
    std::thread::spawn(move || {
        if let Ok(mut injector) = InputInjector::new() {
            while let Ok(msg) = input_rx.recv() {
                injector.handle_message(
                    &msg,
                    in_ox.load(Ordering::Relaxed),
                    in_oy.load(Ordering::Relaxed),
                    in_w.load(Ordering::Relaxed),
                    in_h.load(Ordering::Relaxed),
                );
            }
        }
    });

    let (out_tx, mut out_rx) = mpsc::channel::<Message>(64);
    let (frame_tx, mut frame_rx) = watch::channel::<Option<Vec<u8>>>(None);
    let session_active = Arc::new(AtomicBool::new(true));
    let stream_max_width = Arc::new(AtomicU32::new(1920));
    let stream_quality = Arc::new(AtomicU8::new(85));
    let stream_fps = Arc::new(AtomicU8::new(30));
    let use_h264 = Arc::new(AtomicBool::new(client_supports_h264));
    let force_idr = Arc::new(AtomicBool::new(true));
    let last_clipboard = Arc::new(Mutex::new(get_clipboard_text().unwrap_or_default()));
    let mut pending_uploads: HashMap<String, (String, PathBuf, fs::File)> = HashMap::new();

    // Dedicated capture thread using continuous DXGI / ScreenCaptureKit + OpenH264 (or JPEG fallback)
    let capture_active = Arc::clone(&session_active);
    let capture_host_running = Arc::clone(&host_running);
    let capture_max_w = Arc::clone(&stream_max_width);
    let capture_quality = Arc::clone(&stream_quality);
    let capture_fps = Arc::clone(&stream_fps);
    let capture_h264 = Arc::clone(&use_h264);
    let capture_force_idr = Arc::clone(&force_idr);
    let capture_monitor = Arc::clone(&selected_monitor);
    std::thread::spawn(move || {
        let mut last_hash: u64 = 0;
        let mut skipped_count: u8 = 0;
        let mut active_mon_idx: Option<usize> = None;
        let mut recorder_pair: Option<(
            xcap::VideoRecorder,
            std::sync::mpsc::Receiver<xcap::Frame>,
        )> = None;
        let mut fallback_mon: Option<xcap::Monitor> = None;
        let mut h264_enc: Option<H264ScreenEncoder> = None;
        let mut encoder_settings = None;

        while capture_active.load(Ordering::SeqCst) && capture_host_running.load(Ordering::SeqCst) {
            let start = std::time::Instant::now();
            let desired_fps = capture_fps.load(Ordering::Relaxed).clamp(4, 60);
            let mon_idx = capture_monitor.load(Ordering::Relaxed);

            if active_mon_idx != Some(mon_idx) {
                if let Some((rec, _)) = recorder_pair.take() {
                    let _ = rec.stop();
                }
                fallback_mon = get_monitor_handle(mon_idx).ok();
                if let Some(ref mon) = fallback_mon {
                    let opts = xcap::VideoRecorderOptions::default()
                        .fps(60)
                        .output_size(xcap::OutputSize::Logical);
                    if let Ok((rec, rx)) = mon.video_recorder_with_options(opts) {
                        if rec.start().is_ok() {
                            recorder_pair = Some((rec, rx));
                        }
                    }
                }
                h264_enc = None;
                encoder_settings = None;
                capture_force_idr.store(true, Ordering::Relaxed);
                active_mon_idx = Some(mon_idx);
            }

            let mw = capture_max_w.load(Ordering::Relaxed);
            let q = capture_quality.load(Ordering::Relaxed);
            let fast_resize = mw < 3000;
            let h264_enabled = capture_h264.load(Ordering::Relaxed);

            if let Some((_, ref rx)) = recorder_pair {
                if let Ok(first) = rx.recv_timeout(Duration::from_millis(80)) {
                    let latest = rx.try_iter().last().unwrap_or(first);
                    let mut hasher = DefaultHasher::new();
                    latest.raw.hash(&mut hasher);
                    let h = hasher.finish();
                    let force_key = capture_force_idr.swap(false, Ordering::Relaxed);

                    if h != last_hash || skipped_count >= desired_fps || force_key {
                        last_hash = h;
                        skipped_count = 0;

                        let mut send_jpeg = !h264_enabled;
                        if h264_enabled {
                            let (tw, th) = compute_even_target_size(latest.width, latest.height, mw);
                            let bps = if q >= 85 {
                                5_000_000
                            } else if q >= 70 {
                                3_000_000
                            } else {
                                1_500_000
                            };
                            let settings = (tw, th, bps, desired_fps);
                            if encoder_settings != Some(settings) {
                                h264_enc = match H264ScreenEncoder::new(tw, th, bps, desired_fps) {
                                    Ok(encoder) => Some(encoder),
                                    Err(error) => {
                                        eprintln!("Falling back to JPEG: {error}");
                                        None
                                    }
                                };
                                encoder_settings = Some(settings);
                            }
                            if let Some(encoder) = &mut h264_enc {
                                if force_key {
                                    encoder.force_keyframe();
                                }
                                match encoder.encode_rgba(&latest.raw, latest.width, latest.height) {
                                    Ok(Some(packet)) => {
                                        let _ = frame_tx.send(Some(packet));
                                    }
                                    Ok(None) => {}
                                    Err(error) => {
                                        eprintln!("Falling back to JPEG: {error}");
                                        h264_enc = None;
                                    }
                                }
                            }
                            send_jpeg = h264_enc.is_none();
                        } else {
                            h264_enc = None;
                            encoder_settings = None;
                        }
                        if send_jpeg && let Ok(jpeg) = encode_rgba_frame_to_jpeg(
                            &latest.raw,
                            latest.width,
                            latest.height,
                            mw,
                            q,
                            fast_resize,
                        ) {
                            let _ = frame_tx.send(Some(jpeg));
                        }
                    } else {
                        skipped_count += 1;
                    }
                }
            } else if let Some(ref mon) = fallback_mon {
                if let Ok((jpeg, _, _)) = capture_from_monitor(mon, mw, q, fast_resize) {
                    let mut hasher = DefaultHasher::new();
                    jpeg.hash(&mut hasher);
                    let h = hasher.finish();
                    if h != last_hash || skipped_count >= desired_fps {
                        last_hash = h;
                        skipped_count = 0;
                        let _ = frame_tx.send(Some(jpeg));
                    } else {
                        skipped_count += 1;
                    }
                }
            }

            let target_frame_time = Duration::from_millis((1000 / desired_fps as u64).max(16));
            let elapsed = start.elapsed();
            if elapsed < target_frame_time {
                std::thread::sleep(target_frame_time - elapsed);
            }
        }

        if let Some((rec, _)) = recorder_pair.take() {
            let _ = rec.stop();
        }
    });

    // Auto clipboard sync (Host -> Client)
    let clip_active = Arc::clone(&session_active);
    let clip_host_running = Arc::clone(&host_running);
    let clip_state = Arc::clone(&last_clipboard);
    let clip_tx = out_tx.clone();
    tokio::spawn(async move {
        let mut interval = tokio::time::interval(Duration::from_millis(1200));
        while clip_active.load(Ordering::SeqCst) && clip_host_running.load(Ordering::SeqCst) {
            interval.tick().await;
            if let Ok(Ok(current)) = tokio::task::spawn_blocking(get_clipboard_text).await {
                if !current.is_empty() {
                    let changed = {
                        if let Ok(mut guard) = clip_state.lock() {
                            if *guard != current {
                                *guard = current.clone();
                                true
                            } else {
                                false
                            }
                        } else {
                            false
                        }
                    };
                    if changed {
                        let msg = serde_json::to_string(&HostMessage::ClipboardSync {
                            text: current,
                        })
                        .unwrap_or_default();
                        let _ = clip_tx.try_send(Message::Text(msg.into()));
                    }
                }
            }
        }
    });

    // Forward outbound messages to WebSocket (prioritize control/ping over video frames)
    let writer_active = Arc::clone(&session_active);
    let writer_task = tokio::spawn(async move {
        while writer_active.load(Ordering::SeqCst) {
            tokio::select! {
                biased;
                msg = out_rx.recv() => {
                    match msg {
                        Some(m) => {
                            if ws_tx.send(m).await.is_err() {
                                break;
                            }
                        }
                        None => break,
                    }
                }
                changed = frame_rx.changed() => {
                    if changed.is_err() {
                        break;
                    }
                    let latest = frame_rx.borrow_and_update().clone();
                    if let Some(jpeg) = latest {
                        if ws_tx.send(Message::Binary(jpeg.into())).await.is_err() {
                            break;
                        }
                    }
                }
            }
        }
    });

    // Read inbound control messages
    while let Some(Ok(msg)) = ws_rx.next().await {
        if !host_running.load(Ordering::SeqCst) {
            break;
        }
        if let Message::Text(text) = msg {
            if let Ok(client_msg) = serde_json::from_str::<ClientMessage>(&text) {
                match client_msg {
                    ClientMessage::Ping { ts } => {
                        let pong = serde_json::to_string(&HostMessage::Pong { ts }).unwrap_or_default();
                        let _ = out_tx.try_send(Message::Text(pong.into()));
                    }
                    ClientMessage::SetQuality {
                        max_width,
                        quality,
                        fps,
                    } => {
                        stream_max_width.store(max_width.clamp(800, 3840), Ordering::Relaxed);
                        stream_quality.store(quality.clamp(40, 95), Ordering::Relaxed);
                        if let Some(f) = fps {
                            stream_fps.store(f.clamp(4, 60), Ordering::Relaxed);
                        }
                        force_idr.store(true, Ordering::Relaxed);
                    }
                    ClientMessage::SetCodec { codec } => {
                        let want_h264 = codec == "h264";
                        use_h264.store(want_h264, Ordering::Relaxed);
                        force_idr.store(true, Ordering::Relaxed);
                    }
                    ClientMessage::SelectMonitor { index } => {
                        if let Ok((ox, oy, w, h)) = monitor_bounds(index) {
                            selected_monitor.store(index, Ordering::Relaxed);
                            origin_x.store(ox, Ordering::Relaxed);
                            origin_y.store(oy, Ordering::Relaxed);
                            target_w.store(w as i32, Ordering::Relaxed);
                            target_h.store(h as i32, Ordering::Relaxed);
                            let changed = serde_json::to_string(&HostMessage::MonitorChanged {
                                index,
                                width: w,
                                height: h,
                            })
                            .unwrap_or_default();
                            let _ = out_tx.try_send(Message::Text(changed.into()));
                        }
                    }
                    ClientMessage::FileUpload { name, data_base64 } => {
                        let safe_name = Path::new(&name)
                            .file_name()
                            .and_then(|s| s.to_str())
                            .unwrap_or("crossdesk_file")
                            .to_string();
                        if let Ok(bytes) = decode_base64(&data_base64) {
                            let _ = fs::create_dir_all(&download_dir);
                            let dest = download_dir.join(&safe_name);
                            if fs::write(&dest, bytes).is_ok() {
                                let saved = serde_json::to_string(&HostMessage::FileSaved {
                                    name: safe_name,
                                    path: dest.to_string_lossy().to_string(),
                                })
                                .unwrap_or_default();
                                let _ = out_tx.send(Message::Text(saved.into())).await;
                            }
                        }
                    }
                    ClientMessage::FileChunkStart {
                        transfer_id,
                        name,
                        ..
                    } => {
                        let safe_name = Path::new(&name)
                            .file_name()
                            .and_then(|s| s.to_str())
                            .unwrap_or("crossdesk_file")
                            .to_string();
                        let _ = fs::create_dir_all(&download_dir);
                        let dest = download_dir.join(&safe_name);
                        if let Ok(file) = fs::File::create(&dest) {
                            pending_uploads.insert(transfer_id, (safe_name, dest, file));
                        }
                    }
                    ClientMessage::FileChunkData {
                        transfer_id,
                        data_base64,
                    } => {
                        if let Some((_, _, file)) = pending_uploads.get_mut(&transfer_id) {
                            if let Ok(bytes) = decode_base64(&data_base64) {
                                let _ = file.write_all(&bytes);
                            }
                        }
                    }
                    ClientMessage::FileChunkEnd { transfer_id } => {
                        if let Some((safe_name, dest, mut file)) = pending_uploads.remove(&transfer_id) {
                            let _ = file.flush();
                            let saved = serde_json::to_string(&HostMessage::FileSaved {
                                name: safe_name,
                                path: dest.to_string_lossy().to_string(),
                            })
                            .unwrap_or_default();
                            let _ = out_tx.send(Message::Text(saved.into())).await;
                        }
                    }
                    ClientMessage::ListDir { path } => {
                        let target_path = path
                            .map(PathBuf::from)
                            .filter(|p| p.exists())
                            .unwrap_or_else(|| {
                                download_dir
                                    .parent()
                                    .map(|p| p.to_path_buf())
                                    .unwrap_or_else(|| download_dir.clone())
                            });
                        let parent = target_path.parent().map(|p| p.to_string_lossy().to_string());
                        let mut entries = Vec::new();
                        if let Ok(read_dir) = fs::read_dir(&target_path) {
                            for entry in read_dir.flatten() {
                                let name = entry.file_name().to_string_lossy().to_string();
                                if name.starts_with('.') {
                                    continue;
                                }
                                let meta = entry.metadata().ok();
                                let is_dir = meta.as_ref().map(|m| m.is_dir()).unwrap_or(false);
                                let size = meta.as_ref().map(|m| m.len()).unwrap_or(0);
                                entries.push(RemoteFileEntry { name, is_dir, size });
                            }
                        }
                        entries.sort_by(|a, b| {
                            b.is_dir
                                .cmp(&a.is_dir)
                                .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
                        });
                        let reply = serde_json::to_string(&HostMessage::DirList {
                            path: target_path.to_string_lossy().to_string(),
                            parent,
                            entries,
                        })
                        .unwrap_or_default();
                        let _ = out_tx.send(Message::Text(reply.into())).await;
                    }
                    ClientMessage::DownloadFile { path } => {
                        let file_path = PathBuf::from(&path);
                        let dl_tx = out_tx.clone();
                        tokio::spawn(async move {
                            let Ok(mut file) = fs::File::open(&file_path) else {
                                let err = serde_json::to_string(&HostMessage::DownloadErr {
                                    message: "파일을 열 수 없습니다.".to_string(),
                                })
                                .unwrap_or_default();
                                let _ = dl_tx.send(Message::Text(err.into())).await;
                                return;
                            };
                            let total_size = file.metadata().map(|m| m.len()).unwrap_or(0);
                            let name = file_path
                                .file_name()
                                .and_then(|s| s.to_str())
                                .unwrap_or("download")
                                .to_string();
                            let transfer_id = format!(
                                "dl-{}",
                                std::time::SystemTime::now()
                                    .duration_since(std::time::UNIX_EPOCH)
                                    .map(|d| d.as_millis())
                                    .unwrap_or(0)
                            );
                            let start_msg = serde_json::to_string(&HostMessage::DownloadChunkStart {
                                transfer_id: transfer_id.clone(),
                                name,
                                total_size,
                            })
                            .unwrap_or_default();
                            if dl_tx.send(Message::Text(start_msg.into())).await.is_err() {
                                return;
                            }

                            let mut buf = vec![0u8; 64 * 1024];
                            loop {
                                match file.read(&mut buf) {
                                    Ok(0) => break,
                                    Ok(n) => {
                                        let chunk_msg =
                                            serde_json::to_string(&HostMessage::DownloadChunkData {
                                                transfer_id: transfer_id.clone(),
                                                data_base64: encode_base64(&buf[..n]),
                                            })
                                            .unwrap_or_default();
                                        if dl_tx.send(Message::Text(chunk_msg.into())).await.is_err()
                                        {
                                            return;
                                        }
                                    }
                                    Err(_) => break,
                                }
                            }

                            let end_msg = serde_json::to_string(&HostMessage::DownloadChunkEnd {
                                transfer_id,
                            })
                            .unwrap_or_default();
                            let _ = dl_tx.send(Message::Text(end_msg.into())).await;
                        });
                    }
                    ClientMessage::ClipboardSet { ref text } => {
                        if let Ok(mut guard) = last_clipboard.lock() {
                            *guard = text.clone();
                        }
                        let _ = input_tx.send(client_msg);
                    }
                    other => {
                        let _ = input_tx.send(other);
                    }
                }
            }
        } else if matches!(msg, Message::Close(_)) {
            break;
        }
    }

    session_active.store(false, Ordering::SeqCst);
    writer_task.abort();
    Ok(())
}
