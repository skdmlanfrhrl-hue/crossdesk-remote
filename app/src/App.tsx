import { useEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import {
  disable as disableAutostart,
  enable as enableAutostart,
  isEnabled as isAutostartEnabled,
} from '@tauri-apps/plugin-autostart';
import { relaunch } from '@tauri-apps/plugin-process';
import { check as checkUpdate } from '@tauri-apps/plugin-updater';
import { connectLanDirect, WanSignalingClient } from './network';
import type {
  ActiveSession,
  DeviceInfo,
  PeerInfo,
  PermissionStatus,
  SavedPc,
  TrustedClientView,
} from './types';
import './App.css';

const SAVED_PCS_KEY = 'crossdesk_saved_pcs_v1';
const SIGNALING_URL_KEY = 'crossdesk_signaling_url_v1';
const DEFAULT_SIGNALING_URL = 'wss://crossdesk-signaling.onrender.com';

function loadSignalingUrl(): string {
  const saved = localStorage.getItem(SIGNALING_URL_KEY)?.trim();
  if (saved && saved !== 'ws://localhost:8787') return saved;
  return import.meta.env.VITE_SIGNALING_URL || DEFAULT_SIGNALING_URL;
}

function loadSavedPcs(): SavedPc[] {
  try {
    const raw = localStorage.getItem(SAVED_PCS_KEY);
    return raw ? (JSON.parse(raw) as SavedPc[]) : [];
  } catch {
    return [];
  }
}

function persistSavedPcs(list: SavedPc[]) {
  localStorage.setItem(SAVED_PCS_KEY, JSON.stringify(list));
}

function mouseButtonName(button: number): string {
  if (button === 2) return 'right';
  if (button === 1) return 'middle';
  return 'left';
}

export function App() {
  const [device, setDevice] = useState<DeviceInfo | null>(null);
  const [permissions, setPermissions] = useState<PermissionStatus | null>(null);
  const [lanPeers, setLanPeers] = useState<PeerInfo[]>([]);
  const [savedPcs, setSavedPcs] = useState<SavedPc[]>(() => loadSavedPcs());
  const [trustedClients, setTrustedClients] = useState<TrustedClientView[]>([]);

  const [selectedLanPeer, setSelectedLanPeer] = useState<PeerInfo | null>(null);
  const [lanPinInput, setLanPinInput] = useState('');
  const [rememberDevice, setRememberDevice] = useState(true);

  const [signalingUrl, setSignalingUrl] = useState<string>(() => loadSignalingUrl());
  const [wanConnected, setWanConnected] = useState(false);
  const [wanStatuses, setWanStatuses] = useState<Record<string, boolean>>({});
  const [targetIdInput, setTargetIdInput] = useState('');
  const [wanPinInput, setWanPinInput] = useState('');

  const [session, setSession] = useState<ActiveSession | null>(null);
  const [statusText, setStatusText] = useState('');
  const [errorText, setErrorText] = useState('');
  const [mapCmdToCtrl, setMapCmdToCtrl] = useState(true);
  const [autostartEnabled, setAutostartEnabled] = useState(false);
  const [qualityPreset, setQualityPreset] = useState<'standard' | 'high' | 'ultra'>('high');
  const [incomingRequest, setIncomingRequest] = useState<{
    fromId: string;
    fromName: string;
    accept: () => void;
    reject: () => void;
  } | null>(null);

  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const wanClientRef = useRef<WanSignalingClient | null>(null);
  const savedPcsRef = useRef<SavedPc[]>(savedPcs);

  useEffect(() => {
    savedPcsRef.current = savedPcs;
    if (wanConnected && savedPcs.length > 0) {
      wanClientRef.current?.requestStatus(savedPcs.map((p) => p.deviceId));
    }
  }, [savedPcs, wanConnected]);

  const checkAndApplyUpdate = async (manual = false) => {
    try {
      if (manual) setStatusText('업데이트 확인 중...');
      const update = await checkUpdate();
      if (update) {
        setStatusText(`새 버전(v${update.version}) 다운로드 및 업데이트 중...`);
        await update.downloadAndInstall();
        await relaunch();
      } else if (manual) {
        setStatusText('현재 최신 버전입니다.');
      }
    } catch (e) {
      if (manual) {
        setErrorText(`업데이트 확인 실패: ${String(e)}`);
      }
    }
  };

  const refreshDeviceInfo = async () => {
    const info = await invoke<DeviceInfo>('get_device_info');
    setDevice(info);
    return info;
  };

  const refreshTrustedClients = async () => {
    const list = await invoke<TrustedClientView[]>('list_trusted_clients');
    setTrustedClients(list);
  };

  useEffect(() => {
    let timer: number | undefined;
    (async () => {
      try {
        const info = await invoke<DeviceInfo>('start_host');
        setDevice(info);
        const perms = await invoke<PermissionStatus>('check_permissions');
        setPermissions(perms);
        setAutostartEnabled(await isAutostartEnabled().catch(() => false));
        await refreshTrustedClients();
        const client = new WanSignalingClient(info);
        wanClientRef.current = client;
        client.connect(
          loadSignalingUrl(),
          (connected) => {
            setWanConnected(connected);
            if (connected) {
              client.requestStatus(savedPcsRef.current.map((p) => p.deviceId));
            }
          },
          (fromId, fromName, accept, reject) => {
            setIncomingRequest({ fromId, fromName, accept, reject });
          },
          (statuses) => setWanStatuses(statuses),
        );
        void checkAndApplyUpdate(false);
      } catch (e) {
        try {
          const fallback = await refreshDeviceInfo();
          wanClientRef.current = new WanSignalingClient(fallback);
        } catch {
          // ignore
        }
        setErrorText(String(e));
      }
    })();

    timer = window.setInterval(async () => {
      try {
        const peers = await invoke<PeerInfo[]>('get_lan_peers');
        setLanPeers(peers);
        await refreshTrustedClients();
        const ids = savedPcsRef.current.map((p) => p.deviceId);
        if (ids.length > 0) {
          wanClientRef.current?.requestStatus(ids);
        }
      } catch {
        // ignore polling error
      }
    }, 3000);

    return () => {
      if (timer) clearInterval(timer);
      wanClientRef.current?.disconnect();
    };
  }, []);

  const saveOrUpdatePc = (active: ActiveSession, ip?: string, port?: number) => {
    const token = active.issuedTrustToken;
    setSavedPcs((prev) => {
      const existing = prev.find((p) => p.deviceId === active.remoteDeviceId);
      const nextToken = token || existing?.trustToken;
      if (!nextToken) return prev;
      const updatedEntry: SavedPc = {
        deviceId: active.remoteDeviceId,
        deviceName: active.remoteName,
        os: active.remoteOs,
        lastIp: ip ?? existing?.lastIp,
        lastPort: port ?? existing?.lastPort,
        macAddress: active.macAddress ?? existing?.macAddress,
        trustToken: nextToken,
      };
      const next = [updatedEntry, ...prev.filter((p) => p.deviceId !== active.remoteDeviceId)];
      persistSavedPcs(next);
      return next;
    });
  };

  const removeSavedPc = (deviceId: string) => {
    setSavedPcs((prev) => {
      const next = prev.filter((p) => p.deviceId !== deviceId);
      persistSavedPcs(next);
      return next;
    });
  };

  const handleWakePc = async (pc: SavedPc) => {
    if (!pc.macAddress) {
      setErrorText('이 기기의 MAC 주소가 아직 저장되지 않았습니다. 한 번 연결하면 자동 저장됩니다.');
      return;
    }
    setErrorText('');
    try {
      await invoke('send_wol', { macAddress: pc.macAddress });
      const relayed = wanClientRef.current?.sendWolRelay(
        pc.deviceId,
        pc.macAddress,
        pc.trustToken,
      );
      setStatusText(
        relayed
          ? `${pc.deviceName}에 깨우기 신호(LAN + 외부망 브릿지)를 보냈습니다.`
          : `${pc.deviceName}에 Wake-on-LAN 깨우기 신호를 보냈습니다.`,
      );
    } catch (e) {
      setErrorText(String(e));
    }
  };

  const toggleAutostart = async (checked: boolean) => {
    setErrorText('');
    try {
      if (checked) {
        await enableAutostart();
      } else {
        await disableAutostart();
      }
      setAutostartEnabled(checked);
    } catch (e) {
      setErrorText(`자동 실행 설정 실패: ${String(e)}`);
    }
  };

  const toggleHost = async () => {
    setErrorText('');
    try {
      const updated = device?.hostRunning
        ? await invoke<DeviceInfo>('stop_host')
        : await invoke<DeviceInfo>('start_host');
      setDevice(updated);
      wanClientRef.current = new WanSignalingClient(updated);
    } catch (e) {
      setErrorText(String(e));
    }
  };

  const handleRegeneratePin = async () => {
    const newPin = await invoke<string>('regenerate_pin');
    setDevice((prev) => (prev ? { ...prev, pin: newPin } : prev));
  };

  const handleRevokeTrusted = async (deviceId: string) => {
    const updated = await invoke<TrustedClientView[]>('remove_trusted_client', { deviceId });
    setTrustedClients(updated);
  };

  const connectWanSignaling = () => {
    if (!device) return;
    localStorage.setItem(SIGNALING_URL_KEY, signalingUrl.trim());
    if (!wanClientRef.current) {
      wanClientRef.current = new WanSignalingClient(device);
    }
    wanClientRef.current.connect(
      signalingUrl.trim(),
      (connected) => {
        setWanConnected(connected);
        if (connected) {
          wanClientRef.current?.requestStatus(savedPcsRef.current.map((p) => p.deviceId));
        }
      },
      (fromId, fromName, accept, reject) => {
        setIncomingRequest({ fromId, fromName, accept, reject });
      },
      (statuses) => setWanStatuses(statuses),
    );
  };

  const drawFrame = (bmp: ImageBitmap) => {
    const canvas = canvasRef.current;
    if (!canvas) {
      bmp.close();
      return;
    }
    if (canvas.width !== bmp.width || canvas.height !== bmp.height) {
      canvas.width = bmp.width;
      canvas.height = bmp.height;
    }
    const ctx = canvas.getContext('2d');
    ctx?.drawImage(bmp, 0, 0);
    bmp.close();
  };

  const viewerCallbacks = {
    onFrame: drawFrame,
    onStatus: (s: string) => setStatusText(s),
    onError: (err: string) => setErrorText(err),
    onDisconnected: () => {
      setSession(null);
      setStatusText('연결이 종료되었습니다.');
    },
  };

  const handleLanConnect = async (peer: PeerInfo, trustToken?: string) => {
    if (!device) return;
    if (!trustToken && !lanPinInput.trim()) {
      setErrorText('상대방 PIN을 입력하세요.');
      return;
    }
    setErrorText('');
    setStatusText(`${peer.deviceName}에 LAN 연결 중...`);
    try {
      const active = await connectLanDirect(
        peer.ip,
        peer.port,
        device,
        {
          pin: lanPinInput.trim(),
          trustToken,
          rememberDevice,
        },
        viewerCallbacks,
      );
      saveOrUpdatePc(active, peer.ip, peer.port);
      setSession(active);
      setStatusText(`LAN 직접 연결됨 (${peer.ip}:${peer.port})`);
      setSelectedLanPeer(null);
      setLanPinInput('');
    } catch (e) {
      setErrorText(e instanceof Error ? e.message : String(e));
      setStatusText('');
    }
  };

  const handleWanConnect = async (targetId?: string, trustToken?: string) => {
    if (!wanClientRef.current) return;
    const id = (targetId ?? targetIdInput).trim();
    if (!id || (!trustToken && !wanPinInput.trim())) {
      setErrorText('상대방 기기 ID와 PIN을 모두 입력하세요.');
      return;
    }
    setErrorText('');
    try {
      const active = await wanClientRef.current.connectToPeer(
        id,
        {
          pin: wanPinInput.trim(),
          trustToken,
          rememberDevice,
        },
        viewerCallbacks,
      );
      saveOrUpdatePc(active);
      setSession(active);
      setStatusText(`WAN(P2P/Relay) 연결됨 (${active.remoteName})`);
    } catch (e) {
      setErrorText(e instanceof Error ? e.message : String(e));
      setStatusText('');
    }
  };

  const handleOneClickConnect = async (pc: SavedPc) => {
    if (!device) return;
    setErrorText('');

    // 1. Prefer same-Wi-Fi mDNS peer if online
    const lanMatch = lanPeers.find((p) => p.deviceId === pc.deviceId);
    if (lanMatch) {
      await handleLanConnect(lanMatch, pc.trustToken);
      return;
    }

    // 2. Try last known LAN IP briefly if on same Wi-Fi even before mDNS resolves
    if (pc.lastIp && pc.lastPort) {
      try {
        setStatusText(`${pc.deviceName} 빠른 LAN 연결 시도 중...`);
        const active = await connectLanDirect(
          pc.lastIp,
          pc.lastPort,
          device,
          { trustToken: pc.trustToken, rememberDevice: false },
          viewerCallbacks,
        );
        saveOrUpdatePc(active, pc.lastIp, pc.lastPort);
        setSession(active);
        setStatusText(`LAN 직접 연결됨 (${pc.lastIp}:${pc.lastPort})`);
        return;
      } catch {
        // Fallback to WAN if not reachable on LAN
      }
    }

    // 3. Fallback to WAN signaling
    if (wanConnected) {
      await handleWanConnect(pc.deviceId, pc.trustToken);
    } else {
      setErrorText(
        `${pc.deviceName}이(가) 같은 Wi-Fi에서 발견되지 않았습니다. 외부망 접속을 위해 아래에서 시그널링 서버에 연결해 주세요.`,
      );
    }
  };

  const syncClipboardToRemote = async () => {
    if (!session) return;
    try {
      const text = await invoke<string>('get_clipboard');
      session.sendControl({ type: 'clipboard-set', text });
      setStatusText('로컬 클립보드를 원격 기기로 전송했습니다.');
    } catch (e) {
      setErrorText(String(e));
    }
  };

  const sendNormalizedPointer = (
    type: 'mouse-move' | 'mouse-down' | 'mouse-up',
    e: React.MouseEvent<HTMLCanvasElement>,
  ) => {
    if (!session || !canvasRef.current) return;
    const rect = canvasRef.current.getBoundingClientRect();
    const x = (e.clientX - rect.left) / rect.width;
    const y = (e.clientY - rect.top) / rect.height;
    if (type === 'mouse-move') {
      session.sendControl({ type, x, y });
    } else {
      session.sendControl({ type, x, y, button: mouseButtonName(e.button) });
    }
  };

  if (session) {
    return (
      <div className="viewer-root">
        <header className="viewer-bar">
          <div className="viewer-meta">
            <span className={`badge ${session.mode === 'lan' ? 'badge-lan' : 'badge-wan'}`}>
              {session.mode === 'lan' ? 'LAN 초저지연' : 'WAN P2P/Relay'}
            </span>
            <strong>{session.remoteName}</strong>
            <span className="muted">({session.remoteOs})</span>
          </div>
          <div className="viewer-actions">
            <select
              className="quality-select"
              value={qualityPreset}
              onChange={(e) => {
                const val = e.target.value as 'standard' | 'high' | 'ultra';
                setQualityPreset(val);
                const cfg =
                  val === 'ultra'
                    ? { maxWidth: 3840, quality: 92 }
                    : val === 'standard'
                      ? { maxWidth: 1600, quality: 72 }
                      : { maxWidth: 2240, quality: 85 };
                session.sendControl({ type: 'set-quality', ...cfg });
              }}
            >
              <option value="standard">화질: 표준 (빠름)</option>
              <option value="high">화질: 고화질 (기본)</option>
              <option value="ultra">화질: 원본 (선명)</option>
            </select>
            <label className="toggle-label">
              <input
                type="checkbox"
                checked={mapCmdToCtrl}
                onChange={(e) => setMapCmdToCtrl(e.target.checked)}
              />
              Cmd ↔ Ctrl 매핑
            </label>
            <button onClick={syncClipboardToRemote}>클립보드 전송</button>
            <button
              className="btn-danger"
              onClick={() => {
                session.close();
                setSession(null);
              }}
            >
              연결 종료
            </button>
          </div>
        </header>
        <div className="canvas-wrap">
          <canvas
            ref={canvasRef}
            tabIndex={0}
            className="remote-canvas"
            onContextMenu={(e) => e.preventDefault()}
            onMouseMove={(e) => sendNormalizedPointer('mouse-move', e)}
            onMouseDown={(e) => {
              e.currentTarget.focus();
              sendNormalizedPointer('mouse-down', e);
            }}
            onMouseUp={(e) => sendNormalizedPointer('mouse-up', e)}
            onWheel={(e) => {
              session.sendControl({
                type: 'mouse-wheel',
                deltaX: e.deltaX,
                deltaY: e.deltaY,
              });
            }}
            onKeyDown={(e) => {
              e.preventDefault();
              session.sendControl({
                type: 'key-down',
                code: e.code,
                key: e.key,
                mapCmdToCtrl,
              });
            }}
            onKeyUp={(e) => {
              e.preventDefault();
              session.sendControl({
                type: 'key-up',
                code: e.code,
                key: e.key,
                mapCmdToCtrl,
              });
            }}
          />
        </div>
      </div>
    );
  }

  return (
    <main className="dashboard">
      <header className="topbar">
        <div>
          <h1>CrossDesk</h1>
          <p className="muted">macOS ↔ Windows 양방향 원격 제어 (LAN 직접 연결 + WAN P2P/Relay)</p>
        </div>
        <div className="row-gap">
          {statusText && <span className="status-pill">{statusText}</span>}
          <button onClick={() => checkAndApplyUpdate(true)}>업데이트 확인</button>
        </div>
      </header>

      {errorText && <div className="alert-error">{errorText}</div>}

      {permissions?.needsSetup && (
        <div className="alert-warn">
          <strong>macOS 권한 필요:</strong> 시스템 설정 &gt; 개인정보 보호 및 보안에서{' '}
          {!permissions.screenRecording && '화면 기록 '}
          {!permissions.accessibility && '손쉬운 사용 '}
          권한을 허용해 주세요.
        </div>
      )}

      {incomingRequest && (
        <div className="modal-banner">
          <span>
            <strong>{incomingRequest.fromName}</strong> ({incomingRequest.fromId})에서 외부망 연결을 요청했습니다.
          </span>
          <div className="row-gap">
            <button
              className="btn-primary"
              onClick={() => {
                incomingRequest.accept();
                setIncomingRequest(null);
              }}
            >
              수락
            </button>
            <button
              className="btn-danger"
              onClick={() => {
                incomingRequest.reject();
                setIncomingRequest(null);
              }}
            >
              거절
            </button>
          </div>
        </div>
      )}

      <div className="grid">
        <section className="card full-width">
          <h2>등록된 내 PC (원클릭 자동 연결)</h2>
          {savedPcs.length === 0 ? (
            <p className="muted">
              아직 등록된 PC가 없습니다. 아래에서 한 번 PIN으로 연결하면 다음부터는 클릭만으로 바로 접속됩니다.
            </p>
          ) : (
            <div className="saved-grid">
              {savedPcs.map((pc) => {
                const isLanOnline = lanPeers.some((p) => p.deviceId === pc.deviceId);
                const isWanOnline = Boolean(wanStatuses[pc.deviceId]);
                const badgeClass = isLanOnline
                  ? 'badge-lan'
                  : isWanOnline
                    ? 'badge-wan'
                    : 'badge-offline';
                const badgeLabel = isLanOnline
                  ? '🟢 온라인 (같은 Wi-Fi)'
                  : isWanOnline
                    ? '🔵 온라인 (외부망)'
                    : '⚫ 오프라인';
                return (
                  <div key={pc.deviceId} className="saved-card">
                    <div>
                      <div className="row-gap">
                        <strong>{pc.deviceName}</strong>
                        <span className={`badge ${badgeClass}`}>{badgeLabel}</span>
                      </div>
                      <div className="muted mono">
                        {pc.os} · {pc.deviceId}
                      </div>
                    </div>
                    <div className="row-gap">
                      <button className="btn-primary" onClick={() => handleOneClickConnect(pc)}>
                        원클릭 연결
                      </button>
                      {pc.macAddress && (
                        <button onClick={() => handleWakePc(pc)} title={`MAC: ${pc.macAddress}`}>
                          PC 깨우기
                        </button>
                      )}
                      <button onClick={() => removeSavedPc(pc.deviceId)}>삭제</button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </section>

        <section className="card">
          <h2>내 기기 (Host 대기)</h2>
          {device ? (
            <div className="info-list">
              <div>
                <span className="label">기기 ID</span>
                <strong className="mono">{device.deviceId}</strong>
              </div>
              <div>
                <span className="label">일회용 PIN</span>
                <div className="row-gap">
                  <strong className="mono">{device.pin}</strong>
                  <button onClick={handleRegeneratePin}>재생성</button>
                </div>
              </div>
              <div>
                <span className="label">LAN 주소</span>
                <span className="mono">
                  {device.lanIp}:{device.hostPort} ({device.os})
                </span>
              </div>
              {device.macAddress && (
                <div>
                  <span className="label">MAC 주소</span>
                  <span className="mono">{device.macAddress}</span>
                </div>
              )}
              <label className="toggle-label">
                <input
                  type="checkbox"
                  checked={autostartEnabled}
                  onChange={(e) => toggleAutostart(e.target.checked)}
                />
                컴퓨터 켤 때 CrossDesk 자동 실행
              </label>
              <button
                className={device.hostRunning ? 'btn-danger' : 'btn-primary'}
                onClick={toggleHost}
              >
                {device.hostRunning ? '원격 허용 중지 (Host Off)' : '원격 허용 시작 (Host On)'}
              </button>

              {trustedClients.length > 0 && (
                <div className="trusted-box">
                  <span className="label">자동 접속 허용된 기기 ({trustedClients.length})</span>
                  {trustedClients.map((tc) => (
                    <div key={tc.deviceId} className="trusted-row">
                      <span className="mono">{tc.deviceName}</span>
                      <button onClick={() => handleRevokeTrusted(tc.deviceId)}>해제</button>
                    </div>
                  ))}
                </div>
              )}
            </div>
          ) : (
            <p className="muted">기기 정보 불러오는 중...</p>
          )}
        </section>

        <section className="card">
          <h2>같은 Wi-Fi 기기 (LAN 자동 탐색)</h2>
          {lanPeers.length === 0 ? (
            <p className="muted">동일 네트워크에서 Host가 켜진 기기를 찾는 중...</p>
          ) : (
            <ul className="peer-list">
              {lanPeers.map((peer) => {
                const saved = savedPcs.find((s) => s.deviceId === peer.deviceId);
                return (
                  <li key={peer.deviceId} className="peer-item">
                    <div>
                      <strong>{peer.deviceName}</strong>
                      <div className="muted mono">
                        {peer.os} · {peer.ip}:{peer.port}
                      </div>
                    </div>
                    <button
                      className="btn-primary"
                      onClick={() =>
                        saved ? handleLanConnect(peer, saved.trustToken) : setSelectedLanPeer(peer)
                      }
                    >
                      {saved ? '원클릭 연결' : '연결'}
                    </button>
                  </li>
                );
              })}
            </ul>
          )}

          {selectedLanPeer && (
            <div className="inline-connect">
              <span>{selectedLanPeer.deviceName} PIN 입력:</span>
              <div className="row-gap">
                <input
                  type="password"
                  placeholder="6자리 PIN"
                  value={lanPinInput}
                  onChange={(e) => setLanPinInput(e.target.value)}
                />
                <button className="btn-primary" onClick={() => handleLanConnect(selectedLanPeer)}>
                  접속
                </button>
                <button onClick={() => setSelectedLanPeer(null)}>취소</button>
              </div>
              <label className="toggle-label">
                <input
                  type="checkbox"
                  checked={rememberDevice}
                  onChange={(e) => setRememberDevice(e.target.checked)}
                />
                다음부터 클릭만으로 자동 연결 (기기 등록)
              </label>
            </div>
          )}
        </section>

        <section className="card full-width">
          <h2>외부망 연결 (WAN / WebRTC P2P + Relay)</h2>
          <div className="wan-row">
            <input
              type="text"
              value={signalingUrl}
              onChange={(e) => setSignalingUrl(e.target.value)}
              placeholder="시그널링 서버 (예: ws://localhost:8787)"
            />
            <button onClick={connectWanSignaling}>
              {wanConnected ? '시그널링 재연결 (온라인)' : '시그널링 서버 연결'}
            </button>
          </div>
          <div className="wan-row">
            <input
              type="text"
              placeholder="상대방 기기 ID (예: 123-456-789)"
              value={targetIdInput}
              onChange={(e) => setTargetIdInput(e.target.value)}
            />
            <input
              type="password"
              placeholder="상대방 PIN"
              value={wanPinInput}
              onChange={(e) => setWanPinInput(e.target.value)}
            />
            <button
              className="btn-primary"
              disabled={!wanConnected}
              onClick={() => handleWanConnect()}
            >
              외부망 접속
            </button>
          </div>
          <label className="toggle-label">
            <input
              type="checkbox"
              checked={rememberDevice}
              onChange={(e) => setRememberDevice(e.target.checked)}
            />
            다음부터 클릭만으로 자동 연결 (기기 등록)
          </label>
        </section>
      </div>
    </main>
  );
}

export default App;
