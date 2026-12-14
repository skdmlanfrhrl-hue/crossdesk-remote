import type { LanSocket } from '../src/network';

type LanBridge = {
  available: () => boolean;
  discover: (id: number, deviceId: string) => void;
  stopDiscovering: (id: number) => void;
  open: (id: number) => void;
  send: (id: number, message: string) => void;
  takeFrame: (id: number) => string | null;
  close: (id: number) => void;
};

type LanEvent = CustomEvent<{ id: number; event: string; payload: string }>;
const bridge = (window as Window & { CrossDeskLan?: LanBridge }).CrossDeskLan;
const eventType = 'crossdesk-lan';
let sequence = 0;

export function localNetworkAvailable() {
  return bridge?.available() ?? false;
}

export function discoverLocalPc(deviceId: string, signal: AbortSignal): Promise<(() => LanSocket) | null> {
  const native = bridge;
  if (!native?.available() || signal.aborted) return Promise.resolve(null);
  return new Promise(resolve => {
    const id = ++sequence;
    const cleanup = () => {
      window.clearTimeout(timeout);
      window.removeEventListener(eventType, result);
      signal.removeEventListener('abort', cancel);
      native.stopDiscovering(id);
    };
    const cancel = () => {
      cleanup();
      native.close(id);
      resolve(null);
    };
    const result = (event: Event) => {
      const { detail } = event as LanEvent;
      if (detail.id !== id) return;
      if (detail.event === 'found') {
        cleanup();
        resolve(() => new AndroidLanSocket(native, id));
      } else if (detail.event === 'not-found') cancel();
    };
    const timeout = window.setTimeout(cancel, 3000);
    window.addEventListener(eventType, result);
    signal.addEventListener('abort', cancel, { once: true });
    native.discover(id, deviceId);
  });
}

class AndroidLanSocket implements LanSocket {
  binaryType: BinaryType = 'arraybuffer';
  readyState: number = WebSocket.CONNECTING;
  onopen: LanSocket['onopen'] = null;
  onmessage: LanSocket['onmessage'] = null;
  onerror: LanSocket['onerror'] = null;
  onclose: LanSocket['onclose'] = null;
  private poll = 0;

  constructor(private readonly native: LanBridge, private readonly id: number) {
    window.addEventListener(eventType, this.receive);
    native.open(id);
  }

  private receive = (event: Event) => {
    const { detail } = event as LanEvent;
    if (detail.id !== this.id) return;
    if (detail.event === 'open') {
      this.readyState = WebSocket.OPEN;
      this.poll = window.setInterval(() => this.takeFrame(), 33);
      this.onopen?.(new Event('open'));
    } else if (detail.event === 'message') {
      this.onmessage?.(new MessageEvent('message', { data: detail.payload }));
    } else if (detail.event === 'close') {
      this.close();
      this.onclose?.(new Event('close'));
    }
  };

  private takeFrame() {
    if (document.hidden || this.readyState !== WebSocket.OPEN) return;
    const frame = this.native.takeFrame(this.id);
    if (!frame) return;
    const raw = atob(frame);
    const output = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i++) output[i] = raw.charCodeAt(i);
    this.onmessage?.(new MessageEvent('message', { data: output.buffer }));
  }

  send(data: string) {
    if (this.readyState === WebSocket.OPEN) this.native.send(this.id, data);
  }

  close() {
    if (this.readyState === WebSocket.CLOSED) return;
    this.readyState = WebSocket.CLOSED;
    window.clearInterval(this.poll);
    window.removeEventListener(eventType, this.receive);
    this.native.close(this.id);
  }
}

export type NearbyPc = { id: string; name: string };

export function browseLocalPcs(onPeer: (peer: NearbyPc) => void, onDone: () => void): (() => void) | null {
  const native = bridge;
  if (!native?.available()) return null;
  const id = ++sequence;
  function stop() {
    window.clearTimeout(timeout);
    window.removeEventListener(eventType, receive);
    native?.stopDiscovering(id);
  }
  function done() {
    stop();
    onDone();
  }
  const receive = (event: Event) => {
    const { detail } = event as LanEvent;
    if (detail.id !== id) return;
    if (detail.event === 'not-found') done();
    if (detail.event !== 'nearby') return;
    try {
      const peer = JSON.parse(detail.payload);
      if (typeof peer.id === 'string' && /^[a-zA-Z0-9_-]{1,80}$/.test(peer.id) &&
          typeof peer.name === 'string') onPeer({ id: peer.id, name: peer.name.trim().slice(0, 100) || peer.id });
    } catch { /* Ignore malformed results. */ }
  };
  const timeout = window.setTimeout(done, 4500);
  window.addEventListener(eventType, receive);
  native.discover(id, '');
  return stop;
}
