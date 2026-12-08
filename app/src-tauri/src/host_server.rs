use std::net::SocketAddr;
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU8, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use futures_util::{SinkExt, StreamExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{mpsc, Notify};
use tokio_tungstenite::{accept_async, tungstenite::Message};

use crate::os_bridge::{
    capture_primary_screen_jpeg, current_os_name, primary_screen_size, InputInjector,
};
use crate::protocol::{ClientMessage, HostMessage};
use crate::trusted_store::TrustedStore;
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
                            tokio::spawn(async move {
                                let _ = handle_client(stream, addr, id, name, pin_ref, trust_ref, run_ref).await;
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
) -> Result<(), String> {
    let ws_stream = accept_async(stream)
        .await
        .map_err(|e| format!("WebSocket handshake failed: {e}"))?;

    let (mut ws_tx, mut ws_rx) = ws_stream.split();

    // Wait for Auth message
    let first_msg = ws_rx
        .next()
        .await
        .ok_or_else(|| "Client disconnected before auth".to_string())?
        .map_err(|e| format!("WebSocket read error: {e}"))?;

    let (auth_ok, issued_trust_token) = match first_msg {
        Message::Text(text) => match serde_json::from_str::<ClientMessage>(&text) {
            Ok(ClientMessage::Auth {
                pin,
                client_name,
                client_device_id,
                trust_token,
                remember_device,
                is_local_bridge,
            }) => {
                let is_bridge_ok = is_local_bridge && addr.ip().is_loopback();
                let is_token_ok = trust_token
                    .as_deref()
                    .map(|t| trusted_store.verify(&client_device_id, t))
                    .unwrap_or(false);
                let current_pin = pin_state.lock().map(|g| g.clone()).unwrap_or_default();
                let is_pin_ok = !current_pin.is_empty() && pin == current_pin;

                if is_bridge_ok || is_token_ok || is_pin_ok {
                    let issued = if (is_pin_ok || is_bridge_ok) && remember_device && !client_device_id.is_empty() {
                        Some(trusted_store.issue_or_update(&client_device_id, &client_name))
                    } else {
                        None
                    };
                    (true, issued)
                } else {
                    (false, None)
                }
            }
            _ => (false, None),
        },
        _ => (false, None),
    };

    if !auth_ok {
        let err = serde_json::to_string(&HostMessage::AuthErr {
            reason: "PIN 또는 신뢰 토큰 인증에 실패했습니다.".to_string(),
        })
        .unwrap_or_default();
        let _ = ws_tx.send(Message::Text(err.into())).await;
        return Err("Authentication failed".to_string());
    }

    let (screen_w, screen_h) = primary_screen_size().unwrap_or((1920, 1080));
    let ok_payload = serde_json::to_string(&HostMessage::AuthOk {
        device_id: host_device_id,
        device_name,
        os: current_os_name().to_string(),
        width: screen_w,
        height: screen_h,
        mac_address: get_primary_mac_address(),
        issued_trust_token,
    })
    .unwrap_or_default();
    ws_tx
        .send(Message::Text(ok_payload.into()))
        .await
        .map_err(|e| format!("Send AuthOk failed: {e}"))?;

    // Dedicated thread for OS input injection (Enigo is not Send on all platforms)
    let (input_tx, input_rx) = std::sync::mpsc::channel::<ClientMessage>();
    let sw = screen_w as i32;
    let sh = screen_h as i32;
    std::thread::spawn(move || {
        if let Ok(mut injector) = InputInjector::new() {
            while let Ok(msg) = input_rx.recv() {
                injector.handle_message(&msg, sw, sh);
            }
        }
    });

    // Outbound channel for frames & control messages
    let (out_tx, mut out_rx) = mpsc::channel::<Message>(8);
    let session_active = Arc::new(AtomicBool::new(true));
    let stream_max_width = Arc::new(AtomicU32::new(2240));
    let stream_quality = Arc::new(AtomicU8::new(85));

    // Screen capture loop (~24 FPS)
    let capture_active = Arc::clone(&session_active);
    let capture_host_running = Arc::clone(&host_running);
    let capture_max_w = Arc::clone(&stream_max_width);
    let capture_quality = Arc::clone(&stream_quality);
    let frame_tx = out_tx.clone();
    tokio::spawn(async move {
        let mut interval = tokio::time::interval(Duration::from_millis(42));
        while capture_active.load(Ordering::SeqCst) && capture_host_running.load(Ordering::SeqCst) {
            interval.tick().await;
            let mw = capture_max_w.load(Ordering::Relaxed);
            let q = capture_quality.load(Ordering::Relaxed);
            let res = tokio::task::spawn_blocking(move || capture_primary_screen_jpeg(mw, q)).await;
            if let Ok(Ok((jpeg, _, _))) = res {
                if frame_tx.try_send(Message::Binary(jpeg.into())).is_err() {
                    // Drop frame if client is backpressured to keep latency low
                }
            }
        }
    });

    // Forward outbound messages to WebSocket
    let writer_active = Arc::clone(&session_active);
    let writer_task = tokio::spawn(async move {
        while writer_active.load(Ordering::SeqCst) {
            match out_rx.recv().await {
                Some(msg) => {
                    if ws_tx.send(msg).await.is_err() {
                        break;
                    }
                }
                None => break,
            }
        }
    });

    // Read inbound control messages
    while let Some(Ok(msg)) = ws_rx.next().await {
        if !host_running.load(Ordering::SeqCst) {
            break;
        }
        match msg {
            Message::Text(text) => {
                if let Ok(client_msg) = serde_json::from_str::<ClientMessage>(&text) {
                    match client_msg {
                        ClientMessage::Ping => {
                            let pong = serde_json::to_string(&HostMessage::Pong).unwrap_or_default();
                            let _ = out_tx.try_send(Message::Text(pong.into()));
                        }
                        ClientMessage::SetQuality { max_width, quality } => {
                            stream_max_width.store(max_width.clamp(800, 3840), Ordering::Relaxed);
                            stream_quality.store(quality.clamp(40, 95), Ordering::Relaxed);
                        }
                        other => {
                            let _ = input_tx.send(other);
                        }
                    }
                }
            }
            Message::Close(_) => break,
            _ => {}
        }
    }

    session_active.store(false, Ordering::SeqCst);
    writer_task.abort();
    Ok(())
}
