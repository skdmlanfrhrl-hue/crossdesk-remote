import { invoke } from '@tauri-apps/api/core';
import type { ActiveSession, DeviceInfo, MonitorInfo, RemoteFileEntry } from './types';

const DEFAULT_ICE_SERVERS: RTCIceServer[] = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun1.l.google.com:19302' },
];

export interface ViewerCallbacks {
  onFrame: (bitmap: ImageBitmap) => void;
  onStatus: (status: string) => void;
  onError: (err: string) => void;
  onDisconnected: () => void;
  onClipboardSync?: (text: string) => void;
  onFileSaved?: (name: string, path: string) => void;
  onDirList?: (path: string, parent: string | undefined, entries: RemoteFileEntry[]) => void;
  onDownloadStart?: (transferId: string, name: string, totalSize: number) => void;
  onDownloadData?: (transferId: string, dataBase64: string) => void;
  onDownloadEnd?: (transferId: string) => void;
  onDownloadErr?: (message: string) => void;
  onMonitorChanged?: (index: number, width: number, height: number) => void;
  onPong?: (ts?: number) => void;
}

interface AuthMeta {
  deviceId: string;
  deviceName: string;
  os: string;
  width: number;
  height: number;
  monitors: MonitorInfo[];
  macAddress?: string;
  issuedTrustToken?: string;
}

function handleIncomingPayload(
  data: unknown,
  callbacks: ViewerCallbacks,
  onAuthOk: (meta: AuthMeta) => void,
) {
  if (data instanceof Blob) {
    createImageBitmap(data)
      .then((bmp) => callbacks.onFrame(bmp))
      .catch(() => {});
    return;
  }
  if (data instanceof ArrayBuffer) {
    const blob = new Blob([data], { type: 'image/jpeg' });
    createImageBitmap(blob)
      .then((bmp) => callbacks.onFrame(bmp))
      .catch(() => {});
    return;
  }
  if (typeof data === 'string') {
    try {
      const msg = JSON.parse(data);
      if (msg.type === 'auth-ok') {
        onAuthOk({
          deviceId: msg.deviceId,
          deviceName: msg.deviceName,
          os: msg.os,
          width: msg.width,
          height: msg.height,
          monitors: msg.monitors ?? [],
          macAddress: msg.macAddress,
          issuedTrustToken: msg.issuedTrustToken,
        });
      } else if (msg.type === 'auth-err') {
        callbacks.onError(msg.reason || 'Authentication failed');
      } else if (msg.type === 'clipboard-sync' && typeof msg.text === 'string') {
        callbacks.onClipboardSync?.(msg.text);
      } else if (msg.type === 'file-saved') {
        callbacks.onFileSaved?.(msg.name, msg.path);
      } else if (msg.type === 'dir-list') {
        callbacks.onDirList?.(msg.path, msg.parent, msg.entries ?? []);
      } else if (msg.type === 'download-chunk-start') {
        callbacks.onDownloadStart?.(msg.transferId, msg.name, msg.totalSize);
      } else if (msg.type === 'download-chunk-data') {
        callbacks.onDownloadData?.(msg.transferId, msg.dataBase64);
      } else if (msg.type === 'download-chunk-end') {
        callbacks.onDownloadEnd?.(msg.transferId);
      } else if (msg.type === 'download-err') {
        callbacks.onDownloadErr?.(msg.message);
      } else if (msg.type === 'monitor-changed') {
        callbacks.onMonitorChanged?.(msg.index, msg.width, msg.height);
      } else if (msg.type === 'pong') {
        callbacks.onPong?.(msg.ts);
      }
    } catch {
      // Ignore malformed control message
    }
  }
}

export interface ConnectOptions {
  pin?: string;
  trustToken?: string;
  rememberDevice?: boolean;
}

export function connectLanDirect(
  ip: string,
  port: number,
  localDevice: DeviceInfo,
  options: ConnectOptions,
  callbacks: ViewerCallbacks,
): Promise<ActiveSession> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://${ip}:${port}`);
    ws.binaryType = 'blob';
    let settled = false;

    ws.onopen = () => {
      callbacks.onStatus('LAN 직접 인증 중...');
      ws.send(
        JSON.stringify({
          type: 'auth',
          pin: options.pin ?? '',
          clientName: localDevice.deviceName,
          clientDeviceId: localDevice.deviceId,
          trustToken: options.trustToken,
          rememberDevice: options.rememberDevice ?? true,
          isLocalBridge: false,
        }),
      );
    };

    ws.onmessage = (ev) => {
      handleIncomingPayload(ev.data, callbacks, (meta) => {
        if (!settled) {
          settled = true;
          resolve({
            mode: 'lan',
            remoteDeviceId: meta.deviceId,
            remoteName: meta.deviceName,
            remoteOs: meta.os,
            width: meta.width,
            height: meta.height,
            monitors: meta.monitors,
            macAddress: meta.macAddress,
            issuedTrustToken: meta.issuedTrustToken,
            sendControl: (payload) => {
              if (ws.readyState === WebSocket.OPEN) {
                ws.send(JSON.stringify(payload));
              }
            },
            close: () => ws.close(),
          });
        }
      });
    };

    ws.onerror = () => {
      if (!settled) {
        settled = true;
        reject(new Error(`LAN 연결 실패 (${ip}:${port})`));
      }
    };

    ws.onclose = () => {
      if (!settled) {
        settled = true;
        reject(new Error('연결이 종료되었습니다.'));
      } else {
        callbacks.onDisconnected();
      }
    };
  });
}

export class WanSignalingClient {
  private ws: WebSocket | null = null;
  private hostPc: RTCPeerConnection | null = null;
  private localBridgeWs: WebSocket | null = null;
  private deviceInfo: DeviceInfo;
  private pingTimer: number | null = null;
  private reconnectTimer: number | null = null;
  private manualDisconnect = false;

  constructor(deviceInfo: DeviceInfo) {
    this.deviceInfo = deviceInfo;
  }

  connect(
    signalingUrl: string,
    onStateChange: (connected: boolean) => void,
    onIncomingRequest: (fromId: string, fromName: string, accept: () => void, reject: () => void) => void,
    onStatusList?: (statuses: Record<string, boolean>) => void,
    onPresence?: (deviceId: string, online: boolean) => void,
  ) {
    this.disconnect();
    this.manualDisconnect = false;
    const ws = new WebSocket(signalingUrl);
    this.ws = ws;

    const scheduleReconnect = () => {
      if (this.manualDisconnect || this.reconnectTimer !== null) return;
      this.reconnectTimer = window.setTimeout(() => {
        this.reconnectTimer = null;
        if (!this.manualDisconnect) {
          this.connect(signalingUrl, onStateChange, onIncomingRequest, onStatusList, onPresence);
        }
      }, 5000);
    };

    ws.onopen = () => {
      ws.send(
        JSON.stringify({
          type: 'register',
          deviceId: this.deviceInfo.deviceId,
          deviceName: this.deviceInfo.deviceName,
          os: this.deviceInfo.os,
        }),
      );
      onStateChange(true);

      if (this.pingTimer !== null) window.clearInterval(this.pingTimer);
      this.pingTimer = window.setInterval(() => {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: 'ping' }));
        }
      }, 30000);
    };

    ws.onmessage = async (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.type === 'connect-request') {
        const accept = () => {
          ws.send(
            JSON.stringify({
              type: 'signal',
              targetId: msg.fromId,
              fromId: this.deviceInfo.deviceId,
              payload: { kind: 'accepted' },
            }),
          );
        };
        const reject = () => {
          ws.send(
            JSON.stringify({
              type: 'signal',
              targetId: msg.fromId,
              fromId: this.deviceInfo.deviceId,
              payload: { kind: 'rejected' },
            }),
          );
        };

        // Auto-accept if the caller provided a valid trustToken
        if (msg.trustToken) {
          const trusted = await invoke<boolean>('verify_trusted_client', {
            deviceId: msg.fromId,
            trustToken: msg.trustToken,
          }).catch(() => false);
          if (trusted) {
            accept();
            return;
          }
        }
        onIncomingRequest(msg.fromId, msg.fromName, accept, reject);
      } else if (msg.type === 'signal' && msg.payload?.sdp?.type === 'offer') {
        await this.handleHostOffer(msg.fromId, msg.payload.sdp);
      } else if (msg.type === 'signal' && msg.payload?.candidate && this.hostPc) {
        await this.hostPc.addIceCandidate(msg.payload.candidate).catch(() => {});
      } else if (msg.type === 'wol-relay' && msg.macAddress) {
        await invoke('send_wol', { macAddress: msg.macAddress }).catch(() => {});
      } else if (msg.type === 'status-list' && msg.statuses && onStatusList) {
        onStatusList(msg.statuses as Record<string, boolean>);
      } else if (msg.type === 'presence' && msg.deviceId && onPresence) {
        onPresence(msg.deviceId as string, Boolean(msg.online));
      }
    };

    ws.onclose = () => {
      if (this.pingTimer !== null) {
        window.clearInterval(this.pingTimer);
        this.pingTimer = null;
      }
      onStateChange(false);
      scheduleReconnect();
    };
    ws.onerror = () => {
      onStateChange(false);
    };
  }

  private async handleHostOffer(remoteId: string, offer: RTCSessionDescriptionInit) {
    this.hostPc?.close();
    this.localBridgeWs?.close();

    const pc = new RTCPeerConnection({ iceServers: DEFAULT_ICE_SERVERS });
    this.hostPc = pc;

    pc.onicecandidate = (ev) => {
      if (ev.candidate && this.ws?.readyState === WebSocket.OPEN) {
        this.ws.send(
          JSON.stringify({
            type: 'signal',
            targetId: remoteId,
            fromId: this.deviceInfo.deviceId,
            payload: { candidate: ev.candidate },
          }),
        );
      }
    };

    pc.ondatachannel = (ev) => {
      const dc = ev.channel;
      dc.binaryType = 'arraybuffer';
      const bridge = new WebSocket(`ws://127.0.0.1:${this.deviceInfo.hostPort}`);
      bridge.binaryType = 'arraybuffer';
      this.localBridgeWs = bridge;

      const pendingFromDc: (string | ArrayBuffer)[] = [];

      bridge.onopen = () => {
        while (pendingFromDc.length > 0) {
          const item = pendingFromDc.shift();
          if (item !== undefined) bridge.send(item);
        }
      };

      bridge.onmessage = (bEv) => {
        if (dc.readyState === 'open') {
          dc.send(bEv.data);
        }
      };

      dc.onmessage = (dEv) => {
        if (bridge.readyState === WebSocket.OPEN) {
          bridge.send(dEv.data);
        } else if (bridge.readyState === WebSocket.CONNECTING) {
          pendingFromDc.push(dEv.data);
        }
      };

      dc.onclose = () => bridge.close();
      bridge.onclose = () => dc.close();
    };

    await pc.setRemoteDescription(offer);
    const answer = await pc.createAnswer();
    await pc.setLocalDescription(answer);

    this.ws?.send(
      JSON.stringify({
        type: 'signal',
        targetId: remoteId,
        fromId: this.deviceInfo.deviceId,
        payload: { sdp: answer },
      }),
    );
  }

  connectToPeer(
    targetId: string,
    options: ConnectOptions,
    callbacks: ViewerCallbacks,
  ): Promise<ActiveSession> {
    return new Promise((resolve, reject) => {
      const ws = this.ws;
      if (!ws || ws.readyState !== WebSocket.OPEN) {
        reject(new Error('시그널링 서버에 먼저 연결하세요.'));
        return;
      }

      const pc = new RTCPeerConnection({ iceServers: DEFAULT_ICE_SERVERS });
      const dc = pc.createDataChannel('remote', { ordered: true });
      dc.binaryType = 'arraybuffer';
      let settled = false;

      const onSignalMessage = async (ev: MessageEvent) => {
        const msg = JSON.parse(ev.data);
        if (msg.type === 'error' && msg.targetId === targetId) {
          cleanup();
          reject(new Error(msg.message));
          return;
        }
        if (msg.type !== 'signal' || msg.fromId !== targetId) return;

        if (msg.payload?.kind === 'rejected') {
          cleanup();
          reject(new Error('상대방이 연결을 거절했습니다.'));
        } else if (msg.payload?.kind === 'accepted') {
          callbacks.onStatus('WebRTC P2P 협상 중...');
          const offer = await pc.createOffer();
          await pc.setLocalDescription(offer);
          ws.send(
            JSON.stringify({
              type: 'signal',
              targetId,
              fromId: this.deviceInfo.deviceId,
              payload: { sdp: offer },
            }),
          );
        } else if (msg.payload?.sdp?.type === 'answer') {
          await pc.setRemoteDescription(msg.payload.sdp);
        } else if (msg.payload?.candidate) {
          await pc.addIceCandidate(msg.payload.candidate).catch(() => {});
        }
      };

      const cleanup = () => {
        ws.removeEventListener('message', onSignalMessage);
      };

      ws.addEventListener('message', onSignalMessage);

      pc.onicecandidate = (ev) => {
        if (ev.candidate && ws.readyState === WebSocket.OPEN) {
          ws.send(
            JSON.stringify({
              type: 'signal',
              targetId,
              fromId: this.deviceInfo.deviceId,
              payload: { candidate: ev.candidate },
            }),
          );
        }
      };

      dc.onopen = () => {
        callbacks.onStatus('WAN 인증 중...');
        dc.send(
          JSON.stringify({
            type: 'auth',
            pin: options.pin ?? '',
            clientName: this.deviceInfo.deviceName,
            clientDeviceId: this.deviceInfo.deviceId,
            trustToken: options.trustToken,
            rememberDevice: options.rememberDevice ?? true,
            isLocalBridge: false,
          }),
        );
      };

      dc.onmessage = (ev) => {
        handleIncomingPayload(ev.data, callbacks, (meta) => {
          if (!settled) {
            settled = true;
            resolve({
              mode: 'wan',
              remoteDeviceId: meta.deviceId,
              remoteName: meta.deviceName,
              remoteOs: meta.os,
              width: meta.width,
              height: meta.height,
              monitors: meta.monitors,
              macAddress: meta.macAddress,
              issuedTrustToken: meta.issuedTrustToken,
              sendControl: (payload) => {
                if (dc.readyState === 'open') {
                  dc.send(JSON.stringify(payload));
                }
              },
              close: () => {
                cleanup();
                dc.close();
                pc.close();
              },
            });
          }
        });
      };

      dc.onclose = () => {
        cleanup();
        if (settled) {
          callbacks.onDisconnected();
        }
      };

      callbacks.onStatus(options.trustToken ? '등록된 기기 자동 연결 중...' : '상대방 승인 대기 중...');
      ws.send(
        JSON.stringify({
          type: 'connect-request',
          targetId,
          fromId: this.deviceInfo.deviceId,
          fromName: this.deviceInfo.deviceName,
          trustToken: options.trustToken,
        }),
      );
    });
  }

  requestStatus(deviceIds: string[]) {
    if (this.ws && this.ws.readyState === WebSocket.OPEN && deviceIds.length > 0) {
      this.ws.send(JSON.stringify({ type: 'check-status', deviceIds }));
    }
  }

  sendWolRelay(targetId: string, macAddress: string, trustToken?: string): boolean {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return false;
    }
    this.ws.send(
      JSON.stringify({
        type: 'wol-relay',
        targetId,
        fromId: this.deviceInfo.deviceId,
        macAddress,
        trustToken,
      }),
    );
    return true;
  }

  disconnect() {
    this.manualDisconnect = true;
    if (this.pingTimer !== null) {
      window.clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
    if (this.reconnectTimer !== null) {
      window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.localBridgeWs?.close();
    this.hostPc?.close();
    this.ws?.close();
    this.localBridgeWs = null;
    this.hostPc = null;
    this.ws = null;
  }
}
