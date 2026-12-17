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
  RemoteFileEntry,
  SavedPc,
  TrustedClientView,
} from './types';
import { AUTO_CONNECT_KEY, loadSignalingSettings, normalizeSignalingUrl, saveLanOnly, saveSignalingAddresses } from './signalingSettings';
import './App.css';

const LEGACY_SAVED_PCS_KEY = 'crossdesk_saved_pcs_v1';

function mouseButtonName(button: number): string {
  if (button === 2) return 'right';
  if (button === 1) return 'middle';
  return 'left';
}

function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

export function App() {
  const [device, setDevice] = useState<DeviceInfo | null>(null);
  const [permissions, setPermissions] = useState<PermissionStatus | null>(null);
  const [lanPeers, setLanPeers] = useState<PeerInfo[]>([]);
  const [savedPcs, setSavedPcs] = useState<SavedPc[]>([]);
  const [trustedClients, setTrustedClients] = useState<TrustedClientView[]>([]);

  const [editingNicknameId, setEditingNicknameId] = useState<string | null>(null);
  const [nicknameDraft, setNicknameDraft] = useState('');

  const [selectedLanPeer, setSelectedLanPeer] = useState<PeerInfo | null>(null);
  const [lanPinInput, setLanPinInput] = useState('');
  const [rememberDevice, setRememberDevice] = useState(true);

  const [signalingSettings] = useState(() => loadSignalingSettings(
    localStorage,
    import.meta.env.DEV ? import.meta.env.VITE_SIGNALING_URL : '',
  ));
  const [lanOnly, setLanOnly] = useState(signalingSettings.lanOnly);
  const lanOnlyRef = useRef(lanOnly);
  const [signalingUrl, setSignalingUrl] = useState(signalingSettings.url);
  const [lanSignalingUrl, setLanSignalingUrl] = useState(signalingSettings.lanUrl);
  const [serverToken, setServerToken] = useState('');
  const [rememberHome, setRememberHome] = useState(signalingSettings.autoConnect);
  const rememberHomeRef = useRef(rememberHome);
  const signalingAttempt = useRef(0);
  const [serverError, setServerError] = useState('');
  const [wanConnected, setWanConnected] = useState(false);
  const [wanStatuses, setWanStatuses] = useState<Record<string, boolean>>({});
  const [targetIdInput, setTargetIdInput] = useState('');
  const [wanPinInput, setWanPinInput] = useState('');

  const [session, setSession] = useState<ActiveSession | null>(null);
  const [selectedMonitor, setSelectedMonitor] = useState(0);
  const [latencyMs, setLatencyMs] = useState<number | null>(null);
  const [actualFps, setActualFps] = useState<number>(0);
  const [viewerNotice, setViewerNotice] = useState('');
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [isDragOver, setIsDragOver] = useState(false);

  const [statusText, setStatusText] = useState('');
  const [errorText, setErrorText] = useState('');
  const [mapCmdToCtrl, setMapCmdToCtrl] = useState(true);
  const [mapCapsToHangul, setMapCapsToHangul] = useState(true);
  const [autostartEnabled, setAutostartEnabled] = useState(false);
  const [qualityPreset, setQualityPreset] = useState<'standard' | 'high' | 'ultra'>('high');
  const [fpsPreset, setFpsPreset] = useState<15 | 30 | 60>(30);

  const [fileExplorerOpen, setFileExplorerOpen] = useState(false);
  const [remotePath, setRemotePath] = useState('');
  const [remoteParent, setRemoteParent] = useState<string | undefined>(undefined);
  const [remoteEntries, setRemoteEntries] = useState<RemoteFileEntry[]>([]);
  const [incomingRequest, setIncomingRequest] = useState<{
    fromId: string;
    fromName: string;
    accept: () => void;
    reject: () => void;
  } | null>(null);

  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const viewerRootRef = useRef<HTMLDivElement | null>(null);
  const wanClientRef = useRef<WanSignalingClient | null>(null);
  const savedPcsRef = useRef<SavedPc[]>(savedPcs);
  const manualCloseRef = useRef(false);
  const lastRemoteClipRef = useRef<string>('');
  const activeTargetPcRef = useRef<SavedPc | null>(null);
  const frameCounterRef = useRef(0);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const downloadQueueRef = useRef<Promise<void>>(Promise.resolve());
  const downloadsRef = useRef<
    Record<string, { name: string; totalSize: number; receivedBytes: number; started: boolean }>
  >({});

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
        setStatusText(`새 버전(v${update.version}) 다운로드 및 자동 업데이트 중...`);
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

  const refreshAllStatuses = async () => {
    try {
      const peers = await invoke<PeerInfo[]>('get_lan_peers');
      setLanPeers(peers);
      const ids = savedPcsRef.current.map((p) => p.deviceId);
      if (ids.length > 0) {
        wanClientRef.current?.requestStatus(ids);
      }
      setStatusText('PC 상태를 새로고침했습니다.');
    } catch {
      // ignore
    }
  };

  useEffect(() => {
    const handleFsChange = () => setIsFullscreen(Boolean(document.fullscreenElement));
    document.addEventListener('fullscreenchange', handleFsChange);

    let disposed = false;
    let timer: number | undefined;
    (async () => {
      try {
        // Load persistent saved PCs from Rust app_data_dir (with legacy localStorage migration)
        let loadedPcs = await invoke<SavedPc[]>('list_saved_pcs');
        if (loadedPcs.length === 0) {
          try {
            const rawLegacy = localStorage.getItem(LEGACY_SAVED_PCS_KEY);
            if (rawLegacy) {
              const parsed = JSON.parse(rawLegacy) as SavedPc[];
              if (parsed.length > 0) {
                loadedPcs = await invoke<SavedPc[]>('migrate_saved_pcs', { items: parsed });
              }
            }
          } catch {
            // ignore legacy parse error
          }
        }
        setSavedPcs(loadedPcs);

        const info = await invoke<DeviceInfo>('start_host');
        setDevice(info);
        const perms = await invoke<PermissionStatus>('check_permissions');
        setPermissions(perms);
        setAutostartEnabled(await isAutostartEnabled().catch(() => false));
        await refreshTrustedClients();

        if (disposed) return;
        wanClientRef.current = new WanSignalingClient(info);
        if (signalingSettings.autoConnect) void connectWanSignaling(info);
        void checkAndApplyUpdate(false);
      } catch (e) {
        try {
          const fallback = await refreshDeviceInfo();
          if (disposed) return;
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
      disposed = true;
      document.removeEventListener('fullscreenchange', handleFsChange);
      if (timer) clearInterval(timer);
      wanClientRef.current?.disconnect();
      wanClientRef.current = null;
    };
  }, []);

  // Periodic RTT ping & FPS counter when session is active
  useEffect(() => {
    if (!session) {
      setLatencyMs(null);
      setActualFps(0);
      frameCounterRef.current = 0;
      return;
    }
    const pingTimer = window.setInterval(() => {
      session.sendControl({ type: 'ping', ts: Date.now() });
    }, 2500);
    const fpsTimer = window.setInterval(() => {
      setActualFps(frameCounterRef.current);
      frameCounterRef.current = 0;
    }, 1000);
    session.sendControl({ type: 'ping', ts: Date.now() });
    return () => {
      window.clearInterval(pingTimer);
      window.clearInterval(fpsTimer);
    };
  }, [session]);

  const saveOrUpdatePc = async (active: ActiveSession, ip?: string, port?: number) => {
    const existing = savedPcsRef.current.find((p) => p.deviceId === active.remoteDeviceId);
    const nextToken = active.issuedTrustToken || existing?.trustToken;
    if (!nextToken) return;
    const updated = await invoke<SavedPc[]>('upsert_saved_pc', {
      record: {
        deviceId: active.remoteDeviceId,
        deviceName: active.remoteName,
        nickname: existing?.nickname,
        os: active.remoteOs,
        lastIp: ip ?? existing?.lastIp,
        lastPort: port ?? existing?.lastPort,
        macAddress: active.macAddress ?? existing?.macAddress,
        trustToken: nextToken,
      },
    });
    setSavedPcs(updated);
    const current = updated.find((p) => p.deviceId === active.remoteDeviceId);
    if (current) activeTargetPcRef.current = current;
  };

  const removeSavedPc = async (deviceId: string) => {
    const updated = await invoke<SavedPc[]>('remove_saved_pc', { deviceId });
    setSavedPcs(updated);
  };

  const saveNickname = async (deviceId: string) => {
    const updated = await invoke<SavedPc[]>('set_saved_pc_nickname', {
      deviceId,
      nickname: nicknameDraft.trim() || null,
    });
    setSavedPcs(updated);
    setEditingNicknameId(null);
    setNicknameDraft('');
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
      const label = pc.nickname || pc.deviceName;
      setStatusText(
        relayed
          ? `${label}에 깨우기 신호(LAN + 외부망 브릿지)를 보냈습니다.`
          : `${label}에 Wake-on-LAN 깨우기 신호를 보냈습니다.`,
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
      wanClientRef.current?.updateDevice(updated);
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

  const connectWanSignaling = async (info: DeviceInfo | null) => {
    if (!info || lanOnlyRef.current) return;
    const url = normalizeSignalingUrl(signalingUrl);
    const lanUrl = lanSignalingUrl.trim() ? normalizeSignalingUrl(lanSignalingUrl) : '';
    if (!url || lanUrl === null) {
      setServerError('시그널링 서버 주소를 wss:// 형식으로 입력하세요.');
      return;
    }

    const attempt = ++signalingAttempt.current;
    let token: string | null = serverToken.trim();
    const client = wanClientRef.current ?? new WanSignalingClient(info);
    wanClientRef.current = client;
    if (!token && rememberHome && await invoke<boolean>('has_signaling_token', { serverUrl: url }).catch(() => false)) {
      token = null;
    }
    if (client !== wanClientRef.current || attempt !== signalingAttempt.current) return;
    if (token !== null && !/^[a-f0-9]{64}$/.test(token)) {
      setServerError('서버에서 발급한 64자리 접속 토큰을 입력하세요.');
      return;
    }
    let persisted = false;
    client.connect(
      url,
      lanUrl,
      token,
      setServerError,
      (connected) => {
        setWanConnected(connected);
        if (!connected) setWanStatuses({});
        if (connected) {
          saveSignalingAddresses(localStorage, url, lanUrl);
          if (!persisted && rememberHomeRef.current && token) {
            persisted = true;
            void invoke<boolean>('save_signaling_token', { serverUrl: url, token }).catch(() => false).then(ok => {
              if (client !== wanClientRef.current || attempt !== signalingAttempt.current) return;
              if (ok && rememberHomeRef.current) {
                localStorage.setItem(AUTO_CONNECT_KEY, url);
                setServerToken(current => current.trim() === token ? '' : current);
              } else if (!ok && rememberHomeRef.current) {
                setServerError('연결됐지만 운영체제에 토큰을 저장하지 못했습니다.');
              }
            });
          }
          if (token === null && rememberHomeRef.current) localStorage.setItem(AUTO_CONNECT_KEY, url);
          client.requestStatus(savedPcsRef.current.map((p) => p.deviceId));
        }
      },
      (fromId, fromName, accept, reject) => {
        setIncomingRequest({ fromId, fromName, accept, reject });
      },
      (statuses) => setWanStatuses(statuses),
      (deviceId, online) => {
        setWanStatuses((prev) => ({ ...prev, [deviceId]: online }));
      },
    );
  };

  const changeLanOnly = (enabled: boolean) => {
    lanOnlyRef.current = enabled;
    setLanOnly(enabled);
    saveLanOnly(localStorage, enabled);
    if (enabled) {
      signalingAttempt.current++;
      wanClientRef.current?.disconnect();
      setWanConnected(false);
      setWanStatuses({});
      setServerError('');
      setIncomingRequest(null);
    } else if (rememberHome && signalingUrl) {
      void connectWanSignaling(device);
    }
  };

  const drawFrame = (bmp: ImageBitmap) => {
    frameCounterRef.current += 1;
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

  const drawVideoFrame = (frame: VideoFrame) => {
    frameCounterRef.current += 1;
    const canvas = canvasRef.current;
    if (!canvas) {
      frame.close();
      return;
    }
    if (canvas.width !== frame.displayWidth || canvas.height !== frame.displayHeight) {
      canvas.width = frame.displayWidth;
      canvas.height = frame.displayHeight;
    }
    const ctx = canvas.getContext('2d');
    ctx?.drawImage(frame, 0, 0);
    frame.close();
  };

  const attemptSessionReconnect = async (pc: SavedPc) => {
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      if (manualCloseRef.current) return;
      setStatusText(`연결이 끊어져 자동 재연결 중... (${attempt}/3)`);
      await new Promise((r) => setTimeout(r, 2500));
      if (manualCloseRef.current) return;
      try {
        await handleOneClickConnect(pc, true);
        return;
      } catch {
        // retry
      }
    }
    setStatusText('자동 재연결에 실패했습니다.');
  };

  const makeViewerCallbacks = () => ({
    onFrame: drawFrame,
    onVideoFrame: drawVideoFrame,
    onStatus: (s: string) => setStatusText(s),
    onError: (err: string) => setErrorText(err),
    onClipboardSync: (text: string) => {
      if (text && text !== lastRemoteClipRef.current) {
        lastRemoteClipRef.current = text;
        void invoke('set_clipboard', { text }).catch(() => {});
      }
    },
    onFileSaved: (name: string) => {
      setViewerNotice(`전송 완료: ${name} (상대방 다운로드 폴더)`);
      window.setTimeout(() => setViewerNotice(''), 3500);
    },
    onDirList: (path: string, parent: string | undefined, entries: RemoteFileEntry[]) => {
      setRemotePath(path);
      setRemoteParent(parent);
      setRemoteEntries(entries);
    },
    onDownloadStart: (transferId: string, name: string, totalSize: number) => {
      downloadsRef.current[transferId] = { name, totalSize, receivedBytes: 0, started: false };
      setViewerNotice(`다운로드 시작: ${name}`);
    },
    onDownloadData: (transferId: string, dataBase64: string) => {
      const meta = downloadsRef.current[transferId];
      if (!meta) return;
      const append = meta.started;
      meta.started = true;
      meta.receivedBytes += Math.floor((dataBase64.length * 3) / 4);
      const pct = meta.totalSize > 0 ? Math.min(99, Math.round((meta.receivedBytes / meta.totalSize) * 100)) : 0;
      setViewerNotice(`다운로드 중: ${meta.name} (${pct}%)`);
      downloadQueueRef.current = downloadQueueRef.current.then(async () => {
        await invoke('save_download_chunk', { name: meta.name, dataBase64, append });
      });
    },
    onDownloadEnd: (transferId: string) => {
      const meta = downloadsRef.current[transferId];
      if (!meta) return;
      downloadQueueRef.current = downloadQueueRef.current.then(() => {
        setViewerNotice(`다운로드 완료: ${meta.name} (내 다운로드 폴더)`);
        delete downloadsRef.current[transferId];
        window.setTimeout(() => setViewerNotice(''), 3500);
      });
    },
    onDownloadErr: (message: string) => {
      setViewerNotice(`다운로드 오류: ${message}`);
    },
    onMonitorChanged: (index: number) => {
      setSelectedMonitor(index);
    },
    onPong: (ts?: number) => {
      if (typeof ts === 'number') {
        setLatencyMs(Math.max(1, Date.now() - ts));
      }
    },
    onDisconnected: () => {
      setSession(null);
      const targetPc = activeTargetPcRef.current;
      if (!manualCloseRef.current && targetPc) {
        void attemptSessionReconnect(targetPc);
      } else {
        setStatusText('연결이 종료되었습니다.');
      }
    },
  });

  const handleLanConnect = async (peer: PeerInfo, trustToken?: string, silentRetry = false) => {
    if (!device) return;
    if (!trustToken && !lanPinInput.trim()) {
      setErrorText('상대방 PIN을 입력하세요.');
      return;
    }
    manualCloseRef.current = false;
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
        makeViewerCallbacks(),
      );
      await saveOrUpdatePc(active, peer.ip, peer.port);
      const primaryIdx = active.monitors.find((m) => m.isPrimary)?.index ?? 0;
      setSelectedMonitor(primaryIdx);
      setSession(active);
      setStatusText(`LAN 직접 연결됨 (${peer.ip}:${peer.port})`);
      setSelectedLanPeer(null);
      setLanPinInput('');
    } catch (e) {
      if (silentRetry) throw e;
      setErrorText(e instanceof Error ? e.message : String(e));
      setStatusText('');
    }
  };

  const handleWanConnect = async (targetId?: string, trustToken?: string, silentRetry = false) => {
    if (!wanClientRef.current) return;
    const id = (targetId ?? targetIdInput).trim();
    if (!id || (!trustToken && !wanPinInput.trim())) {
      setErrorText('상대방 기기 ID와 PIN을 모두 입력하세요.');
      return;
    }
    manualCloseRef.current = false;
    setErrorText('');
    try {
      const active = await wanClientRef.current.connectToPeer(
        id,
        {
          pin: wanPinInput.trim(),
          trustToken,
          rememberDevice,
        },
        makeViewerCallbacks(),
      );
      await saveOrUpdatePc(active);
      const primaryIdx = active.monitors.find((m) => m.isPrimary)?.index ?? 0;
      setSelectedMonitor(primaryIdx);
      setSession(active);
      setStatusText(`WAN(P2P/Relay) 연결됨 (${active.remoteName})`);
    } catch (e) {
      if (silentRetry) throw e;
      setErrorText(e instanceof Error ? e.message : String(e));
      setStatusText('');
    }
  };

  const handleOneClickConnect = async (pc: SavedPc, silentRetry = false) => {
    if (!device) return;
    activeTargetPcRef.current = pc;
    manualCloseRef.current = false;
    setErrorText('');

    const lanMatch = lanPeers.find((p) => p.deviceId === pc.deviceId);
    if (lanMatch) {
      await handleLanConnect(lanMatch, pc.trustToken, silentRetry);
      return;
    }

    if (pc.lastIp && pc.lastPort) {
      try {
        setStatusText(`${pc.nickname || pc.deviceName} 빠른 LAN 연결 시도 중...`);
        const active = await connectLanDirect(
          pc.lastIp,
          pc.lastPort,
          device,
          { trustToken: pc.trustToken, rememberDevice: false },
          makeViewerCallbacks(),
        );
        await saveOrUpdatePc(active, pc.lastIp, pc.lastPort);
        const primaryIdx = active.monitors.find((m) => m.isPrimary)?.index ?? 0;
        setSelectedMonitor(primaryIdx);
        setSession(active);
        setStatusText(`LAN 직접 연결됨 (${pc.lastIp}:${pc.lastPort})`);
        return;
      } catch {
        // Fallback to WAN
      }
    }

    if (wanConnected) {
      await handleWanConnect(pc.deviceId, pc.trustToken, silentRetry);
    } else if (!silentRetry) {
      const name = pc.nickname || pc.deviceName;
      setErrorText(lanOnly
        ? `${name}을(를) 찾지 못했습니다. 같은 네트워크에서 CrossDesk가 실행 중인지 확인해 주세요.`
        : `${name}이(가) 같은 Wi-Fi에서 발견되지 않았습니다. 외부망 시그널링 연결을 확인해 주세요.`);
    } else {
      throw new Error('WAN signaling offline');
    }
  };

  const syncClipboardToRemote = async (silent = false) => {
    if (!session) return;
    try {
      const text = await invoke<string>('get_clipboard');
      if (text && text !== lastRemoteClipRef.current) {
        lastRemoteClipRef.current = text;
        session.sendControl({ type: 'clipboard-set', text });
        if (!silent) {
          setViewerNotice('로컬 클립보드를 원격 기기로 전송했습니다.');
          window.setTimeout(() => setViewerNotice(''), 2500);
        }
      }
    } catch (e) {
      if (!silent) setErrorText(String(e));
    }
  };

  const sendFileInChunks = async (file: File) => {
    if (!session) return;
    const transferId = `up-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    const chunkSize = 96 * 1024;
    session.sendControl({
      type: 'file-chunk-start',
      transferId,
      name: file.name,
      totalSize: file.size,
    });

    let offset = 0;
    while (offset < file.size) {
      const slice = file.slice(offset, offset + chunkSize);
      const buf = await slice.arrayBuffer();
      session.sendControl({
        type: 'file-chunk-data',
        transferId,
        dataBase64: arrayBufferToBase64(buf),
      });
      offset += buf.byteLength;
      const pct = file.size > 0 ? Math.min(100, Math.round((offset / file.size) * 100)) : 100;
      setViewerNotice(`업로드 중: ${file.name} (${pct}%)`);
      await new Promise((r) => setTimeout(r, 4));
    }

    session.sendControl({ type: 'file-chunk-end', transferId });
  };

  const handleDropFiles = async (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setIsDragOver(false);
    if (!session) return;
    const files = Array.from(e.dataTransfer.files);
    for (const file of files) {
      await sendFileInChunks(file);
    }
  };

  const toggleFullscreen = async () => {
    if (!viewerRootRef.current) return;
    if (!document.fullscreenElement) {
      await viewerRootRef.current.requestFullscreen().catch(() => {});
    } else {
      await document.exitFullscreen().catch(() => {});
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
      <div className="viewer-root" ref={viewerRootRef}>
        <header className="viewer-bar">
          <div className="viewer-meta">
            <span className={`badge ${session.mode === 'lan' ? 'badge-lan' : 'badge-wan'}`}>
              {session.mode === 'lan' ? 'LAN 초저지연' : 'WAN P2P/Relay'}
            </span>
            <strong>{session.remoteName}</strong>
            {latencyMs !== null && <span className="latency-pill">{latencyMs}ms</span>}
            <span className="latency-pill">{actualFps} fps</span>
            {viewerNotice && <span className="status-pill">{viewerNotice}</span>}
          </div>
          <div className="viewer-actions">
            {session.monitors.length > 1 && (
              <select
                className="quality-select"
                value={selectedMonitor}
                onChange={(e) => {
                  const idx = Number(e.target.value);
                  setSelectedMonitor(idx);
                  session.sendControl({ type: 'select-monitor', index: idx });
                }}
              >
                {session.monitors.map((m) => (
                  <option key={m.index} value={m.index}>
                    모니터 {m.index + 1} ({m.width}×{m.height})
                  </option>
                ))}
              </select>
            )}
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
                session.sendControl({ type: 'set-quality', ...cfg, fps: fpsPreset });
              }}
            >
              <option value="standard">화질: 표준</option>
              <option value="high">화질: 고화질</option>
              <option value="ultra">화질: 원본</option>
            </select>
            <select
              className="quality-select"
              value={fpsPreset}
              onChange={(e) => {
                const fps = Number(e.target.value) as 15 | 30 | 60;
                setFpsPreset(fps);
                let nextPreset = qualityPreset;
                let cfg =
                  qualityPreset === 'ultra'
                    ? { maxWidth: 3840, quality: 92 }
                    : qualityPreset === 'standard'
                      ? { maxWidth: 1600, quality: 72 }
                      : { maxWidth: 2240, quality: 85 };
                if (fps === 60) {
                  nextPreset = 'standard';
                  setQualityPreset('standard');
                  cfg = { maxWidth: 1440, quality: 70 };
                }
                void nextPreset;
                session.sendControl({ type: 'set-quality', ...cfg, fps });
              }}
            >
              <option value={15}>15 FPS (절약)</option>
              <option value={30}>30 FPS (기본)</option>
              <option value={60}>60 FPS (부드러움)</option>
            </select>
            <select
              className="quality-select"
              value=""
              onChange={(e) => {
                const v = e.target.value;
                if (!v) return;
                const comboMap: Record<string, string[]> = {
                  'alt-tab': ['AltLeft', 'Tab'],
                  'task-mgr': ['ControlLeft', 'ShiftLeft', 'Escape'],
                  'win-lock': ['MetaLeft', 'KeyL'],
                  'ctrl-alt-del': ['ControlLeft', 'AltLeft', 'Delete'],
                };
                if (comboMap[v]) {
                  session.sendControl({ type: 'send-combo', keys: comboMap[v] });
                }
              }}
            >
              <option value="">단축키 전송...</option>
              <option value="alt-tab">Alt + Tab</option>
              <option value="task-mgr">Ctrl + Shift + Esc</option>
              <option value="win-lock">Win + L (잠금)</option>
              <option value="ctrl-alt-del">Ctrl + Alt + Del</option>
            </select>
            <label className="toggle-label">
              <input
                type="checkbox"
                checked={mapCmdToCtrl}
                onChange={(e) => setMapCmdToCtrl(e.target.checked)}
              />
              Cmd↔Ctrl
            </label>
            <label className="toggle-label">
              <input
                type="checkbox"
                checked={mapCapsToHangul}
                onChange={(e) => setMapCapsToHangul(e.target.checked)}
              />
              CapsLock→한/영
            </label>
            <button
              onClick={() => {
                setFileExplorerOpen((prev) => {
                  const next = !prev;
                  if (next) {
                    session.sendControl({ type: 'list-dir', path: remotePath || undefined });
                  }
                  return next;
                });
              }}
            >
              파일 주고받기
            </button>
            <button onClick={() => void syncClipboardToRemote(false)}>클립보드</button>
            <button onClick={toggleFullscreen}>{isFullscreen ? '창 모드' : '전체 화면'}</button>
            <button
              className="btn-danger"
              onClick={() => {
                manualCloseRef.current = true;
                activeTargetPcRef.current = null;
                session.close();
                setSession(null);
              }}
            >
              종료
            </button>
          </div>
        </header>
        <div
          className={`canvas-wrap ${isDragOver ? 'drag-over' : ''}`}
          onDragOver={(e) => {
            e.preventDefault();
            setIsDragOver(true);
          }}
          onDragLeave={() => setIsDragOver(false)}
          onDrop={handleDropFiles}
        >
          {isDragOver && <div className="drop-overlay">여기에 놓으면 상대방 PC로 파일이 전송됩니다</div>}
          {fileExplorerOpen && (
            <div className="file-modal">
              <div className="file-modal-header">
                <strong>원격 파일 탐색기</strong>
                <div className="row-gap">
                  <input
                    ref={fileInputRef}
                    type="file"
                    multiple
                    style={{ display: 'none' }}
                    onChange={async (e) => {
                      const files = Array.from(e.target.files ?? []);
                      for (const f of files) {
                        await sendFileInChunks(f);
                      }
                      e.target.value = '';
                    }}
                  />
                  <button className="btn-primary" onClick={() => fileInputRef.current?.click()}>
                    파일 보내기
                  </button>
                  <button onClick={() => setFileExplorerOpen(false)}>닫기</button>
                </div>
              </div>
              <div className="file-path-bar">
                <span className="mono muted">{remotePath || '불러오는 중...'}</span>
                {remoteParent && (
                  <button
                    onClick={() => session.sendControl({ type: 'list-dir', path: remoteParent })}
                  >
                    상위 폴더
                  </button>
                )}
              </div>
              <ul className="file-list">
                {remoteEntries.map((entry) => {
                  const sep = remotePath.includes('\\') ? '\\' : '/';
                  const fullPath = `${remotePath.replace(/[\\/]+$/, '')}${sep}${entry.name}`;
                  return (
                    <li key={entry.name} className="file-row">
                      <span className="mono">
                        {entry.isDir ? '📁' : '📄'} {entry.name}
                      </span>
                      {entry.isDir ? (
                        <button
                          onClick={() => session.sendControl({ type: 'list-dir', path: fullPath })}
                        >
                          열기
                        </button>
                      ) : (
                        <div className="row-gap">
                          <span className="muted">
                            {entry.size >= 1024 * 1024
                              ? `${(entry.size / (1024 * 1024)).toFixed(1)} MB`
                              : `${Math.max(1, Math.round(entry.size / 1024))} KB`}
                          </span>
                          <button
                            className="btn-primary"
                            onClick={() =>
                              session.sendControl({ type: 'download-file', path: fullPath })
                            }
                          >
                            내 PC로 받기
                          </button>
                        </div>
                      )}
                    </li>
                  );
                })}
              </ul>
            </div>
          )}
          <canvas
            ref={canvasRef}
            tabIndex={0}
            className="remote-canvas"
            onContextMenu={(e) => e.preventDefault()}
            onFocus={() => void syncClipboardToRemote(true)}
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
                mapCapsToHangul,
              });
            }}
            onKeyUp={(e) => {
              e.preventDefault();
              session.sendControl({
                type: 'key-up',
                code: e.code,
                key: e.key,
                mapCmdToCtrl,
                mapCapsToHangul,
              });
              if ((e.metaKey || e.ctrlKey) && (e.code === 'KeyC' || e.code === 'KeyX')) {
                window.setTimeout(() => void syncClipboardToRemote(true), 120);
              }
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
          <button onClick={() => void checkAndApplyUpdate(true)}>업데이트 확인</button>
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
          <div className="card-header-row">
            <h2>등록된 내 PC (원클릭 자동 연결)</h2>
            <div className="row-gap">
              <span className={`badge ${wanConnected ? 'badge-lan' : 'badge-offline'}`}>
                {wanConnected ? '시그널링 연결됨' : '시그널링 오프라인'}
              </span>
              <button onClick={refreshAllStatuses}>새로고침</button>
            </div>
          </div>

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
                    <div className="saved-info">
                      {editingNicknameId === pc.deviceId ? (
                        <div className="row-gap">
                          <input
                            type="text"
                            value={nicknameDraft}
                            placeholder={pc.deviceName}
                            onChange={(e) => setNicknameDraft(e.target.value)}
                          />
                          <button className="btn-primary" onClick={() => void saveNickname(pc.deviceId)}>
                            저장
                          </button>
                          <button onClick={() => setEditingNicknameId(null)}>취소</button>
                        </div>
                      ) : (
                        <div className="row-gap">
                          <strong>{pc.nickname || pc.deviceName}</strong>
                          <span className={`badge ${badgeClass}`}>{badgeLabel}</span>
                        </div>
                      )}
                      <div className="muted mono">
                        {pc.nickname ? `${pc.deviceName} · ` : ''}
                        {pc.os} · {pc.deviceId}
                      </div>
                    </div>
                    <div className="row-gap">
                      <button className="btn-primary" onClick={() => void handleOneClickConnect(pc)}>
                        원클릭 연결
                      </button>
                      {pc.macAddress && (
                        <button onClick={() => void handleWakePc(pc)} title={`MAC: ${pc.macAddress}`}>
                          PC 깨우기
                        </button>
                      )}
                      <button
                        onClick={() => {
                          setEditingNicknameId(pc.deviceId);
                          setNicknameDraft(pc.nickname || pc.deviceName);
                        }}
                      >
                        별명
                      </button>
                      <button onClick={() => void removeSavedPc(pc.deviceId)}>삭제</button>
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
              {device.tailscaleIp && (
                <div>
                  <span className="label">Tailscale IP</span>
                  <span className="mono">
                    {device.tailscaleIp} (ws://{device.tailscaleIp}:8787)
                  </span>
                </div>
              )}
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
                  onChange={(e) => void toggleAutostart(e.target.checked)}
                />
                컴퓨터 켤 때 트레이로 자동 실행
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
                      <strong>{saved?.nickname || peer.deviceName}</strong>
                      <div className="muted mono">
                        {peer.os} · {peer.ip}:{peer.port}
                      </div>
                    </div>
                    <button
                      className="btn-primary"
                      onClick={() =>
                        saved ? void handleLanConnect(peer, saved.trustToken) : setSelectedLanPeer(peer)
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
                <button className="btn-primary" onClick={() => void handleLanConnect(selectedLanPeer)}>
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
          <h2>외부망 연결 (Tailscale 메인 · WebRTC P2P + Relay)</h2>
          <label className="toggle-label">
            <input type="checkbox" checked={lanOnly} onChange={(event) => changeLanOnly(event.target.checked)} />
            내부망(Wi-Fi)만 사용
          </label>
          {lanOnly ? <p>같은 Wi-Fi의 기기에 서버 주소나 토큰 없이 바로 연결합니다.</p> : (
            <>
              <label>
                <input type="checkbox" checked={rememberHome} onChange={(e) => {
                  rememberHomeRef.current = e.target.checked;
                  setRememberHome(e.target.checked);
                  if (!e.target.checked) localStorage.removeItem(AUTO_CONNECT_KEY);
                }} />
                운영체제에 서버 토큰 저장 및 자동 연결
              </label>
              {serverError && <p role="alert">{serverError}</p>}
              <div className="wan-row">
                <input
                  type="text"
                  value={signalingUrl}
                  onChange={(e) => setSignalingUrl(e.target.value)}
                  aria-label="시그널링 서버 주소"
                  placeholder="Tailscale 시그널링 주소 (예: ws://100.x.x.x:8787 또는 wss://...)"
                />
                <input
                  type="text"
                  value={lanSignalingUrl}
                  onChange={(e) => setLanSignalingUrl(e.target.value)}
                  aria-label="내부망 서버 주소"
                  placeholder="같은 Wi-Fi 우선 주소 (선택, 예: ws://192.168.45.99:8787)"
                />
                <input
                  type="password"
                  autoComplete="off"
                  value={serverToken}
                  onChange={(e) => setServerToken(e.target.value)}
                  placeholder="서버 접속 토큰 (64자리)"
                />
                <button onClick={() => void connectWanSignaling(device)}>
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
                  onClick={() => void handleWanConnect()}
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
            </>
          )}
        </section>
      </div>
    </main>
  );
}

export default App;
