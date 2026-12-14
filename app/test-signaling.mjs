// Run from signaling-server with node --import tsx --test ../app/test-signaling.mjs
import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { createHmac, randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { WanSignalingClient } from './src/network.ts';
import { AUTO_CONNECT_KEY, loadSignalingSettings, normalizeSignalingUrl, saveLanOnly, saveSignalingAddresses } from './src/signalingSettings.ts';

const publicAddress = 'wss://home.example.com/';
const lanAddress = 'wss://192.0.2.10/';

test('reads saved addresses and auto-connect preference when the app starts again', () => {
  const values = new Map();
  const storage = {
    setItem: (key, value) => values.set(key, value),
    getItem: key => values.get(key) ?? null,
    removeItem: key => values.delete(key),
  };

  assert.deepEqual(loadSignalingSettings(storage), { url: '', lanOnly: true, lanUrl: '', autoConnect: false });
  storage.setItem('crossdesk_signaling_url_v1', 'wss://crossdesk-signaling.onrender.com');
  assert.equal(loadSignalingSettings(storage).url, '');

  saveSignalingAddresses(storage, publicAddress, lanAddress);
  storage.setItem(AUTO_CONNECT_KEY, publicAddress);
  assert.deepEqual(loadSignalingSettings(storage), { url: publicAddress, lanOnly: false, lanUrl: lanAddress, autoConnect: true });
  saveLanOnly(storage, true);
  assert.deepEqual(loadSignalingSettings(storage), { url: publicAddress, lanOnly: true, lanUrl: lanAddress, autoConnect: true });
  saveLanOnly(storage, false);
  saveSignalingAddresses(storage, 'wss://other.example.com/', '');
  assert.deepEqual(loadSignalingSettings(storage), { url: 'wss://other.example.com/', lanOnly: false, lanUrl: '', autoConnect: false });
});

test('signaling addresses exclude credentials and insecure remote WebSockets', () => {
  assert.equal(normalizeSignalingUrl(' wss://HOME.example.com '), publicAddress);
  assert.equal(normalizeSignalingUrl('ws://127.0.0.1:8787'), 'ws://127.0.0.1:8787/');
  assert.equal(normalizeSignalingUrl('ws://home.example.com'), null);
  assert.equal(normalizeSignalingUrl('wss://user:pw@home.example.com'), null);
});

test('LAN failure falls back to DDNS and registers before status lookup', { timeout: 10000 }, async t => {
  const token = randomBytes(32).toString('hex');
  const server = spawn(process.execPath, ['dist/server.js'], {
    env: { ...process.env, SIGNALING_TOKEN: token, BIND_HOST: '127.0.0.1', PORT: '0' },
  });
  t.after(() => server.kill());
  const [log] = await once(server.stdout, 'data');
  const url = log.toString().trim().split(' ').at(-1).replace('http:', 'ws:');
  const calls = [], frames = [], states = [];
  const Native = globalThis.WebSocket;
  globalThis.window = globalThis;
  globalThis.__TAURI_INTERNALS__ = {
    async invoke(command, args) {
      assert.equal(command, 'signaling_proof');
      assert.equal(args.serverUrl, publicAddress);
      return createHmac('sha256', args.token).update('crossdesk-v1:' + args.nonce + ':' + args.deviceId).digest('hex');
    },
  };
  globalThis.WebSocket = class extends Native {
    constructor(address) {
      calls.push(address);
      super(url);
      if (calls.length === 1) this.addEventListener('open', () => { this.onmessage = null; this.close(); });
    }
    send(data) { frames.push(data); super.send(data); }
  };
  const client = new WanSignalingClient({ deviceId: 'test', deviceName: 'test', os: 'windows' });
  t.after(() => {
    client.disconnect();
    globalThis.WebSocket = Native;
    delete globalThis.__TAURI_INTERNALS__;
  });
  const statuses = await new Promise((resolve, reject) => {
    client.connect(publicAddress, lanAddress, token, err => { if (err) reject(Error(err)); }, online => {
      states.push(online);
      if (online) client.requestStatus(['test']);
    }, () => {}, resolve);
  });
  assert.deepEqual(calls, [lanAddress, publicAddress]);
  assert.deepEqual(statuses, {test:true});
  assert.equal(states.at(-1), true);
  assert.equal(frames.some(frame => frame.includes(token)), false);
  assert.deepEqual(frames.map(frame => JSON.parse(frame).type), ['register','check-status']);
});
