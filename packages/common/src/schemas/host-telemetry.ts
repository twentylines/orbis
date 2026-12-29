export type HostFilesystem = {
  mount: string;
  filesystem: string;
  sizeBytes: number;
  usedBytes: number;
  availableBytes: number;
  readOnly: boolean;
};

export type HostNetwork = {
  interface: string;
  historyId?: string;
  state: 'up' | 'down' | 'unknown';
  speedMbps: number | null;
  receivedBytes: number | null;
  transmittedBytes: number | null;
  rxBytesPerSecond: number | null;
  txBytesPerSecond: number | null;
  /** What it is and where it answers. An older host service does not say. */
  kind?: 'Ethernet' | 'Wi-Fi' | null;
  adapter?: string | null;
  addresses?: string[];
};

export type HostDisk = {
  device: string;
  historyId?: string;
  readBytes: number | null;
  writtenBytes: number | null;
  readBytesPerSecond: number | null;
  writeBytesPerSecond: number | null;
  busyPercent: number | null;
  inFlight: number | null;
  responseMs?: number | null;
  name?: string | null;
  kind?: string | null;
  sizeBytes?: number | null;
  system?: boolean;
  swap?: boolean;
};

export type HostMemoryModule = { slot: string; bank: string; sizeBytes: number; maker: string | null; part: string | null };

export type HostMemoryHardware = {
  kind: string;
  form: string | null;
  /** Transfers per second in millions. The modules may be able to do more than they are set to. */
  speed: number | null;
  ratedSpeed: number | null;
  installedBytes: number | null;
  errorCorrection: boolean | null;
  slots: number | null;
  modules: HostMemoryModule[];
};

export type HostProcessorHardware = {
  sockets: number | null;
  cores: number | null;
  threads: number | null;
  baseMhz: number | null;
  maxMhz: number | null;
  l1Bytes: number | null;
  l2Bytes: number | null;
  l3Bytes: number | null;
  virtualization: 'on' | 'off' | 'guest' | null;
};

export type HostHardware = { cpu: HostProcessorHardware; memory: HostMemoryHardware | null };

export type HostLoad = {
  processes: number | null;
  threads: number | null;
  openFiles: number | null;
  average: [number, number, number] | null;
  committedBytes: number | null;
  commitLimitBytes: number | null;
  cachedBytes: number | null;
  kernelBytes: number | null;
};

export type HostBattery = {
  percent: number;
  charging: boolean | null;
  state?: 'charging' | 'discharging' | 'full' | 'idle' | 'unknown';
  healthPercent?: number | null;
  powerWatts?: number | null;
  energyNowWh?: number | null;
  energyFullWh?: number | null;
  energyDesignWh?: number | null;
  timeRemainingSeconds?: number | null;
  cycleCount?: number | null;
  manufacturer?: string | null;
  model?: string | null;
  batteryCount?: number;
};

export type HostTelemetry =
  | { available: false; reason: string }
  | {
      available: true;
      sampledAt: string;
      stale: boolean;
      battery?: HostBattery | null;
      hardware?: HostHardware;
      load?: HostLoad;
      filesystems: HostFilesystem[];
      network: HostNetwork[];
      disks: HostDisk[];
      omitted: { filesystems: number; network: number; disks: number };
      unavailable: ('filesystems' | 'network' | 'disks')[];
    };
