import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { isIP } from 'node:net';
import http from 'node:http';
import { WebSocketServer, WebSocket } from 'ws';

interface RegisteredDevice {
  deviceId: string;
  deviceName: string;
  os: string;
  ws: WebSocket;
}

type SignalMessage =
  | { type: 'register'; deviceId: string; deviceName: string; os: string; proof: string }
  | { type: 'check-status'; deviceIds: string[] }
  | { type: 'connect-request'; targetId: string; fromId: string; fromName: string; trustToken?: string }
  | { type: 'signal'; targetId: string; fromId: string; payload: unknown }
  | { type: 'wol-relay'; targetId: string; fromId: string; macAddress: string; trustToken?: string }
  | { type: 'relay-open'; targetId: string; fromId: string }
  | { type: 'relay-data'; targetId: string; fromId: string; isBinary: boolean; data: string }
  | { type: 'relay-close'; targetId: string; fromId: string }
  | { type: 'ping' };

const host = process.env.BIND_HOST || '127.0.0.1';
const PORT = Number(process.env.PORT ?? 8787);
const token = process.env.SIGNALING_TOKEN ?? '';
if (!/^[a-f0-9]{64}$/.test(token)) throw new Error('SIGNALING_TOKEN must be 32 random bytes in lowercase hex');
const validId = (id: unknown): id is string => typeof id === 'string' && /^[a-zA-Z0-9_-]{1,80}$/.test(id);
const attempts = new Map<string, number>();
setInterval(() => attempts.clear(), 60000).unref();
const devices = new Map<string, RegisteredDevice>();

const server = http.createServer((req, res) => {
  if (req.url === '/' || req.url === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
    return;
  }
  res.writeHead(404);
  res.end();
});

const wss = new WebSocketServer({ server, maxPayload: 8 * 1024 * 1024 });
const active = new Map<WebSocket, string>();
const alive = new Set<WebSocket>();
setInterval(() => {
  for (const ws of active.keys()) {
    if (!alive.delete(ws)) ws.terminate();
    else ws.ping();
  }
}, 30000).unref();

function sendJson(ws: WebSocket, data: unknown) {
  if (ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(data));
  }
}

function broadcastPresence(deviceId: string, online: boolean, excludeWs?: WebSocket) {
  const payload = JSON.stringify({ type: 'presence', deviceId, online });
  for (const peer of devices.values()) {
    if (peer.ws !== excludeWs && peer.ws.readyState === WebSocket.OPEN) {
      peer.ws.send(payload);
    }
  }
}

wss.on('connection', (ws, req) => {
  ws.on('error', () => ws.terminate());
  // Only the local reverse proxy can reach the listener. Caddy replaces this header.
  const forwarded = host === '127.0.0.1' ? req.headers['x-forwarded-for'] : req.socket.remoteAddress;
  const ip = typeof forwarded === 'string' && isIP(forwarded) ? forwarded : 'local';
  const count = attempts.get(ip) ?? 0;
  if (active.size >= 64 || [...active.values()].filter(x => x === ip).length >= 12 ||
      count >= 30 || (!count && attempts.size >= 4096)) {
    ws.close(1013, 'Connection limit');
    return;
  }
  attempts.set(ip, count + 1);
  active.set(ws, ip);
  alive.add(ws);
  ws.on('pong', () => alive.add(ws));
  const nonce = randomBytes(32).toString('hex');
  const deadline = setTimeout(() => ws.close(1008, 'Registration timeout'), 8000);
  sendJson(ws, { type: 'challenge', nonce });
  let currentDeviceId: string | null = null;

  ws.on('message', (raw, binary) => {
    if (ws.readyState !== WebSocket.OPEN) return;
    if (binary || (!currentDeviceId && (!Buffer.isBuffer(raw) || raw.length > 4096))) return ws.close(1008);
    let msg: SignalMessage;
    try {
      msg = JSON.parse(raw.toString()) as SignalMessage;
    } catch {
      sendJson(ws, { type: 'error', message: 'Invalid JSON payload' });
      return;
    }

    if (!msg || typeof msg !== 'object' || (!currentDeviceId && msg.type !== 'register')) {
      return ws.close(1008, 'Registration required');
    }
    if (msg.type === 'ping') {
      sendJson(ws, { type: 'pong' });
      return;
    }

    if (msg.type === 'register') {
      if (currentDeviceId || !validId(msg.deviceId)) return ws.close(1008, 'Invalid registration');
      if (typeof msg.proof === 'string' && msg.proof.length > 0) {
        if (!/^[a-f0-9]{64}$/.test(msg.proof)) return ws.close(1008, 'Invalid registration');
        const expected = createHmac('sha256', token).update(`crossdesk-v1:${nonce}:${msg.deviceId}`).digest();
        if (!timingSafeEqual(expected, Buffer.from(msg.proof, 'hex'))) return ws.close(4003, 'Authentication failed');
      }
      if (devices.has(msg.deviceId)) return ws.close(4009, 'Device already online');
      clearTimeout(deadline);
      currentDeviceId = msg.deviceId;
      devices.set(msg.deviceId, {
        deviceId: msg.deviceId,
        deviceName: msg.deviceName || 'Unknown Device',
        os: msg.os || 'unknown',
        ws,
      });
      sendJson(ws, { type: 'registered', deviceId: msg.deviceId });
      broadcastPresence(msg.deviceId, true, ws);
      return;
    }

    if (msg.type === 'check-status') {
      if (!Array.isArray(msg.deviceIds) || msg.deviceIds.length > 1024 ||
          !msg.deviceIds.every(validId)) return ws.close(1008);
      const statuses: Record<string, boolean> = Object.create(null);
      for (const id of msg.deviceIds || []) {
        statuses[id] = devices.has(id);
      }
      sendJson(ws, { type: 'status-list', statuses });
      return;
    }

    if (!currentDeviceId || msg.fromId !== currentDeviceId || !validId(msg.targetId)) {
      return ws.close(1008, 'Invalid sender or target');
    }
    if (msg.type === 'wol-relay') {
      let relayed = 0;
      for (const [id, peer] of devices.entries()) {
        if (id !== msg.fromId && id !== msg.targetId) {
          sendJson(peer.ws, msg);
          relayed += 1;
        }
      }
      sendJson(ws, { type: 'wol-relayed', count: relayed });
      return;
    }

    if (
      msg.type === 'connect-request' ||
      msg.type === 'signal' ||
      msg.type === 'relay-open' ||
      msg.type === 'relay-data' ||
      msg.type === 'relay-close'
    ) {
      const target = devices.get(msg.targetId);
      if (!target) {
        sendJson(ws, {
          type: 'error',
          targetId: msg.targetId,
          message: `Device ${msg.targetId} is offline or not registered`,
        });
        return;
      }
      sendJson(target.ws, msg);
    }
  });

  ws.on('close', () => {
    clearTimeout(deadline);
    active.delete(ws);
    alive.delete(ws);
    if (currentDeviceId) {
      const existing = devices.get(currentDeviceId);
      if (existing?.ws === ws) {
        devices.delete(currentDeviceId);
        broadcastPresence(currentDeviceId, false, ws);
      }
    }
  });
});

server.listen(PORT, host, () => {
  console.log(`[CrossDesk Signaling] Listening on http://${host}:${(server.address() as import('node:net').AddressInfo).port}`);
});
