// From signaling-server, run npm run build and node --import tsx --test ../app/test-viewer-relay.mjs.
import assert from 'node:assert/strict';
import { createHmac, randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { test } from 'node:test';
import { WanSignalingClient } from './src/network.ts';

class TestDataChannel {
  readyState = 'connecting';
  close() {
    if (this.readyState === 'closed') return;
    this.readyState = 'closed';
    queueMicrotask(() => this.onclose?.());
  }
}
class TestPeerConnection {
  static peer;
  constructor() { TestPeerConnection.peer = this; }
  createDataChannel() { return new TestDataChannel(); }
  async createOffer() { return { type: 'offer', sdp: 'test' }; }
  async setLocalDescription() {}
  close() {}
  failIce() {
    this.iceConnectionState = 'failed';
    this.oniceconnectionstatechange?.();
  }
}

async function nextMessage(socket) {
  const [event] = await once(socket, 'message', { signal: AbortSignal.timeout(3000) });
  return JSON.parse(event.data);
}

test('Android viewer receives PC status and keeps the relay alive after closing the P2P channel', { timeout: 10000 }, async t => {
  globalThis.window = globalThis;
  globalThis.RTCPeerConnection = TestPeerConnection;
  globalThis.VideoDecoder = class {};
  const token = randomBytes(32).toString('hex');
  const proof = (nonce, id) => createHmac('sha256', token).update('crossdesk-v1:' + nonce + ':' + id).digest('hex');
  const server = spawn(process.execPath, ['dist/server.js'], {
    env: { ...process.env, PORT: '0', SIGNALING_TOKEN: token, BIND_HOST: '127.0.0.1' },
  });
  t.after(() => server.kill());
  const [line] = await once(server.stdout, 'data', { signal: AbortSignal.timeout(5000) });
  const address = line.toString().trim().split(' ').at(-1).replace('http:', 'ws:');
  const host = new WebSocket(address);
  t.after(() => host.close());
  const {nonce} = await nextMessage(host);
  host.send(JSON.stringify({type:'register',deviceId:'host',proof:proof(nonce,'host')}));
  assert.equal((await nextMessage(host)).type,'registered');

  const send = msg => host.send(JSON.stringify({ fromId:'host', targetId:'android', ...msg }));
  const messages = [];
  host.addEventListener('message', event => {
    const msg = JSON.parse(event.data);
    if (msg.type === 'connect-request') send({type:'signal', payload:{kind:'accepted'}});
    if (msg.type === 'signal' && msg.payload?.sdp?.type === 'offer') TestPeerConnection.peer.failIce();
    if (msg.type !== 'relay-data') return;
    const data = JSON.parse(msg.data);
    messages.push(data);
    if (data.type === 'auth') {
      send({type:'relay-data', isBinary:false, data:JSON.stringify({
        type:'auth-ok', deviceId:'host', deviceName:'Test PC', os:'windows',
        width:1920, height:1080, issuedTrustToken:'test-trust',
      })});
    }
  });

  const client = new WanSignalingClient({
    deviceId:'android', deviceName:'Android test', os:'android', lanIp:'', hostPort:0, pin:'', hostRunning:false,
  }, async (challenge, id) => proof(challenge, id));
  t.after(() => client.disconnect());
  const statuses = await new Promise((resolve, reject) => {
    client.connect(address, '', null, error => { if (error) reject(new Error(error)); }, online => {
      if (online) client.requestStatus(['host']);
    }, () => {}, resolve);
  });
  assert.deepEqual(statuses, {host:true});
  const phases = [];
  const connection = await client.connectToPeer('host', {pin:'1234', rememberDevice:true}, {
    onError: message => assert.fail(message),
    onDisconnected: () => assert.fail('relay disconnected unexpectedly'),
    onStatus: () => {},
    onFrame: () => {},
    onJpegFrame: () => {},
    onPeerPhase: phase => phases.push(phase),
  });
  assert.deepEqual(phases, ['approval','connecting','relay']);
  assert.equal(connection.transport,'relay');
  assert.equal(connection.issuedTrustToken,'test-trust');
  assert.equal(messages[0].supportsH264, false);
  assert.equal(messages[0].pin,'1234');
  assert.equal(messages[0].rememberDevice,true);
  const control = new Promise(resolve => host.addEventListener('message', event => {
    const msg = JSON.parse(event.data);
    if (msg.type === 'relay-data' && JSON.parse(msg.data).type === 'ping') resolve(JSON.parse(msg.data));
  }));
  connection.sendControl({type:'ping', ts:7});
  assert.deepEqual(await control, {type:'ping', ts:7});
  connection.close();

  const abort = new AbortController();
  const pending = client.connectToPeer('host', {signal: abort.signal}, {
    onError: () => {}, onDisconnected: () => {}, onStatus: () => {}, onFrame: () => {},
  });
  abort.abort();
  await assert.rejects(pending, /취소/);
});
