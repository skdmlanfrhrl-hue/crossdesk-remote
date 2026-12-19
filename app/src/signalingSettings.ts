const SERVER_URL_KEY = 'crossdesk_signaling_url_v1';
const LAN_ONLY_KEY = 'crossdesk_lan_only_v1';
const LAN_URL_KEY = 'crossdesk_signaling_lan_url_v1';
export const AUTO_CONNECT_KEY = 'crossdesk_signaling_auto_v1';
export const DEFAULT_SIGNALING_URL = 'ws://100.82.123.8:8787/';

const LEGACY_RENDER_URL = 'wss://crossdesk-signaling.onrender.com/';
const isLegacyTunnelUrl = (value: string) =>
  value === LEGACY_RENDER_URL || /trycloudflare\.com|crossgamja\.iptime\.org/i.test(value);

function isPrivateOrTailscaleHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  if (['127.0.0.1', 'localhost', '[::1]'].includes(host)) return true;
  if (host.endsWith('.ts.net')) return true;
  const parts = host.split('.').map((p) => Number(p));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return false;
  }
  const [a, b] = parts;
  // Tailscale CGNAT 100.64.0.0/10
  if (a === 100 && b >= 64 && b <= 127) return true;
  // Private LAN IPv4: 10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16
  if (a === 10) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  return false;
}

export function normalizeSignalingUrl(value: string): string | null {
  try {
    const url = new URL(value.trim());
    const allowPlainWs = isPrivateOrTailscaleHost(url.hostname);
    if ((url.protocol !== 'wss:' && !(url.protocol === 'ws:' && allowPlainWs)) ||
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
  const url = storedUrl && !isLegacyTunnelUrl(storedUrl)
    ? storedUrl
    : normalizeSignalingUrl(developmentUrl) ?? DEFAULT_SIGNALING_URL;
  const lanOnly = storage.getItem(LAN_ONLY_KEY);
  const lanOnlyEnabled = lanOnly === null ? false : lanOnly === 'true';
  return {
    url,
    lanOnly: lanOnlyEnabled,
    lanUrl: normalizeSignalingUrl(storage.getItem(LAN_URL_KEY) ?? '') ?? '',
    autoConnect: !lanOnlyEnabled && Boolean(url),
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
