import { WebSocketServer, WebSocket } from 'ws';

interface RegisteredDevice {
  deviceId: string;
  deviceName: string;
  os: string;
  ws: WebSocket;
}

type SignalMessage =
  | { type: 'register'; deviceId: string; deviceName: string; os: string }
  | { type: 'connect-request'; targetId: string; fromId: string; fromName: string }
  | { type: 'signal'; targetId: string; fromId: string; payload: unknown }
  | { type: 'ping' };

const PORT = Number(process.env.PORT ?? 8787);
const wss = new WebSocketServer({ port: PORT });
const devices = new Map<string, RegisteredDevice>();

function sendJson(ws: WebSocket, data: unknown) {
  if (ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(data));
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
      return;
    }

    if (msg.type === 'connect-request' || msg.type === 'signal') {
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
      }
    }
  });
});

console.log(`[CrossDesk Signaling] Listening on ws://0.0.0.0:${PORT}`);
