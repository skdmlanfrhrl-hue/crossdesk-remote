import './style.css';
import { get, setupConnections } from './connections';
import type { ActiveSession } from '../src/types';

type Point = { x: number; y: number };
type SingleGesture = { id: number; start: Point; last: Point; moved: boolean; mode: 'direct' | 'trackpad' | 'pan' };
type TwoFingerGesture = { distance: number; center: Point; zoom: number; mode?: 'zoom' | 'scroll' };

const viewer = get('viewer');
const stage = get('screen-stage');
const screen = get<HTMLCanvasElement>('screen');
const fullscreenActions = get('fullscreen-actions');
const fullscreenButton = get<HTMLButtonElement>('fullscreen');
const zoomIn = get<HTMLButtonElement>('zoom-in');
const zoomOut = get<HTMLButtonElement>('zoom-out');
const panButton = get<HTMLButtonElement>('pan');
const cursor = get('trackpad-cursor');
const keyboard = get('keyboard');
const quality = get<HTMLSelectElement>('quality');
const text = get<HTMLInputElement>('remote-text');
const context = screen.getContext('2d');
const androidDisplay = (window as Window & {
  CrossDeskDisplay?: { setImmersive: (immersive: boolean) => void };
}).CrossDeskDisplay;
const savedQuality = localStorage.getItem('crossdesk_android_quality');
if (savedQuality === 'low' || savedQuality === 'high') quality.value = savedQuality;

function applyQuality() {
  if (!session) return;
  const relay = session.transport === 'relay';
  const preset = quality.value === 'low'
    ? { maxWidth: 1280, quality: 62, fps: 12 }
    : quality.value === 'high'
      ? (relay ? { maxWidth: 2240, quality: 86, fps: 18 } : { maxWidth: 2560, quality: 92, fps: 28 })
      : (relay ? { maxWidth: 1600, quality: 76, fps: 14 } : { maxWidth: 2240, quality: 86, fps: 24 });
  session.sendControl({ type: 'set-quality', ...preset });
}
quality.onchange = () => {
  localStorage.setItem('crossdesk_android_quality', quality.value);
  applyQuality();
};
const pointers = new Map<number, Point>();
const zoomSteps = [1, 1.5, 2, 3];
let session: ActiveSession | undefined;
let lastPoint = { x: .5, y: .5 };
let single: SingleGesture | undefined;
let twoFinger: TwoFingerGesture | undefined;
let leftHeld = false;
let dragLocked = false;
let fullscreen = false;
let panning = false;
let trackpad = false;
let zoom = 1;
let panOffset: Point = { x: 0, y: 0 };
let copyDeadline = 0;

function clamp(value: number, min: number, max: number) {
  return Math.max(min, Math.min(max, value));
}

function draw(frame: VideoFrame | ImageBitmap | HTMLImageElement, width: number, height: number) {
  if (screen.width !== width || screen.height !== height) {
    screen.width = width;
    screen.height = height;
    updatePan();
  }
  try {
    context?.drawImage(frame, 0, 0, width, height);
  } finally {
    if ('close' in frame) frame.close();
  }
}

function imageRect() {
  const box = screen.getBoundingClientRect();
  const scale = Math.min(box.width / screen.width, box.height / screen.height);
  const width = screen.width * scale;
  const height = screen.height * scale;
  return { left: box.left + (box.width - width) / 2, top: box.top + (box.height - height) / 2, width, height };
}

function coordinates(point: Point): Point {
  const rect = imageRect();
  return {
    x: clamp((point.x - rect.left) / Math.max(1, rect.width), 0, 1),
    y: clamp((point.y - rect.top) / Math.max(1, rect.height), 0, 1),
  };
}

function showCursor() {
  cursor.hidden = !trackpad || !session || panning;
  if (cursor.hidden) return;
  const rect = imageRect();
  const stageRect = stage.getBoundingClientRect();
  cursor.style.left = `${rect.left + rect.width * lastPoint.x - stageRect.left}px`;
  cursor.style.top = `${rect.top + rect.height * lastPoint.y - stageRect.top}px`;
}

function updatePan() {
  if (fullscreen) {
    const { clientWidth, clientHeight } = stage;
    const scale = Math.min(clientWidth / screen.width, clientHeight / screen.height) * zoom;
    const limitX = Math.max(0, (screen.width * scale - clientWidth) / 2);
    const limitY = Math.max(0, (screen.height * scale - clientHeight) / 2);
    panOffset.x = clamp(panOffset.x, -limitX, limitX);
    panOffset.y = clamp(panOffset.y, -limitY, limitY);
    screen.style.setProperty('--pan-x', `${panOffset.x}px`);
    screen.style.setProperty('--pan-y', `${panOffset.y}px`);
  }
  showCursor();
}

function setZoom(value: number) {
  zoom = clamp(value, 1, 3);
  screen.style.setProperty('--screen-zoom', String(zoom));
  get('zoom-level').textContent = `${Math.round(zoom * 100)}%`;
  zoomOut.disabled = zoom <= 1;
  zoomIn.disabled = zoom >= 3;
  panButton.disabled = zoom <= 1;
  if (zoom <= 1) {
    panning = false;
    panButton.setAttribute('aria-pressed', 'false');
  }
  updatePan();
}

function showKeyboard(enabled: boolean) {
  keyboard.hidden = !enabled;
  for (const id of ['keyboard-toggle', 'fullscreen-keyboard']) {
    get(id).setAttribute('aria-expanded', String(enabled));
  }
  if (!enabled && document.activeElement === text) text.blur();
}

function setFullscreen(enabled: boolean) {
  if (fullscreen === enabled) return;
  cancelGestures();
  showKeyboard(false);
  fullscreen = enabled;
  viewer.classList.toggle('is-fullscreen', enabled);
  fullscreenActions.hidden = !enabled;
  get('viewer-actions').hidden = enabled;
  panning = false;
  panButton.setAttribute('aria-pressed', 'false');
  panOffset = { x: 0, y: 0 };
  setZoom(1);
  androidDisplay?.setImmersive(enabled);
  if (enabled) get('exit-fullscreen').focus();
  else fullscreenButton.focus();
}

function sendMouse(type: 'mouse-move' | 'mouse-down' | 'mouse-up', point: Point, button = 'left') {
  lastPoint = point;
  session?.sendControl({ type, ...point, ...(type === 'mouse-move' ? {} : { button }) });
  showCursor();
}

function click(button = 'left', point = lastPoint) {
  sendMouse('mouse-down', point, button);
  sendMouse('mouse-up', point, button);
}

function setDrag(enabled: boolean) {
  if (dragLocked === enabled) return;
  dragLocked = enabled;
  if (enabled) {
    leftHeld = true;
    sendMouse('mouse-down', lastPoint);
  } else releaseLeft();
  for (const id of ['drag-lock', 'fullscreen-drag']) {
    get(id).setAttribute('aria-pressed', String(enabled));
  }
}

function releaseLeft() {
  if (!leftHeld) return;
  leftHeld = false;
  sendMouse('mouse-up', lastPoint);
}

function cancelGestures() {
  if (dragLocked) setDrag(false);
  else releaseLeft();
  const ids = [...pointers.keys()];
  pointers.clear();
  single = undefined;
  twoFinger = undefined;
  for (const id of ids) {
    if (stage.hasPointerCapture(id)) stage.releasePointerCapture(id);
  }
}

function toggleTrackpad() {
  cancelGestures();
  panning = false;
  panButton.setAttribute('aria-pressed', 'false');
  trackpad = !trackpad;
  for (const id of ['input-mode', 'fullscreen-mode']) {
    const button = get(id);
    button.setAttribute('aria-pressed', String(trackpad));
    button.textContent = trackpad ? '직접 터치' : '트랙패드';
  }
  for (const id of ['drag-lock', 'fullscreen-drag']) get(id).hidden = !trackpad;
  showCursor();
}

function pair() {
  const [a, b] = pointers.values();
  return { distance: Math.hypot(b.x - a.x, b.y - a.y), center: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 } };
}

stage.addEventListener('pointerdown', event => {
  if (!session || event.button !== 0 || pointers.size >= 2) return;
  const point = { x: event.clientX, y: event.clientY };
  pointers.set(event.pointerId, point);
  stage.setPointerCapture(event.pointerId);
  if (pointers.size === 2) {
    if (dragLocked) setDrag(false);
    else releaseLeft();
    single = undefined;
    twoFinger = { ...pair(), zoom };
  } else {
    single = { id: event.pointerId, start: point, last: point, moved: false,
      mode: panning ? 'pan' : trackpad ? 'trackpad' : 'direct' };
  }
});

stage.addEventListener('pointermove', event => {
  if (!pointers.has(event.pointerId)) return;
  const point = { x: event.clientX, y: event.clientY };
  pointers.set(event.pointerId, point);
  if (twoFinger && pointers.size === 2) {
    const next = pair();
    const scaleChange = Math.abs(next.distance - twoFinger.distance);
    const travel = Math.abs(next.center.y - twoFinger.center.y);
    if (!twoFinger.mode) {
      if (fullscreen && scaleChange > 10 && scaleChange > travel) twoFinger.mode = 'zoom';
      else if (travel > 7) twoFinger.mode = 'scroll';
    }
    if (twoFinger.mode === 'zoom') {
      setZoom(twoFinger.zoom * next.distance / Math.max(1, twoFinger.distance));
    } else if (twoFinger.mode === 'scroll') {
      if (panning) {
        panOffset.y += next.center.y - twoFinger.center.y;
        panOffset.x += next.center.x - twoFinger.center.x;
        updatePan();
      } else {
        session?.sendControl({ type: 'mouse-wheel', deltaX: twoFinger.center.x - next.center.x,
          deltaY: twoFinger.center.y - next.center.y });
      }
      twoFinger.center = next.center;
    }
    return;
  }
  if (!single || single.id !== event.pointerId) return;
  const delta = { x: point.x - single.last.x, y: point.y - single.last.y };
  if (!single.moved && Math.hypot(point.x - single.start.x, point.y - single.start.y) < 6) return;
  const firstMove = !single.moved;
  single.moved = true;
  single.last = point;
  if (single.mode === 'pan') {
    panOffset.x += delta.x;
    panOffset.y += delta.y;
    updatePan();
  } else if (single.mode === 'trackpad') {
    const rect = imageRect();
    sendMouse('mouse-move', {
      x: clamp(lastPoint.x + delta.x / Math.max(1, rect.width), 0, 1),
      y: clamp(lastPoint.y + delta.y / Math.max(1, rect.height), 0, 1),
    });
  } else {
    if (firstMove) {
      leftHeld = true;
      sendMouse('mouse-down', coordinates(single.start));
    }
    sendMouse('mouse-move', coordinates(point));
  }
});

function endPointer(event: PointerEvent) {
  if (!pointers.delete(event.pointerId)) return;
  if (single?.id === event.pointerId) {
    if (event.type === 'pointerup' && single.mode !== 'pan') {
      const point = single.mode === 'direct'
        ? coordinates({ x: event.clientX, y: event.clientY }) : lastPoint;
      if (!single.moved && !dragLocked) click('left', point);
      else if (single.mode === 'direct' && leftHeld) {
        leftHeld = false;
        sendMouse('mouse-up', point);
      }
    }
    if (event.type !== 'pointerup') {
      if (dragLocked) setDrag(false);
      else releaseLeft();
    }
    single = undefined;
  }
  if (pointers.size === 0) twoFinger = undefined;
  if (stage.hasPointerCapture(event.pointerId)) stage.releasePointerCapture(event.pointerId);
}
stage.addEventListener('pointerup', endPointer);
stage.addEventListener('pointercancel', endPointer);
stage.addEventListener('lostpointercapture', endPointer);
new ResizeObserver(() => {
  cancelGestures();
  updatePan();
}).observe(stage);
window.addEventListener('blur', cancelGestures);

fullscreenButton.onclick = () => setFullscreen(true);
get('exit-fullscreen').onclick = () => setFullscreen(false);
zoomIn.onclick = () => { cancelGestures(); setZoom(zoomSteps.find(step => step > zoom + .01) ?? 3); };
zoomOut.onclick = () => { cancelGestures(); setZoom([...zoomSteps].reverse().find(step => step < zoom - .01) ?? 1); };
panButton.onclick = () => {
  cancelGestures();
  panning = !panning;
  panButton.setAttribute('aria-pressed', String(panning));
  showCursor();
};
for (const id of ['input-mode', 'fullscreen-mode']) get(id).onclick = toggleTrackpad;
for (const id of ['drag-lock', 'fullscreen-drag']) get(id).onclick = () => {
  if (panning) {
    panning = false;
    panButton.setAttribute('aria-pressed', 'false');
  }
  setDrag(!dragLocked);
};
for (const id of ['keyboard-toggle', 'fullscreen-keyboard']) get(id).onclick = () => showKeyboard(Boolean(keyboard.hidden));
window.addEventListener('crossdesk-exit-fullscreen', () => {
  if (!keyboard.hidden) {
    showKeyboard(false);
    androidDisplay?.setImmersive(fullscreen);
  } else setFullscreen(false);
});
window.addEventListener('keydown', event => {
  if (event.key === 'Escape' && fullscreen) {
    event.preventDefault();
    if (!keyboard.hidden) showKeyboard(false);
    else setFullscreen(false);
  }
});

get('right').onclick = () => { if (dragLocked) setDrag(false); click('right'); };
get('up').onclick = () => session?.sendControl({ type: 'mouse-wheel', deltaX: 0, deltaY: -120 });
get('down').onclick = () => session?.sendControl({ type: 'mouse-wheel', deltaX: 0, deltaY: 120 });
const modifier = () => session?.remoteOs.toLowerCase().includes('mac') ? 'MetaLeft' : 'ControlLeft';
for (const button of document.querySelectorAll<HTMLButtonElement>('[data-key]')) {
  button.onclick = () => {
    session?.sendControl({ type: 'key-down', code: button.dataset.key, key: button.dataset.key });
    session?.sendControl({ type: 'key-up', code: button.dataset.key, key: button.dataset.key });
  };
}
for (const button of document.querySelectorAll<HTMLButtonElement>('[data-shortcut]')) {
  button.onclick = () => {
    if (button.dataset.shortcut === 'KeyC') copyDeadline = Date.now() + 5000;
    session?.sendControl({ type: 'send-combo', keys: [modifier(), button.dataset.shortcut] });
  };
}
get('text-form').onsubmit = event => {
  event.preventDefault();
  if (!session || !text.value) return;
  session.sendControl({ type: 'clipboard-set', text: text.value });
  session.sendControl({ type: 'send-combo', keys: [modifier(), 'KeyV'] });
  text.value = '';
};

const connections = setupConnections({
  opened: active => {
    session = active;
    lastPoint = { x: .5, y: .5 };
    viewer.hidden = false;
    showCursor();
    applyQuality();
  },
  closed: () => {
    cancelGestures();
    setFullscreen(false);
    showKeyboard(false);
    viewer.hidden = true;
    session = undefined;
    copyDeadline = 0;
    text.value = '';
    context?.clearRect(0, 0, screen.width, screen.height);
  },
  frame: frame => draw(frame, frame.width, frame.height),
  video: frame => draw(frame, frame.displayWidth, frame.displayHeight),
  jpeg: frame => draw(frame, frame.naturalWidth, frame.naturalHeight),
  videoStatus: message => {
    const notice = get('video-status');
    notice.textContent = message;
    notice.hidden = !message;
  },
  clipboard: value => {
    if (Date.now() < copyDeadline) {
      copyDeadline = 0;
      text.value = value;
      text.select();
    }
  },
});
get('disconnect').onclick = connections.disconnect;
for (const id of ['recover-screen', 'fullscreen-recover']) get(id).onclick = connections.recoverScreen;
