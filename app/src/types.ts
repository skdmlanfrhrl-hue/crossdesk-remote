export interface DeviceInfo {
  deviceId: string;
  deviceName: string;
  os: string;
  lanIp: string;
  tailscaleIp?: string;
  macAddress?: string;
  hostPort: number;
  pin: string;
  hostRunning: boolean;
}

export interface PeerInfo {
  deviceId: string;
  deviceName: string;
  os: string;
  ip: string;
  port: number;
}

export interface MonitorInfo {
  index: number;
  name: string;
  width: number;
  height: number;
  isPrimary: boolean;
}

export interface RemoteFileEntry {
  name: string;
  isDir: boolean;
  size: number;
}

export interface SavedPc {
  deviceId: string;
  deviceName: string;
  nickname?: string;
  os: string;
  lastIp?: string;
  lastPort?: number;
  macAddress?: string;
  trustToken: string;
}

export interface TrustedClientView {
  deviceId: string;
  deviceName: string;
}

export interface PermissionStatus {
  os: string;
  screenRecording: boolean;
  accessibility: boolean;
  needsSetup: boolean;
}

export type ConnectionMode = 'lan' | 'wan';

export interface ActiveSession {
  mode: ConnectionMode;
  transport?: 'p2p' | 'relay';
  remoteDeviceId: string;
  remoteName: string;
  remoteOs: string;
  width: number;
  height: number;
  monitors: MonitorInfo[];
  macAddress?: string;
  issuedTrustToken?: string;
  sendControl: (payload: Record<string, unknown>) => void;
  close: () => void;
}
