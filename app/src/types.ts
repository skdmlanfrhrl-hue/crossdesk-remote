export interface DeviceInfo {
  deviceId: string;
  deviceName: string;
  os: string;
  lanIp: string;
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

export interface SavedPc {
  deviceId: string;
  deviceName: string;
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
  remoteDeviceId: string;
  remoteName: string;
  remoteOs: string;
  width: number;
  height: number;
  macAddress?: string;
  issuedTrustToken?: string;
  sendControl: (payload: Record<string, unknown>) => void;
  close: () => void;
}
