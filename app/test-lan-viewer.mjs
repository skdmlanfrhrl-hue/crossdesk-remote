// Run node --import tsx --test ../app/test-lan-viewer.mjs from signaling-server.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { test } from 'node:test';
import { createRequire } from 'node:module';
const { WebSocketServer } = createRequire(new URL('../signaling-server/package.json', import.meta.url))('ws');
import { connectLanDirect } from './src/network.ts';

const callbacks = {
  onFrame() {}, onStatus() {}, onError() {}, onDisconnected() {},
};
const device = {
  deviceId: 'phone-lan', deviceName: 'Android (LAN)', os: 'android',
  lanIp: '', hostPort: 0, pin: '', hostRunning: false,
};

test('direct LAN session stays on its own socket and closes the session cleanly', {timeout: 5000}, async t => {
  const server = new WebSocketServer({host:'127.0.0.1', port:0});
  t.after(() => server.close());
  await once(server, 'listening');
  const address = 'ws://127.0.0.1:' + server.address().port;
  const received = [];
  server.on('connection', peer => peer.on('message', data => {
    const msg = JSON.parse(data.toString());
    received.push(msg);
    if (msg.type === 'auth') peer.send(JSON.stringify({
      type:'auth-ok', deviceId:'pc', deviceName:'Test PC', os:'windows', width:1920, height:1080,
    }));
    if (msg.type === 'ping') peer.send(JSON.stringify({type:'pong',ts:msg.ts}));
  }));
  let disconnections = 0;
  let gotPong;
  const pong = new Promise(resolve => { gotPong = resolve; });
  const controller = new AbortController();
  const session = await connectLanDirect('', 0, device, {
    expectedDeviceId:'pc', pin:'1234', trustToken:'lan-only-token', signal:controller.signal,
    socketFactory: () => new WebSocket(address),
  }, {
    ...callbacks, onJpegFrame() {}, onPong: gotPong,
    onDisconnected() { disconnections++; },
  });
  assert.equal(session.mode,'lan');
  assert.deepEqual(received[0], {
    type:'auth', pin:'1234', clientName:'Android (LAN)', clientDeviceId:'phone-lan',
    trustToken:'lan-only-token', rememberDevice:true, isLocalBridge:false, supportsH264:false,
  });
  session.sendControl({type:'ping', ts:101});
  assert.equal(await pong,101);
  session.close();
  controller.abort();
  assert.equal(disconnections,0);
});

test('direct LAN rejects a peer that reports a different device ID', {timeout: 5000}, async t => {
  const server = new WebSocketServer({host:'127.0.0.1', port:0});
  t.after(() => server.close());
  await once(server, 'listening');
  const address = 'ws://127.0.0.1:' + server.address().port;
  server.on('connection', peer => peer.on('message', () => peer.send(JSON.stringify({
    type:'auth-ok', deviceId:'other', width:1, height:1,
  }))));
  await assert.rejects(connectLanDirect('', 0, device, {
    expectedDeviceId:'pc', socketFactory: () => new WebSocket(address),
  }, callbacks), /일치하지 않습니다/);
});
