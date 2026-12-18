import { connectLanDirect, LanAuthenticationError, WanSignalingClient, type ViewerCallbacks } from '../src/network';
import { loadSignalingSettings, normalizeSignalingUrl, saveLanOnly, saveSignalingAddresses } from '../src/signalingSettings';
import type { ActiveSession } from '../src/types';
import { browseLocalPcs, discoverLocalPc, localNetworkAvailable, type NearbyPc } from './lan';

export const get = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;

const savedKey = 'crossdesk_android_pcs_v1';
const idPattern = /^[a-zA-Z0-9_-]{1,80}$/;
const tokenPattern = /^[0-9a-f]{64}$/;
const phases = {
  approval: 'PC에서 연결 요청을 승인해 주세요.',
  connecting: '승인 완료. 원격 화면 연결 중…',
  authenticating: 'PC에서 PIN 또는 저장된 기기를 확인하는 중…',
  relay: '직접 연결을 사용할 수 없어 서버로 중계하는 중…',
};
type SavedPc = { endpoint: string; id: string; name: string };
type Request = {
  endpoint: string; token: string; id?: string; pin?: string; lanOnly?: boolean;
  trustToken?: string; lanTrustToken?: string; rememberServer?: boolean; rememberDevice?: boolean;
};

const vault = (window as Window & {
  CrossDeskVault?: {
    read: (key: string) => string | null;
    write: (key: string, value: string) => boolean;
    remove: (key: string) => void;
  };
}).CrossDeskVault;
const serverCredential = (endpoint: string) => 'server:' + endpoint;
const deviceCredential = (endpoint: string, id: string) => 'pc:' + endpoint + '|' + id;
const lanCredential = (id: string) => 'lan:device|' + id;
const legacyLanCredential = (endpoint: string, id: string) => 'lan:' + (endpoint || 'local') + '|' + id;
function readLanCredential(endpoint: string, id: string) {
  const current = vault?.read(lanCredential(id));
  const previous = current ? null : vault?.read(legacyLanCredential(endpoint, id));
  if (previous && vault?.write(lanCredential(id), previous)) vault.remove(legacyLanCredential(endpoint, id));
  return current || previous;
}
function removeLanCredential(endpoint: string, id: string) {
  vault?.remove(lanCredential(id));
  vault?.remove(legacyLanCredential(endpoint, id));
}
const status = get('status');
const form = get<HTMLFormElement>('connection');
const lanOnly = get<HTMLInputElement>('lan-only');
const serverSettings = get<HTMLFieldSetElement>('server-settings');
const address = get<HTMLInputElement>('address');
const token = get<HTMLInputElement>('token');
const device = get<HTMLInputElement>('device');
const pin = get<HTMLInputElement>('pin');
const rememberServer = get<HTMLInputElement>('remember-server');
const rememberDevice = get<HTMLInputElement>('remember-device');
const connectButton = get<HTMLButtonElement>('connect');
const cancelButton = get('cancel');
const retryButton = get('retry');
const savedPanel = get('saved-devices');
const nearbyPanel = get('nearby-devices');
const nearbyList = get('nearby-list');
const nearbyStatus = get('nearby-status');
const savedList = get('saved-list');
const refreshButton = get<HTMLButtonElement>('refresh-devices');

export function setupConnections(view: {
  opened: (session: ActiveSession) => void;
  closed: () => void;
  frame: ViewerCallbacks['onFrame'];
  video: NonNullable<ViewerCallbacks['onVideoFrame']>;
  jpeg: NonNullable<ViewerCallbacks['onJpegFrame']>;
  videoStatus: (message: string) => void;
  clipboard: (text: string) => void;
}) {
  let saved: SavedPc[] = [];
  try {
    const data: unknown = JSON.parse(localStorage.getItem(savedKey) ?? '[]');
    if (Array.isArray(data)) {
      saved = data.filter(item => item && typeof item.endpoint === 'string' &&
        (!item.endpoint || normalizeSignalingUrl(item.endpoint) === item.endpoint) &&
        typeof item.id === 'string' && idPattern.test(item.id) && typeof item.name === 'string').slice(0, 100);
    }
  } catch { /* Saved settings can be reset if damaged. */ }
  const clientId = localStorage.getItem('crossdesk_android_id') ?? crypto.randomUUID();
  localStorage.setItem('crossdesk_android_id', clientId);
  const onlinePcs = new Map<string, boolean>();
  const nearbyPcs = new Map<string, NearbyPc>();
  let stopBrowsing: (() => void) | null = null;
  let client: WanSignalingClient | undefined;
  let controller: AbortController | undefined;
  let active: ActiveSession | undefined;
  let current: Request | undefined;
  let generation = 0;
  let retries = 0;
  let timeout = 0;
  let heartbeat = 0;
  let lastResponse = 0;
  let lastFrameAt = 0;
  let recoveryAttempts = 0;
  let endpointOnline = '';
  let connectedBefore = false;
  const retryDelays = [1500, 4000, 8000];

  const settings = loadSignalingSettings(localStorage);
  address.value = settings.url;
  lanOnly.checked = settings.lanOnly;
  renderMode();
  rememberServer.checked = Boolean(vault?.read(serverCredential(address.value)));

  function renderMode() {
    serverSettings.hidden = serverSettings.disabled = lanOnly.checked;
    refreshButton.hidden = lanOnly.checked;
  }

  function readServer(endpoint: string) {
    return vault?.read(serverCredential(endpoint)) ?? '';
  }

  function persistPcs() {
    localStorage.setItem(savedKey, JSON.stringify(saved));
    renderSaved();
  }

  function selectPc(id: string, endpoint: string) {
    device.value = id;
    pin.value = '';
    const lanTrust = localNetworkAvailable() && readLanCredential(endpoint, id);
    const wanTrust = !lanOnly.checked && vault?.read(deviceCredential(endpoint, id));
    rememberDevice.checked = Boolean(lanTrust || wanTrust);
    if (lanTrust || (wanTrust && (token.value.trim() || readServer(endpoint)))) startFromForm();
    else {
      status.textContent = 'PC의 PIN을 입력하고, 다음 연결에도 사용하려면 이 휴대폰 기억을 선택하세요.';
      pin.focus();
    }
  }

  function visiblePcs() {
    const endpoint = normalizeSignalingUrl(address.value) ?? '';
    const matching = saved.filter(pc => pc.endpoint === endpoint);
    return matching.concat(saved.filter(pc => !pc.endpoint && endpoint && !matching.some(item => item.id === pc.id)));
  }

  function renderNearby() {
    nearbyPanel.hidden = !!active;
    nearbyList.replaceChildren();
    const endpoint = normalizeSignalingUrl(address.value) ?? '';
    const known = new Set(visiblePcs().map(pc => pc.id));
    for (const pc of nearbyPcs.values()) {
      if (known.has(pc.id)) continue;
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = pc.name + ' (' + pc.id + ')';
      button.onclick = () => selectPc(pc.id, endpoint);
      nearbyList.append(button);
    }
  }

  function scanNearby() {
    if (active || connectButton.disabled || document.hidden) return;
    stopBrowsing?.();
    nearbyPcs.clear();
    renderSaved();
    nearbyStatus.textContent = '같은 네트워크에서 CrossDesk PC를 찾는 중…';
    stopBrowsing = browseLocalPcs(peer => {
      nearbyPcs.set(peer.id, peer);
      renderSaved();
    }, () => {
      stopBrowsing = null;
      nearbyStatus.textContent = nearbyPcs.size
        ? 'PC를 선택하세요. 저장한 PC는 내 PC에 표시됩니다.'
        : '찾은 PC가 없습니다. 같은 Wi-Fi인지, PC에서 CrossDesk가 실행 중인지 확인하세요.';
    });
    if (!stopBrowsing) nearbyStatus.textContent = '같은 Wi-Fi에 연결하면 주변 PC를 검색할 수 있습니다.';
  }

  function renderSaved() {
    savedList.replaceChildren();
    const endpoint = normalizeSignalingUrl(address.value) ?? '';
    const items = visiblePcs();
    savedPanel.hidden = !!active || items.length === 0;
    refreshButton.disabled = lanOnly.checked || !endpoint || !readServer(endpoint);
    for (const pc of items) {
      const row = document.createElement('div');
      row.className = 'saved-pc';
      const choose = document.createElement('button');
      choose.type = 'button';
      const online = endpointOnline === pc.endpoint ? onlinePcs.get(pc.id) : undefined;
      const state = nearbyPcs.has(pc.id) ? '내부망' : online === undefined ? '상태 미확인' : online ? '온라인' : '오프라인';
      choose.textContent = `${pc.name} (${pc.id}) · ${state}`;
      choose.onclick = () => selectPc(pc.id, pc.endpoint);
      const forget = document.createElement('button');
      forget.type = 'button';
      forget.textContent = '삭제';
      forget.setAttribute('aria-label', `${pc.name} 저장 삭제`);
      forget.onclick = () => {
        vault?.remove(deviceCredential(pc.endpoint, pc.id));
        removeLanCredential(pc.endpoint, pc.id);
        saved = saved.filter(item => item.endpoint !== pc.endpoint || item.id !== pc.id);
        persistPcs();
        status.textContent = '휴대폰에서 삭제했습니다. PC의 신뢰 기기 목록에서도 권한을 삭제할 수 있습니다.';
      };
      row.append(choose, forget);
      savedList.append(row);
    }
    renderNearby();
  }

  function showForm() {
    form.hidden = false;
    renderSaved();
  }

  function busy(enabled: boolean) {
    connectButton.disabled = enabled;
    lanOnly.disabled = enabled;
    cancelButton.hidden = !enabled;
    retryButton.hidden = true;
  }

  function stopTransport() {
    generation++;
    window.clearTimeout(timeout);
    window.clearInterval(heartbeat);
    timeout = heartbeat = 0;
    endpointOnline = '';
    onlinePcs.clear();
    view.videoStatus('');
    view.closed();
    active?.close();
    active = undefined;
    controller?.abort();
    controller = undefined;
    client?.disconnect();
    client = undefined;
    showForm();
  }

  function recoverScreen(lighter: boolean) {
    if (!active) return;
    lastFrameAt = Date.now();
    recoveryAttempts++;
    view.videoStatus('화면 복구 중… PC 제어는 계속 사용할 수 있습니다.');
    active.sendControl({ type: 'set-codec', codec: 'jpeg' });
    if (lighter) {
      active.sendControl({ type: 'set-quality', maxWidth: 1280, quality: 60, fps: 12 });
    }
  }

  function finish(message: string) {
    current = undefined;
    stopTransport();
    busy(false);
    status.textContent = message;
    scanNearby();
  }

  function fail(message: string, transient: boolean) {
    const request = current;
    stopTransport();
    busy(false);
    status.textContent = message;
    if (request?.id && transient) {
      if (connectedBefore && retries < retryDelays.length && navigator.onLine) {
        const attempt = ++retries;
        busy(true);
        status.textContent = `연결이 끊어졌습니다. 다시 연결하는 중 (${attempt}/${retryDelays.length})…`;
        timeout = window.setTimeout(() => run(request), retryDelays[attempt - 1]);
      } else {
        retryButton.hidden = false;
      }
    } else {
      current = undefined;
    }
  }

  function deadline(fn: () => void, ms: number) {
    window.clearTimeout(timeout);
    timeout = window.setTimeout(fn, ms);
  }

  function start(request: Request) {
    retries = 0;
    connectedBefore = false;
    run(request);
  }

  function startFromForm() {
    const endpoint = normalizeSignalingUrl(address.value) ?? '';
    const canUseLan = localNetworkAvailable();
    if (lanOnly.checked && !canUseLan) {
      status.textContent = 'PC와 같은 Wi-Fi에 연결한 뒤 다시 시도하세요.';
      return;
    }
    if (!lanOnly.checked && ((address.value.trim() && !endpoint) || (!endpoint && !canUseLan))) {
      status.textContent = '외부망 연결에는 Tailscale(ws://100.x.x.x:8787) 또는 wss:// 서버 주소를 입력하세요.';
      return;
    }
    const entered = lanOnly.checked ? '' : token.value.trim() || readServer(endpoint);
    if (!canUseLan && entered && !tokenPattern.test(entered)) {
      status.textContent = '서버에서 발급한 64자리 토큰을 입력하세요.';
      return;
    }
    const id = device.value.trim();
    if (!idPattern.test(id)) {
      status.textContent = 'PC 앱에 표시된 기기 ID를 입력하세요.';
      return;
    }
    const trustToken = !lanOnly.checked && rememberDevice.checked ? vault?.read(deviceCredential(endpoint, id)) ?? undefined : undefined;
    const lanTrustToken = rememberDevice.checked ? readLanCredential(endpoint, id) ?? undefined : undefined;
    const enteredPin = pin.value.trim();
    if (!trustToken && !(canUseLan && lanTrustToken) && !enteredPin) {
      status.textContent = 'PC 앱에 표시된 PIN을 입력하세요.';
      return;
    }
    start({ endpoint, token: entered, lanOnly: lanOnly.checked, id, pin: enteredPin, trustToken, lanTrustToken,
      rememberServer: rememberServer.checked, rememberDevice: rememberDevice.checked });
  }

  async function run(request: Request) {
    stopBrowsing?.();
    stopBrowsing = null;
    stopTransport();
    current = request;
    busy(true);
    const currentGeneration = generation;
    const isCurrent = () => currentGeneration === generation;
    controller = new AbortController();
    const { signal } = controller;
    let registered = false;
    let receivedFrame = false;
    let savedWarning = '';
    function onFrame() {
      if (!isCurrent()) return;
      lastFrameAt = Date.now();
      if (recoveryAttempts) {
        recoveryAttempts = 0;
        view.videoStatus('');
      }
      if (receivedFrame) return;
      receivedFrame = true;
      if (active) displayConnected();
    }

    function displayConnected() {
      window.clearTimeout(timeout);
      status.textContent = `${active?.remoteName} 연결됨 · ${active?.mode === 'lan' ? '내부망 직접' : '외부망'}${savedWarning}`;
    }

    function viewerCallbacks(): ViewerCallbacks {
      return {
        onFrame: frame => {
          if (!isCurrent()) return frame.close();
          view.frame(frame);
          onFrame();
        },
        onVideoFrame: frame => {
          if (!isCurrent()) return frame.close();
          view.video(frame);
          onFrame();
        },
        onJpegFrame: frame => {
          if (!isCurrent()) return;
          view.jpeg(frame);
          onFrame();
        },
        onStatus: () => {},
        onPeerPhase: phase => {
          if (!isCurrent()) return;
          status.textContent = (phase === 'approval' ? '서버 인증 완료. ' : '') + phases[phase];
          deadline(() => fail(phase === 'approval' ? 'PC 승인 시간이 초과되었습니다. PC에서 요청을 승인해 주세요.'
            : '원격 화면 연결 시간이 초과되었습니다. 다시 시도해 주세요.', phase !== 'approval'),
          phase === 'approval' ? 35000 : 24000);
        },
        onError: error => {
          if (!isCurrent()) return;
          if (request.trustToken) {
            vault?.remove(deviceCredential(request.endpoint, request.id!));
            rememberDevice.checked = false;
          }
          fail(error, false);
        },
        onDisconnected: () => { if (isCurrent()) fail('원격 PC와 연결이 끊어졌습니다.', true); },
        onClipboardSync: value => { if (isCurrent()) view.clipboard(value); },
        onPong: () => { if (isCurrent()) lastResponse = Date.now(); },
      };
    }

    function opened(session: ActiveSession) {
      if (!isCurrent()) return session.close();
      active = session;
      connectedBefore = true;
      retries = 0;
      const trusted = session.issuedTrustToken;
    const isLan = session.mode === 'lan';
    const credential = isLan ? lanCredential(request.id!) : deviceCredential(request.endpoint, request.id!);
    if (request.endpoint && !request.lanOnly) saveSignalingAddresses(localStorage, request.endpoint, '');
      if (request.rememberDevice === false) vault?.remove(credential);
      if (request.rememberDevice && trusted) {
        if (vault?.write(credential, trusted)) {
          if (isLan) request.lanTrustToken = trusted;
        else request.trustToken = trusted;
        } else {
          savedWarning += ' · 기기 신뢰 정보 저장 실패';
        }
      }
      const pc = { endpoint: request.endpoint, id: request.id!, name: session.remoteName || request.id! };
      saved = [pc, ...saved.filter(item => item.endpoint !== pc.endpoint || item.id !== pc.id)].slice(0, 100);
      persistPcs();
      form.hidden = true;
      pin.value = '';
      window.clearTimeout(timeout);
      lastFrameAt = Date.now();
      recoveryAttempts = 0;
      view.opened(session);
      if (receivedFrame) displayConnected();
      else {
        status.textContent = 'PC 인증 완료. 첫 화면을 기다리는 중…';
      }
      lastResponse = Date.now();
      heartbeat = window.setInterval(() => {
        if (!isCurrent() || document.hidden) return;
        if (Date.now() - lastResponse > 18000) {
          fail('PC가 연결 확인에 응답하지 않습니다.', true);
          return;
        }
        if (Date.now() - lastFrameAt >= 6000 && Date.now() - lastResponse < 12000) {
          if (recoveryAttempts < 2) recoverScreen(recoveryAttempts > 0);
          else view.videoStatus('화면을 받지 못했습니다. 화면 복구를 누르거나 PC의 화면 캡처 상태를 확인하세요.');
        }
        session.sendControl({ type: 'ping', ts: Date.now() });
      }, 5000);
    }

    if (request.id && localNetworkAvailable()) {
      status.textContent = '현재 내부망에서 PC를 찾는 중…';
      const socketFactory = await discoverLocalPc(request.id, signal);
      if (!isCurrent()) return;
      if (socketFactory) {
        if (!request.pin && !request.lanTrustToken) {
          fail('내부망에서 PC를 찾았습니다. 첫 내부망 연결에는 PC PIN을 입력하세요.', false);
          return;
        }
        const attempt = new AbortController();
        const cancelLan = () => attempt.abort();
        signal.addEventListener('abort', cancelLan, { once: true });
        const lanTimeout = window.setTimeout(cancelLan, 4500);
        try {
          const callbacks = viewerCallbacks();
          const session = await connectLanDirect('', 0, {
            deviceId: clientId + '-lan', deviceName: 'CrossDesk Android (LAN)', os: 'android',
            lanIp: '', hostPort: 0, pin: '', hostRunning: false,
          }, {
            expectedDeviceId: request.id, socketFactory, signal: attempt.signal,
            pin: request.pin, trustToken: request.lanTrustToken, rememberDevice: request.rememberDevice,
          }, {
            ...callbacks,
            onStatus: message => { if (isCurrent()) status.textContent = message; },
            onDisconnected: () => {
              if (isCurrent() && active?.mode === 'lan') fail('내부망 연결이 끊어졌습니다.', true);
            },
          });
          opened(session);
          return;
        } catch (error) {
          if (!isCurrent()) return;
          if (error instanceof LanAuthenticationError) {
            removeLanCredential(request.endpoint, request.id);
            fail('내부망 인증에 실패했습니다. PC에 표시된 PIN을 입력하세요.', false);
            return;
          }
        } finally {
          window.clearTimeout(lanTimeout);
          signal.removeEventListener('abort', cancelLan);
        }
      }
    }

    if (request.lanOnly) {
      fail('내부망에서 연결할 수 없습니다. 같은 Wi-Fi인지, PC에서 CrossDesk가 실행 중인지 확인하세요.', true);
      return;
    }
    if (!request.endpoint || (request.token && !tokenPattern.test(request.token))) {
      fail('내부망에서 연결할 수 없습니다. 외부망을 이용하려면 올바른 서버 주소를 입력하세요.', false);
      return;
    }
    if (request.id && !request.pin && !request.trustToken) {
      fail('내부망에서 PC를 찾지 못했습니다. 첫 외부망 연결에는 PC PIN을 입력하세요.', false);
      return;
    }
    status.textContent = '시그널링 서버에 연결하는 중…';
    deadline(() => fail('서버 응답 시간이 초과되었습니다. 주소와 인터넷 연결을 확인하세요.', true), 13000);

    try {
      const encode = new TextEncoder();
      const key = request.token
        ? await crypto.subtle.importKey('raw', encode.encode(request.token), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
        : null;
      if (!isCurrent()) return;
      const transport = new WanSignalingClient({
        deviceId: clientId, deviceName: 'CrossDesk Android', os: 'android',
        lanIp: '', hostPort: 0, pin: '', hostRunning: false,
      }, async (nonce, id) => {
        if (!key) return '';
        if (!/^[a-f0-9]{64}$/.test(nonce)) throw new Error('잘못된 인증 요청');
        status.textContent = '서버 토큰을 확인하는 중…';
        const signed = await crypto.subtle.sign('HMAC', key, encode.encode(`crossdesk-v1:${nonce}:${id}`));
        return [...new Uint8Array(signed)].map(value => value.toString(16).padStart(2, '0')).join('');
      });
      client = transport;
      transport.connect(request.endpoint, '', null, error => {
        if (!error || !isCurrent()) return;
        const authError = /인증|토큰|주소/.test(error);
        fail(authError ? error : '시그널링 서버에 연결할 수 없습니다. 주소와 인터넷 연결을 확인하세요.', !authError);
      }, online => {
        if (!isCurrent()) return;
        if (!online) {
          if (registered) fail('시그널링 서버와 연결이 끊어졌습니다.', true);
          return;
        }
        registered = true;
        endpointOnline = request.endpoint;
        window.clearTimeout(timeout);
        saveSignalingAddresses(localStorage, request.endpoint, '');
        if (request.rememberServer) {
          if (!vault?.write(serverCredential(request.endpoint), request.token)) {
            savedWarning = ' · 서버 토큰 저장 실패';
          } else token.value = '';
        } else if (request.rememberServer === false) {
          vault?.remove(serverCredential(request.endpoint));
        }
        const ids = saved.filter(pc => pc.endpoint === request.endpoint).map(pc => pc.id);
        transport.requestStatus(ids);
        if (!request.id) {
          busy(false);
          status.textContent = '서버 인증 완료. 목록에서 PC를 선택하세요.';
          return;
        }

        void transport.connectToPeer(request.id, {
          pin: request.pin, trustToken: request.trustToken,
          rememberDevice: request.rememberDevice, signal,
        }, viewerCallbacks()).then(opened, error => {
          if (!isCurrent()) return;
          const detail = error instanceof Error ? error.message : String(error);
          const offline = /offline|not registered/i.test(detail);
          fail(offline ? 'PC가 오프라인입니다. PC 앱이 같은 서버에 연결되어 있는지 확인하세요.' : detail,
            offline || /중계|릴레이|끊어|시간/.test(detail));
        });
      }, (_id, _name, _accept, reject) => reject(), statuses => {
        if (!isCurrent()) return;
        for (const [id, online] of Object.entries(statuses)) onlinePcs.set(id, online);
        renderSaved();
      }, (id, online) => {
        if (!isCurrent()) return;
        onlinePcs.set(id, online);
        renderSaved();
        if (!online && request.id === id && active) fail('PC가 오프라인이 되었습니다.', true);
      });
    } catch {
      if (isCurrent()) fail('연결을 시작하지 못했습니다. 다시 시도해 주세요.', true);
    }
  }

  function refresh() {
    if (lanOnly.checked) return;
    const endpoint = normalizeSignalingUrl(address.value);
    const savedToken = endpoint ? readServer(endpoint) : '';
    if (!endpoint || !savedToken) return;
    const ids = saved.filter(pc => pc.endpoint === endpoint).map(pc => pc.id);
    if (endpointOnline === endpoint && client) {
      client.requestStatus(ids);
    } else start({ endpoint, token: savedToken });
  }

  form.addEventListener('submit', event => { event.preventDefault(); startFromForm(); });
  cancelButton.onclick = () => finish('연결을 취소했습니다.');
  retryButton.onclick = () => { if (current) start(current); };
  refreshButton.onclick = refresh;
  get('scan-nearby').onclick = scanNearby;
  lanOnly.addEventListener('change', () => {
    saveLanOnly(localStorage, lanOnly.checked);
    finish(lanOnly.checked ? '내부망 전용 모드입니다.' : '외부망 연결을 사용할 수 있습니다.');
    renderMode();
  });
  address.addEventListener('change', () => {
    const endpoint = normalizeSignalingUrl(address.value);
    token.value = '';
    rememberServer.checked = Boolean(endpoint && readServer(endpoint));
    renderSaved();
  });
  rememberServer.addEventListener('change', () => {
    const endpoint = normalizeSignalingUrl(address.value);
    if (endpoint && !rememberServer.checked) vault?.remove(serverCredential(endpoint));
    renderSaved();
  });
  window.addEventListener('offline', () => {
    if (current?.id && !current.lanOnly && active?.mode !== 'lan') fail('휴대폰 인터넷 연결이 끊겼습니다. 연결이 복구되면 다시 시도합니다.', true);
  });
  window.addEventListener('online', () => {
    if (!active && connectedBefore && current?.id) start(current);
    else scanNearby();
  });
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      stopBrowsing?.();
      stopBrowsing = null;
      return;
    }
    scanNearby();
    if (!document.hidden && active) {
      lastResponse = Date.now();
      lastFrameAt = lastResponse;
      recoveryAttempts = 0;
      active.sendControl({ type: 'ping', ts: Date.now() });
    }
  });
  window.addEventListener('pagehide', () => {
    finish('연결을 종료했습니다.');
    stopBrowsing?.();
    stopBrowsing = null;
  });
  renderSaved();
  if (localNetworkAvailable()) scanNearby();
  else if (!savedPanel.hidden && rememberServer.checked) refresh();
  return { disconnect: () => finish('연결을 종료했습니다.'), recoverScreen: () => recoverScreen(true) };
}
