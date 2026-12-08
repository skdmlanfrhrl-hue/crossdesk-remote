import http from 'node:http';
import { WebSocketServer, WebSocket } from 'ws';

interface RegisteredDevice {
  deviceId: string;
  deviceName: string;
  os: string;
  ws: WebSocket;
}

type SignalMessage =
  | { type: 'register'; deviceId: string; deviceName: string; os: string }
  | { type: 'check-status'; deviceIds: string[] }
  | { type: 'connect-request'; targetId: string; fromId: string; fromName: string; trustToken?: string }
  | { type: 'signal'; targetId: string; fromId: string; payload: unknown }
  | { type: 'wol-relay'; targetId: string; fromId: string; macAddress: string; trustToken?: string }
  | { type: 'relay-open'; targetId: string; fromId: string }
  | { type: 'relay-data'; targetId: string; fromId: string; isBinary: boolean; data: string }
  | { type: 'relay-close'; targetId: string; fromId: string }
  | { type: 'ping' };

const PORT = Number(process.env.PORT ?? 8787);
const devices = new Map<string, RegisteredDevice>();

const server = http.createServer((req, res) => {
  if (req.url === '/' || req.url === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, onlineDevices: devices.size }));
    return;
  }
  res.writeHead(404);
  res.end();
});

const wss = new WebSocketServer({ server });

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

wss.on('connection', (ws) => {
  let currentDeviceId: string | null = null;

  ws.on('message', (raw) => {
    let msg: SignalMessage;
    try {
      msg = JSON.parse(raw.toString()) as SignalMessage;
    } catch {
      sendJson(ws, { type: 'error', message: 'Invalid JSON payload' });
      return;
    }

    if (msg.type === 'ping') {
      sendJson(ws, { type: 'pong' });
      return;
    }

    if (msg.type === 'register') {
      if (!msg.deviceId) {
        sendJson(ws, { type: 'error', message: 'deviceId is required' });
        return;
      }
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
      const statuses: Record<string, boolean> = {};
      for (const id of msg.deviceIds || []) {
        statuses[id] = devices.has(id);
      }
      sendJson(ws, { type: 'status-list', statuses });
      return;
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
    if (currentDeviceId) {
      const existing = devices.get(currentDeviceId);
      if (existing?.ws === ws) {
        devices.delete(currentDeviceId);
        broadcastPresence(currentDeviceId, false, ws);
      }
    }
  });
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`[CrossDesk Signaling] Listening on http://0.0.0.0:${PORT}`);
});
