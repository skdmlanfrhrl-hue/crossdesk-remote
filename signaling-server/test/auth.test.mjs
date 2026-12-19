import { test, before, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { randomBytes, createHmac } from 'node:crypto';
import WebSocket from 'ws';

const token = randomBytes(32).toString('hex');
const env = { ...process.env, PORT: '0', BIND_HOST: '127.0.0.1', SIGNALING_TOKEN: token };
const child = spawn(process.execPath, ['dist/server.js'], { env });
let url;
let ip = 0;
let clients = [];
before(async () => {
  const [log] = await once(child.stdout, 'data', { signal: AbortSignal.timeout(5000) });
  url = log.toString().trim().split(' ').at(-1);
});
after(() => child.kill());
afterEach(async () => {
  await Promise.all(clients.map(({ws, closed}) => { ws.close(); return closed; }));
  clients = [];
  ip++;
});

function open() {
  const ws = new WebSocket(url.replace('http:', 'ws:'), { headers: { 'X-Forwarded-For': '192.0.2.' + ip } });
  const closed = once(ws, 'close').then(([code]) => code);
  const receive = async () => JSON.parse((await once(ws, 'message', {signal: AbortSignal.timeout(3000)}))[0]);
  const send = msg => ws.send(JSON.stringify(msg));
  clients.push({ws, closed});
  return {ws, closed, receive, send};
}
function proof(nonce, id) {
  return createHmac('sha256', token).update('crossdesk-v1:' + nonce + ':' + id).digest('hex');
}
async function connect() {
  const c = open();
  const {type, nonce} = await c.receive();
  assert.equal(type, 'challenge');
  assert.match(nonce, /^[a-f0-9]{64}$/);
  return {...c, nonce};
}
async function register(deviceId = '123-456-789') {
  const c = await connect();
  const reply = c.receive();
  c.send({type:'register', deviceId, proof:proof(c.nonce, deviceId)});
  assert.deepEqual(await reply, {type:'registered', deviceId});
  return c;
}
test('refuses missing or short secrets', () => {
  for (const SIGNALING_TOKEN of ['', 'weak']) {
    const run = spawnSync(process.execPath, ['dist/server.js'], {env:{...env,SIGNALING_TOKEN}, timeout:2000});
    assert.equal(run.status, 1);
    assert.match(run.stderr.toString(), /SIGNALING_TOKEN/);
  }
});
test('health discloses no devices', async () => assert.deepEqual(await (await fetch(url+'/health')).json(), {ok:true}));
test('unique challenges', async () => assert.notEqual((await connect()).nonce, (await connect()).nonce));
for (const type of ['ping','check-status','relay-open','wol-relay']) {
  test('blocks anonymous '+type, async () => {
    const c = await connect();
    c.send({type});
    assert.equal(await c.closed, 1008);
  });
}
test('allows tokenless register without proof', async () => {
  const c = await connect();
  c.send({type:'register', deviceId:'tokenless-a'});
  assert.equal((await c.receive()).type, 'registered');
});
for (const [name,make,code] of [
  ['malformed proof', () => 'bad', 1008],
  ['wrong proof', () => '0'.repeat(64), 4003],
  ['other device', c => proof(c.nonce,'other'), 4003],
  ['replay', async () => proof((await connect()).nonce,'a'), 4003],
]) test(name, async () => {
  const c = await connect();
  c.send({type:'register', deviceId:'a', proof:await make(c)});
  assert.equal(await c.closed, code);
});
test('authenticated ping', async () => {
  const c = await register();
  c.send({type:'ping'});
  assert.equal((await c.receive()).type,'pong');
});
test('status lookup', async () => {
  const c = await register('a');
  c.send({type:'check-status', deviceIds:['a','b']});
  assert.deepEqual((await c.receive()).statuses, {a:true,b:false});
});
test('no duplicate device takeover', async () => {
  await register('a');
  const c = await connect();
  c.send({type:'register',deviceId:'a',proof:proof(c.nonce,'a')});
  assert.equal(await c.closed,4009);
});
test('rejects mismatched sender', async () => {
  const c = await register('a');
  c.send({type:'signal',fromId:'b',targetId:'c'});
  assert.equal(await c.closed,1008);
});
test('authenticated signaling', async () => {
  const a = await register('a');
  const b = await register('b');
  const msg = {type:'signal',fromId:'a',targetId:'b',payload:{kind:'accepted'}};
  a.send(msg);
  assert.deepEqual(await b.receive(),msg);
});
test('per-IP simultaneous connection limit', async () => {
  for(let i=0;i<12;i++) await connect();
  assert.equal(await open().closed,1013);
});
test('per-IP attempt limit', async () => {
  for(let i=0;i<30;i++) {
    const c = await connect();
    c.ws.close();
    await c.closed;
  }
  assert.equal(await open().closed,1013);
});
test('registration timeout', async () => {
  const c = await connect();
  assert.equal(await c.closed,1008);
});
