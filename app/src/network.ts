import { invoke } from '@tauri-apps/api/core';
import { LatestJpegFrames } from './jpegFrames';
import { normalizeSignalingUrl } from './signalingSettings';
import type { ActiveSession, DeviceInfo, MonitorInfo, RemoteFileEntry } from './types';

const DEFAULT_ICE_SERVERS: RTCIceServer[] = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun1.l.google.com:19302' },
];

export interface ViewerCallbacks {
  onFrame: (bitmap: ImageBitmap) => void;
  onVideoFrame?: (frame: VideoFrame) => void;
  onJpegFrame?: (frame: HTMLImageElement) => void;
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
  onPeerPhase?: (phase: 'approval' | 'connecting' | 'authenticating' | 'relay') => void;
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

class H264StreamDecoder {
  private decoder: VideoDecoder | null = null;
  private gotKeyframe = false;
  private configured = false;
  private failed = false;
  private onFallback: () => void;
  private onFrame: (frame: VideoFrame) => void;

  constructor(onFrame: (frame: VideoFrame) => void, onFallback: () => void) {
    this.onFrame = onFrame;
    this.onFallback = onFallback;
  }

  feed(packet: Uint8Array) {
    if (this.failed || typeof VideoDecoder === 'undefined' || packet.length <= 5) {
      return;
    }
    const isKey = packet[0] === 0x01;
    if (!this.gotKeyframe && !isKey) {
      return;
    }
    if (isKey) {
      this.gotKeyframe = true;
    }

    if (!this.decoder) {
      try {
        this.decoder = new VideoDecoder({
          output: (frame) => this.onFrame(frame),
          error: () => {
            this.failed = true;
            this.close();
            this.onFallback();
          },
        });
        this.decoder.configure({
          codec: 'avc1.42001f',
          optimizeForLatency: true,
        });
        this.configured = true;
      } catch {
        this.failed = true;
        this.onFallback();
        return;
      }
    }

    if (this.configured && this.decoder.state === 'configured') {
      try {
        const nalData = packet.subarray(5);
        const chunk = new EncodedVideoChunk({
          type: isKey ? 'key' : 'delta',
          timestamp: Math.round(performance.now() * 1000),
          data: nalData,
        });
        this.decoder.decode(chunk);
      } catch {
        this.failed = true;
        this.close();
        this.onFallback();
      }
    }
  }

  close() {
    if (this.decoder) {
      try {
        if (this.decoder.state !== 'closed') {
          this.decoder.close();
        }
      } catch {
        // ignore
      }
      this.decoder = null;
    }
    this.configured = false;
    this.gotKeyframe = false;
  }
}

function handleIncomingPayload(
  data: unknown,
  callbacks: ViewerCallbacks,
  onAuthOk: (meta: AuthMeta) => void,
  h264Decoder?: H264StreamDecoder,
) {
  if (data instanceof Blob) {
    data
      .arrayBuffer()
      .then((buf) => handleIncomingPayload(buf, callbacks, onAuthOk, h264Decoder))
      .catch(() => {});
    return;
  }
  if (data instanceof ArrayBuffer) {
    const bytes = new Uint8Array(data);
    if (bytes.length > 5 && (bytes[0] === 0x01 || bytes[0] === 0x02) && h264Decoder) {
      h264Decoder.feed(bytes);
      return;
    }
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
  signal?: AbortSignal;
}

export interface LanSocket {
  binaryType: BinaryType;
  readonly readyState: number;
  onopen: ((event: Event) => void) | null;
  onmessage: ((event: MessageEvent) => void) | null;
  onerror: ((event: Event) => void) | null;
  onclose: ((event: Event) => void) | null;
  send(data: string): void;
  close(): void;
}

export class LanAuthenticationError extends Error {}

export function connectLanDirect(
  ip: string,
  port: number,
  localDevice: DeviceInfo,
  options: ConnectOptions & { expectedDeviceId?: string; socketFactory?: () => LanSocket },
  callbacks: ViewerCallbacks,
): Promise<ActiveSession> {
  return new Promise((resolve, reject) => {
    if (options.signal?.aborted) {
      reject(options.signal.reason);
      return;
    }
    const ws = options.socketFactory ? options.socketFactory() : new WebSocket(`ws://${ip}:${port}`);
    ws.binaryType = 'arraybuffer';
    let authenticated = false;
    let closed = false;
    const jpegFrames = callbacks.onJpegFrame ? new LatestJpegFrames(callbacks.onJpegFrame) : null;
    const h264Decoder = new H264StreamDecoder(
      (frame) => callbacks.onVideoFrame?.(frame),
      () => sendControl({ type: 'set-codec', codec: 'jpeg' }),
    );

    function sendControl(payload: Record<string, unknown>) {
      if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(payload));
    }

    function close() {
      if (closed) return;
      closed = true;
      options.signal?.removeEventListener('abort', abort);
      ws.onopen = ws.onmessage = ws.onerror = ws.onclose = null;
      h264Decoder.close();
      jpegFrames?.close();
      ws.close();
    }

    function fail(error: Error) {
      if (closed) return;
      close();
      if (authenticated) callbacks.onDisconnected();
      else reject(error);
    }

    function abort() {
      fail(new Error('연결 요청을 취소했습니다.'));
    }

    options.signal?.addEventListener('abort', abort, { once: true });
    ws.onopen = () => {
      callbacks.onStatus('LAN 직접 인증 중...');
      sendControl({
        type: 'auth',
        pin: options.pin ?? '',
        clientName: localDevice.deviceName,
        clientDeviceId: localDevice.deviceId,
        trustToken: options.trustToken,
        rememberDevice: options.rememberDevice ?? true,
        isLocalBridge: false,
        supportsH264: !jpegFrames && typeof VideoDecoder !== 'undefined',
      });
    };

    ws.onmessage = (ev) => {
      if (closed) return;
      if (jpegFrames && (ev.data instanceof ArrayBuffer || ev.data instanceof Blob)) {
        if (authenticated) jpegFrames.push(ev.data);
        return;
      }
      handleIncomingPayload(
        ev.data,
        {
          ...callbacks,
          onError: error => {
            if (options.socketFactory) fail(new LanAuthenticationError(error));
            else callbacks.onError(error);
          },
        },
        (meta) => {
          if (authenticated) return;
          if (options.expectedDeviceId && meta.deviceId !== options.expectedDeviceId) {
            fail(new Error('내부망에서 선택한 PC 정보가 일치하지 않습니다.'));
            return;
          }
          authenticated = true;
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
            sendControl,
            close,
          });
        },
        h264Decoder,
      );
    };

    ws.onerror = () => fail(new Error('내부망 PC에 연결할 수 없습니다.'));
    ws.onclose = () => fail(new Error('내부망 연결이 종료되었습니다.'));
  });
}

function bufToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

function base64ToBuf(base64: string): ArrayBuffer {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes.buffer;
}

export class WanSignalingClient {
  private socket: WebSocket | null = null;
  private registered = false;
  private get ws() { return this.registered ? this.socket : null; }

  updateDevice(info: DeviceInfo) {
    this.deviceInfo = info;
  }
  private hostPc: RTCPeerConnection | null = null;
  private hostPendingCandidates: RTCIceCandidateInit[] = [];
  private localBridgeWs: WebSocket | null = null;
  private relayBridgeWs: WebSocket | null = null;
  private relayPendingFromRemote: (string | ArrayBuffer)[] = [];
  private deviceInfo: DeviceInfo;
  private pingTimer: number | null = null;
  private reconnectTimer: number | null = null;
  private manualDisconnect = false;

  constructor(deviceInfo: DeviceInfo, private readonly viewerProof?: (nonce: string, deviceId: string) => Promise<string>) {
    this.deviceInfo = deviceInfo;
  }

  connect(
    signalingUrl: string,
    lanUrl: string,
    token: string | null,
    onError: (text: string) => void,
    onStateChange: (connected: boolean) => void,
    onIncomingRequest: (fromId: string, fromName: string, accept: () => void, reject: () => void) => void,
    onStatusList?: (statuses: Record<string, boolean>) => void,
    onPresence?: (deviceId: string, online: boolean) => void,
  ) {
    this.disconnect();
    this.manualDisconnect = false;
    onStateChange(false);
    if (token && !/^[0-9a-f]{64}$/.test(token)) {
      onError('서버에서 발급한 64자리 접속 토큰을 입력하세요.');
      return;
    }
    const publicAddress = normalizeSignalingUrl(signalingUrl);
    const localAddress = lanUrl ? normalizeSignalingUrl(lanUrl) : '';
    if (!publicAddress || localAddress === null) {
      onError('올바른 시그널링 서버 주소(ws://100.x.x.x:8787 또는 wss://...)를 입력하세요.');
      return;
    }
    const addresses = localAddress && localAddress !== publicAddress
      ? [localAddress, publicAddress]
      : [publicAddress];
    let index = 0;
    const attempt = () => {
      let ws: WebSocket;
      try {
        ws = new WebSocket(addresses[index]);
      } catch (err) {
        onError(`시그널링 연결 실패: ${err instanceof Error ? err.message : '올바른 서버 주소를 확인하세요.'}`);
        return;
      }
      this.socket = ws;
      let challenged = false;
      let sent = false;
      const timeout = window.setTimeout(() => ws.close(), index === 0 && addresses.length > 1 ? 3000 : 8000);

      const registered = () => {
        window.clearTimeout(timeout);
        this.registered = true;
        onError('');
        onStateChange(true);

        if (this.pingTimer !== null) window.clearInterval(this.pingTimer);
        this.pingTimer = window.setInterval(() => {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ type: 'ping' }));
          }
        }, 30000);
      };

      ws.onmessage = async (ev) => {
        if (this.socket !== ws) return;
        let msg;
        try { msg = JSON.parse(ev.data); } catch { ws.close(); return; }
        if (!msg) return;
        if (!this.registered) {
          if (!challenged && msg.type === 'challenge') {
            challenged = true;
            const { deviceId, deviceName, os } = this.deviceInfo;
            try {
              const proof = this.viewerProof
                ? await this.viewerProof(msg.nonce, deviceId)
                : token === ''
                  ? ''
                  : await invoke<string>('signaling_proof', { token, nonce: msg.nonce, deviceId, serverUrl: publicAddress });
              if (this.socket !== ws || ws.readyState !== WebSocket.OPEN) return;
              ws.send(JSON.stringify(proof ? { type: 'register', deviceId, deviceName, os, proof } : { type: 'register', deviceId, deviceName, os }));
              sent = true;
            } catch {
              ws.close(4003, 'Signing failed');
            }
          } else if (sent && msg.type === 'registered' && msg.deviceId === this.deviceInfo.deviceId) {
            registered();
          } else ws.close();
          return;
        }
        if (this.viewerProof) {
          if (msg.type === 'status-list' && msg.statuses) {
            onStatusList?.(msg.statuses as Record<string, boolean>);
          } else if (msg.type === 'presence' && msg.deviceId) {
            onPresence?.(msg.deviceId as string, Boolean(msg.online));
          } else if (msg.type === 'connect-request') {
            ws.send(JSON.stringify({
              type: 'signal',
              targetId: msg.fromId,
              fromId: this.deviceInfo.deviceId,
              payload: { kind: 'rejected' },
            }));
          }
          return;
        }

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
        } else if (msg.type === 'signal' && msg.payload?.candidate) {
          if (this.hostPc && this.hostPc.remoteDescription) {
            await this.hostPc.addIceCandidate(msg.payload.candidate).catch(() => {});
          } else {
            this.hostPendingCandidates.push(msg.payload.candidate);
          }
        } else if (msg.type === 'relay-open' && msg.fromId) {
          this.handleHostRelayOpen(msg.fromId as string);
        } else if (msg.type === 'relay-data') {
          const data = msg.isBinary ? base64ToBuf(msg.data) : msg.data;
          if (this.relayBridgeWs?.readyState === WebSocket.OPEN) {
            this.relayBridgeWs.send(data);
          } else if (this.relayBridgeWs?.readyState === WebSocket.CONNECTING) {
            this.relayPendingFromRemote.push(data);
          }
        } else if (msg.type === 'relay-close') {
          this.relayBridgeWs?.close();
          this.relayBridgeWs = null;
        } else if (msg.type === 'wol-relay' && msg.macAddress) {
          await invoke('send_wol', { macAddress: msg.macAddress }).catch(() => {});
        } else if (msg.type === 'status-list' && msg.statuses && onStatusList) {
          onStatusList(msg.statuses as Record<string, boolean>);
        } else if (msg.type === 'presence' && msg.deviceId && onPresence) {
          onPresence(msg.deviceId as string, Boolean(msg.online));
        }
      };

      ws.onclose = (event) => {
        window.clearTimeout(timeout);
        if (ws !== this.socket) return;
        const online = this.registered;
        this.registered = false;
        this.socket = null;
        if (this.pingTimer !== null) window.clearInterval(this.pingTimer);
        this.pingTimer = null;
        onStateChange(false);
        if (this.manualDisconnect) return;
        if (event.code === 4003) {
          onError('시그널링 인증에 실패했습니다. 접속 토큰을 확인하세요.');
          return;
        }
        const next = !online && index + 1 < addresses.length;
        index = next ? index + 1 : 0;
        if (!next) onError(event.code === 4009 ? '동일 기기가 이미 연결되어 있습니다.' : '서버에 다시 연결하는 중입니다.');
        this.reconnectTimer = window.setTimeout(() => {
          this.reconnectTimer = null;
          if (!this.manualDisconnect) attempt();
        }, next ? 0 : event.code === 1013 ? 60000 : 5000);
      };
    };
    attempt();
  }

  private handleHostRelayOpen(remoteId: string) {
    this.relayBridgeWs?.close();
    this.relayPendingFromRemote = [];
    const bridge = new WebSocket(`ws://127.0.0.1:${this.deviceInfo.hostPort}`);
    bridge.binaryType = 'arraybuffer';
    this.relayBridgeWs = bridge;

    bridge.onopen = () => {
      while (this.relayPendingFromRemote.length > 0) {
        const item = this.relayPendingFromRemote.shift();
        if (item !== undefined) bridge.send(item);
      }
    };

    bridge.onmessage = (bEv) => {
      if (this.ws?.readyState !== WebSocket.OPEN) return;
      const isBinary = bEv.data instanceof ArrayBuffer;
      const data = isBinary ? bufToBase64(bEv.data) : String(bEv.data);
      this.ws.send(
        JSON.stringify({
          type: 'relay-data',
          targetId: remoteId,
          fromId: this.deviceInfo.deviceId,
          isBinary,
          data,
        }),
      );
    };

    bridge.onclose = () => {
      if (this.ws?.readyState === WebSocket.OPEN) {
        this.ws.send(
          JSON.stringify({
            type: 'relay-close',
            targetId: remoteId,
            fromId: this.deviceInfo.deviceId,
          }),
        );
      }
    };
  }

  private async handleHostOffer(remoteId: string, offer: RTCSessionDescriptionInit) {
    this.hostPc?.close();
    this.localBridgeWs?.close();
    this.hostPendingCandidates = [];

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
    for (const c of this.hostPendingCandidates) {
      await pc.addIceCandidate(c).catch(() => {});
    }
    this.hostPendingCandidates = [];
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
      if (options.signal?.aborted) {
        reject(options.signal.reason);
        return;
      }
      const ws = this.ws;
      if (!ws || ws.readyState !== WebSocket.OPEN) {
        reject(new Error('시그널링 서버에 먼저 연결하세요.'));
        return;
      }

      const pc = new RTCPeerConnection({ iceServers: DEFAULT_ICE_SERVERS });
      const dc = pc.createDataChannel('remote', { ordered: true });
      dc.binaryType = 'arraybuffer';
      let settled = false;
      let closed = false;
      let usingRelay = false;
      let peerAccepted = false;
      let p2pTimeout: number | null = null;
      let relayTimeout: number | null = null;
      const pendingCandidates: RTCIceCandidateInit[] = [];
      const jpegFrames = callbacks.onJpegFrame ? new LatestJpegFrames(callbacks.onJpegFrame) : null;
      const supportsH264 = !jpegFrames && typeof VideoDecoder !== 'undefined';
      const h264Decoder = new H264StreamDecoder(
        (frame) => callbacks.onVideoFrame?.(frame),
        () => {
          if (usingRelay && ws.readyState === WebSocket.OPEN) {
            ws.send(
              JSON.stringify({
                type: 'relay-data',
                targetId,
                fromId: this.deviceInfo.deviceId,
                isBinary: false,
                data: JSON.stringify({ type: 'set-codec', codec: 'jpeg' }),
              }),
            );
          } else if (dc.readyState === 'open') {
            dc.send(JSON.stringify({ type: 'set-codec', codec: 'jpeg' }));
          }
        },
      );

      const handlePeerPayload = (data: unknown, onAuthOk: (meta: AuthMeta) => void) => {
        if (closed) return;
        if (jpegFrames && (data instanceof ArrayBuffer || data instanceof Blob)) {
          jpegFrames.push(data);
          return;
        }
        handleIncomingPayload(data, callbacks, onAuthOk, h264Decoder);
      };

      const switchToRelay = () => {
        if (settled || closed || usingRelay) return;
        usingRelay = true;
        if (p2pTimeout !== null) {
          window.clearTimeout(p2pTimeout);
          p2pTimeout = null;
        }
        dc.close();
        pc.close();
        callbacks.onPeerPhase?.('relay');
        callbacks.onStatus('P2P 차단 환경 감지 — 릴레이 서버 경유 연결 중...');
        relayTimeout = window.setTimeout(() => {
          if (!settled) {
            fail(
              new Error(
                '릴레이 서버 응답 시간이 초과되었습니다. 양쪽 PC가 모두 최신 버전(v0.3.3+)인지 확인해 주세요.',
              ),
            );
          }
        }, 12000);
        ws.send(
          JSON.stringify({
            type: 'relay-open',
            targetId,
            fromId: this.deviceInfo.deviceId,
          }),
        );
        ws.send(
          JSON.stringify({
            type: 'relay-data',
            targetId,
            fromId: this.deviceInfo.deviceId,
            isBinary: false,
            data: JSON.stringify({
              type: 'auth',
              pin: options.pin ?? '',
              clientName: this.deviceInfo.deviceName,
              clientDeviceId: this.deviceInfo.deviceId,
              trustToken: options.trustToken,
              rememberDevice: options.rememberDevice ?? true,
              isLocalBridge: false,
              supportsH264,
            }),
          }),
        );
      };

      const onSignalMessage = async (ev: MessageEvent) => {
        try {
          const msg = JSON.parse(ev.data);
          if (msg.type === 'error' && msg.targetId === targetId) {
            fail(new Error(msg.message));
            return;
          }
          if (msg.type === 'relay-data' && msg.fromId === targetId && usingRelay) {
            const payload = msg.isBinary ? base64ToBuf(msg.data) : msg.data;
            handlePeerPayload(
              payload,
              (meta) => {
                if (!settled) {
                  settled = true;
                  if (relayTimeout !== null) {
                    window.clearTimeout(relayTimeout);
                    relayTimeout = null;
                  }
                  const sendRelayControl = (ctrl: Record<string, unknown>) => {
                    if (ws.readyState === WebSocket.OPEN) {
                      ws.send(
                        JSON.stringify({
                          type: 'relay-data',
                          targetId,
                          fromId: this.deviceInfo.deviceId,
                          isBinary: false,
                          data: JSON.stringify(ctrl),
                        }),
                      );
                    }
                  };
                  // Use lighter stream preset over relay to avoid saturating free server bandwidth
                  sendRelayControl({ type: 'set-quality', maxWidth: 1280, quality: 60, fps: 12 });
                  resolve({
                    mode: 'wan',
                    transport: 'relay',
                    remoteDeviceId: meta.deviceId,
                    remoteName: meta.deviceName,
                    remoteOs: meta.os,
                    width: meta.width,
                    height: meta.height,
                    monitors: meta.monitors,
                    macAddress: meta.macAddress,
                    issuedTrustToken: meta.issuedTrustToken,
                    sendControl: sendRelayControl,
                    close: () => {
                      closePeer();
                    },
                  });
                }
              },
            );
            return;
          }
          if (msg.type === 'relay-close' && msg.fromId === targetId && usingRelay) {
            fail(new Error('원격 PC가 릴레이 연결을 종료했습니다.'));
            return;
          }
          if (msg.type !== 'signal' || msg.fromId !== targetId) return;

          if (msg.payload?.kind === 'rejected') {
            fail(new Error('상대방이 연결을 거절했습니다.'));
          } else if (msg.payload?.kind === 'accepted') {
            if (closed || usingRelay || settled || peerAccepted) return;
            peerAccepted = true;
            callbacks.onPeerPhase?.('connecting');
            callbacks.onStatus('WebRTC P2P 협상 중...');
            if (p2pTimeout === null) {
              p2pTimeout = window.setTimeout(() => switchToRelay(), 8000);
            }
            const offer = await pc.createOffer();
            await pc.setLocalDescription(offer);
            if (closed || usingRelay || ws.readyState !== WebSocket.OPEN) return;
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
            for (const c of pendingCandidates) {
              await pc.addIceCandidate(c).catch(() => {});
            }
            pendingCandidates.length = 0;
          } else if (msg.payload?.candidate) {
            if (pc.remoteDescription) {
              await pc.addIceCandidate(msg.payload.candidate).catch(() => {});
            } else {
              pendingCandidates.push(msg.payload.candidate);
            }
          }
        } catch (error) {
          if (!closed && !usingRelay) {
            if (!settled && ws.readyState === WebSocket.OPEN) switchToRelay();
            else fail(error instanceof Error ? error : new Error(String(error)));
          }
        }
      };

      const cleanup = () => {
        if (p2pTimeout !== null) {
          window.clearTimeout(p2pTimeout);
          p2pTimeout = null;
        }
        if (relayTimeout !== null) {
          window.clearTimeout(relayTimeout);
          relayTimeout = null;
        }
        ws.removeEventListener('message', onSignalMessage);
      };

      const closePeer = () => {
        if (closed) return;
        closed = true;
        cleanup();
        ws.removeEventListener('close', onSocketClose);
        options.signal?.removeEventListener('abort', onAbort);
        dc.onclose = null;
        dc.onmessage = null;
        dc.onopen = null;
        pc.onicecandidate = null;
        pc.oniceconnectionstatechange = null;
        dc.close();
        pc.close();
        h264Decoder.close();
        jpegFrames?.close();
        if (usingRelay && ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({
            type: 'relay-close', targetId, fromId: this.deviceInfo.deviceId,
          }));
        }
      };
      const fail = (error: Error) => {
        if (closed) return;
        closePeer();
        if (settled) callbacks.onDisconnected();
        else reject(error);
      };
      const onAbort = () => fail(new Error('연결 요청을 취소했습니다.'));
      const onSocketClose = () => {
        if (!settled || usingRelay) fail(new Error('시그널링 서버와 연결이 끊어졌습니다.'));
      };

      ws.addEventListener('message', onSignalMessage);
      ws.addEventListener('close', onSocketClose);
      options.signal?.addEventListener('abort', onAbort, { once: true });

      pc.oniceconnectionstatechange = () => {
        if (pc.iceConnectionState === 'failed') {
          switchToRelay();
        }
      };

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
        if (closed || usingRelay) return;
        if (p2pTimeout !== null) {
          window.clearTimeout(p2pTimeout);
          p2pTimeout = null;
        }
        callbacks.onStatus('WAN 인증 중...');
        callbacks.onPeerPhase?.('authenticating');
        dc.send(
          JSON.stringify({
            type: 'auth',
            pin: options.pin ?? '',
            clientName: this.deviceInfo.deviceName,
            clientDeviceId: this.deviceInfo.deviceId,
            trustToken: options.trustToken,
            rememberDevice: options.rememberDevice ?? true,
            isLocalBridge: false,
            supportsH264,
          }),
        );
      };

      dc.onmessage = (ev) => {
        handlePeerPayload(
          ev.data,
          (meta) => {
            if (!settled) {
              settled = true;
              resolve({
                mode: 'wan',
                transport: 'p2p',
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
                  closePeer();
                },
              });
            }
          },
        );
      };

      dc.onclose = () => {
        if (usingRelay || closed) return;
        if (!settled && ws.readyState === WebSocket.OPEN && peerAccepted) switchToRelay();
        else if (settled || peerAccepted) fail(new Error('원격 PC와 연결이 끊어졌습니다.'));
      };

      callbacks.onPeerPhase?.('approval');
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
    this.relayBridgeWs?.close();
    this.hostPc?.close();
    this.socket?.close();
    this.registered = false;
    this.localBridgeWs = null;
    this.relayBridgeWs = null;
    this.hostPc = null;
    this.socket = null;
  }
}
