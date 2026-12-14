import './style.css';
import { WanSignalingClient } from '../src/network';
import { loadSignalingSettings, normalizeSignalingUrl, saveSignalingAddresses } from '../src/signalingSettings';
import type { ActiveSession } from '../src/types';

const get = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const form = get<HTMLFormElement>('connection');
const address = get<HTMLInputElement>('address');
const tokenInput = get<HTMLInputElement>('token');
const device = get<HTMLInputElement>('device');
const pin = get<HTMLInputElement>('pin');
const viewer = get<HTMLElement>('viewer');
const screen = get<HTMLCanvasElement>('screen');
const status = get<HTMLElement>('status');
const text = get<HTMLInputElement>('remote-text');
const context = screen.getContext('2d');
let client: WanSignalingClient | undefined;
let session: ActiveSession | undefined;
let attempt = 0;
let pointer: { x: number; y: number } | undefined;
address.value = loadSignalingSettings(localStorage).url;
const clientId = localStorage.getItem('crossdesk_android_id') ?? crypto.randomUUID();
localStorage.setItem('crossdesk_android_id', clientId);

function draw(frame: VideoFrame | ImageBitmap, width: number, height: number) {
  if (screen.width !== width || screen.height !== height) {
    screen.width = width;
    screen.height = height;
  }
  context?.drawImage(frame, 0, 0, width, height);
  frame.close();
}

function disconnect(message: string) {
  attempt++;
  session?.close();
  session = undefined;
  client?.disconnect();
  client = undefined;
  form.hidden = false;
  viewer.hidden = true;
  form.querySelector('button')!.disabled = false;
  status.textContent = message;
}

form.addEventListener('submit', async event => {
  event.preventDefault();
  const endpoint = normalizeSignalingUrl(address.value);
  if (!endpoint?.startsWith('wss://')) {
    status.textContent = 'wss://로 시작하는 서버 주소를 입력하세요.';
    return;
  }
  const current = ++attempt;
  form.querySelector('button')!.disabled = true;
  status.textContent = '시그널링 서버에 연결하는 중…';
  try {
    const encode = new TextEncoder();
    const key = await crypto.subtle.importKey('raw', encode.encode(tokenInput.value), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    if (attempt !== current) return;
    client = new WanSignalingClient({
      deviceId: clientId, deviceName: 'CrossDesk Android', os: 'android',
      lanIp: '', hostPort: 0, pin: '', hostRunning: false,
    }, async (nonce, id) => {
      if (!/^[a-f0-9]{64}$/.test(nonce)) throw new Error('잘못된 인증 요청');
      const result = await crypto.subtle.sign('HMAC', key, encode.encode(`crossdesk-v1:${nonce}:${id}`));
      return [...new Uint8Array(result)].map(value => value.toString(16).padStart(2, '0')).join('');
    });
    let started = false;
    const fail = (message: string) => {
      if (attempt === current) disconnect(message);
    };
    client.connect(endpoint, '', null, err => { if (err) fail(err); }, online => {
      if (!online || started || attempt !== current) return;
      started = true;
      saveSignalingAddresses(localStorage, endpoint, '');
      void client!.connectToPeer(device.value.trim(), { pin: pin.value, rememberDevice: false }, {
        onFrame: frame => draw(frame, frame.width, frame.height),
        onVideoFrame: frame => draw(frame, frame.displayWidth, frame.displayHeight),
        onStatus: message => { if (attempt === current) status.textContent = message; },
        onError: fail,
        onDisconnected: () => fail('원격 PC와 연결이 끊어졌습니다.'),
      }).then(active => {
        if (attempt !== current) {
          active.close();
          return;
        }
        session = active;
        form.hidden = true;
        viewer.hidden = false;
        status.textContent = `${active.remoteName} 연결됨`;
      }, error => fail(String(error)));
    }, (_id, _name, _accept, reject) => reject());
  } catch (err) {
    if (attempt === current) disconnect(String(err));
  }
});

function coordinates(event: PointerEvent) {
  const box = screen.getBoundingClientRect();
  const scale = Math.min(box.width / screen.width, box.height / screen.height);
  const width = screen.width * scale;
  const height = screen.height * scale;
  const clamp = (value: number) => Math.max(0, Math.min(1, value));
  return {
    x: clamp((event.clientX - box.left - (box.width - width) / 2) / width),
    y: clamp((event.clientY - box.top - (box.height - height) / 2) / height),
  };
}
screen.addEventListener('pointerdown', event => {
  if (!event.isPrimary) return;
  screen.setPointerCapture(event.pointerId);
  pointer = coordinates(event);
  session?.sendControl({ type: 'mouse-down', button: 'left', ...pointer });
});
screen.addEventListener('pointermove', event => {
  if (!event.isPrimary || !pointer) return;
  pointer = coordinates(event);
  session?.sendControl({ type: 'mouse-move', ...pointer });
});
let lastPoint = { x: .5, y: .5 };
function finishPointer(event: PointerEvent) {
  if (!event.isPrimary || !pointer) return;
  lastPoint = event.type === 'pointerup' ? coordinates(event) : pointer;
  session?.sendControl({ type: 'mouse-up', button: 'left', ...lastPoint });
  pointer = undefined;
}
screen.addEventListener('pointerup', finishPointer);
screen.addEventListener('pointercancel', finishPointer);
get('right').onclick = () => {
  session?.sendControl({ type: 'mouse-down', button: 'right', ...lastPoint });
  session?.sendControl({ type: 'mouse-up', button: 'right', ...lastPoint });
};
get('up').onclick = () => session?.sendControl({ type: 'mouse-wheel', deltaX: 0, deltaY: -120 });
get('down').onclick = () => session?.sendControl({ type: 'mouse-wheel', deltaX: 0, deltaY: 120 });
get('disconnect').onclick = () => disconnect('연결을 종료했습니다.');
get('text-form').onsubmit = event => {
  event.preventDefault();
  if (!session || !text.value) return;
  session.sendControl({ type: 'clipboard-set', text: text.value });
  const modifier = session.remoteOs.toLowerCase().includes('mac') ? 'MetaLeft' : 'ControlLeft';
  session.sendControl({ type: 'send-combo', keys: [modifier, 'KeyV'] });
  text.value = '';
};
window.addEventListener('pagehide', () => disconnect('연결을 종료했습니다.'));
