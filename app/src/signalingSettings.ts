const SERVER_URL_KEY = 'crossdesk_signaling_url_v1';
const LAN_ONLY_KEY = 'crossdesk_lan_only_v1';
const LAN_URL_KEY = 'crossdesk_signaling_lan_url_v1';
export const AUTO_CONNECT_KEY = 'crossdesk_signaling_auto_v1';

const LEGACY_RENDER_URL = 'wss://crossdesk-signaling.onrender.com/';

export function normalizeSignalingUrl(value: string): string | null {
  try {
    const url = new URL(value.trim());
    const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
    if ((url.protocol !== 'wss:' && !(url.protocol === 'ws:' && loopback)) ||
        url.username || url.password || url.hash || url.search || url.href.length > 2048) {
      return null;
    }
    return url.href;
  } catch {
    return null;
  }
}

export function loadSignalingSettings(storage: Pick<Storage, 'getItem'>, developmentUrl = '') {
  const storedUrl = normalizeSignalingUrl(storage.getItem(SERVER_URL_KEY) ?? '');
  const url = storedUrl && storedUrl !== LEGACY_RENDER_URL
    ? storedUrl
    : normalizeSignalingUrl(developmentUrl) ?? '';
  const lanOnly = storage.getItem(LAN_ONLY_KEY);
  return {
    url,
    lanOnly: lanOnly === null ? !url : lanOnly === 'true',
    lanUrl: normalizeSignalingUrl(storage.getItem(LAN_URL_KEY) ?? '') ?? '',
    autoConnect: Boolean(url && storage.getItem(AUTO_CONNECT_KEY) === url),
  };
}

export function saveSignalingAddresses(storage: Pick<Storage, 'setItem' | 'removeItem'>, url: string, lanUrl: string) {
  storage.setItem(SERVER_URL_KEY, url);
  if (lanUrl) storage.setItem(LAN_URL_KEY, lanUrl);
  else storage.removeItem(LAN_URL_KEY);
}

export function saveLanOnly(storage: Pick<Storage, 'setItem'>, enabled: boolean) {
  storage.setItem(LAN_ONLY_KEY, String(enabled));
}
