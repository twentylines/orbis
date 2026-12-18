import fs from 'node:fs/promises';
import os from 'node:os';
import { parseRuntimeNetwork } from './runtime-network';

export type NativeFilesystemEntry = {
  fs: string;
  mount: string;
  size: number;
  used: number;
  available: number;
};

export type NativeNetworkStat = {
  iface: string;
  rx_bytes: number;
  tx_bytes: number;
  rx_sec: number | null;
  tx_sec: number | null;
};

export type NativeCpuLoad = {
  currentLoad: number;
  cpus: { load: number }[];
};

const VIRTUAL_FS_TYPES = new Set([
  'autofs',
  'binfmt_misc',
  'bpf',
  'cgroup',
  'cgroup2',
  'configfs',
  'debugfs',
  'devpts',
  'devtmpfs',
  'efivarfs',
  'fuse.lxcfs',
  'fusectl',
  'hugetlbfs',
  'mqueue',
  'nsfs',
  'proc',
  'pstore',
  'ramfs',
  'rpc_pipefs',
  'securityfs',
  'selinuxfs',
  'squashfs',
  'sysfs',
  'tmpfs',
  'tracefs',
]);

const unescapeMountPath = (value: string) => value.replace(/\\([0-7]{3})/g, (_, oct: string) => String.fromCharCode(Number.parseInt(oct, 8)));

let previousCpuTimes: os.CpuInfo['times'][] | null = null;

export const nativeSystemProbes = {
  async fsSize(): Promise<NativeFilesystemEntry[]> {
    let raw: string;
    try {
      raw = await fs.readFile('/proc/mounts', 'utf8');
    } catch {
      return [];
    }
    const candidates = new Map<string, { fs: string; mount: string }>();
    for (const line of raw.split('\n')) {
      if (!line) continue;
      const parts = line.split(' ');
      if (parts.length < 3) continue;
      const source = parts[0] ?? '';
      const mount = unescapeMountPath(parts[1] ?? '');
      const fsType = parts[2] ?? '';
      if (!mount.startsWith('/') || VIRTUAL_FS_TYPES.has(fsType)) continue;
      if (mount.startsWith('/proc/') || mount.startsWith('/sys/') || mount.startsWith('/dev/')) continue;
      const existing = candidates.get(source);
      if (!existing || mount === '/' || (existing.mount !== '/' && mount.length < existing.mount.length)) {
        candidates.set(source, { fs: source, mount });
      }
    }
    const entries = await Promise.all(
      [...candidates.values()].map(async ({ fs: device, mount }) => {
        try {
          const stats = await fs.statfs(mount);
          const blockSize = Number(stats.bsize);
          const size = Number(stats.blocks) * blockSize;
          if (!Number.isFinite(size) || size <= 0) return null;
          const free = Number(stats.bfree) * blockSize;
          const available = Number(stats.bavail) * blockSize;
          return { fs: device, mount, size, used: Math.max(0, size - free), available: Math.max(0, available) };
        } catch {
          return null;
        }
      }),
    );
    return entries
      .filter((entry): entry is NativeFilesystemEntry => entry !== null)
      .sort((a, b) => (a.mount === '/' ? -1 : b.mount === '/' ? 1 : a.mount.localeCompare(b.mount)));
  },

  async networkInterfaceDefault(): Promise<string> {
    try {
      const raw = await fs.readFile('/proc/net/route', 'utf8');
      let bestIface = '';
      let bestMetric = Number.POSITIVE_INFINITY;
      for (const line of raw.split('\n').slice(1)) {
        const cols = line.trim().split(/\s+/);
        if (cols.length < 7) continue;
        const iface = cols[0] ?? '';
        const destination = cols[1] ?? '';
        const flags = Number.parseInt(cols[3] ?? '0', 16);
        const metric = Number.parseInt(cols[6] ?? '0', 10);
        if (destination === '00000000' && (flags & 1) === 1 && metric < bestMetric) {
          bestMetric = metric;
          bestIface = iface;
        }
      }
      return bestIface;
    } catch {
      return '';
    }
  },

  async networkStats(): Promise<NativeNetworkStat[]> {
    try {
      const counters = parseRuntimeNetwork(await fs.readFile('/proc/net/dev', 'utf8'));
      const first = [...counters.values()].find((item) => item.iface !== 'lo') ?? counters.values().next().value;
      return first ? [{ ...first, rx_sec: null, tx_sec: null }] : [];
    } catch {
      return [];
    }
  },

  async currentLoad(): Promise<NativeCpuLoad> {
    const current = os.cpus().map((cpu) => cpu.times);
    const prev = previousCpuTimes;
    previousCpuTimes = current;
    if (!prev || prev.length !== current.length) {
      return { currentLoad: 0, cpus: current.map(() => ({ load: 0 })) };
    }
    let totalBusy = 0;
    let totalAll = 0;
    const cpus = current.map((cur, idx) => {
      const old = prev[idx];
      if (!old) return { load: 0 };
      const idle = Math.max(0, cur.idle - old.idle);
      const total =
        Math.max(0, cur.user - old.user) + Math.max(0, cur.nice - old.nice) + Math.max(0, cur.sys - old.sys) + Math.max(0, cur.irq - old.irq) + idle;
      totalBusy += total - idle;
      totalAll += total;
      return { load: total > 0 ? ((total - idle) / total) * 100 : 0 };
    });
    return { currentLoad: totalAll > 0 ? (totalBusy / totalAll) * 100 : 0, cpus };
  },

  uptimeSeconds(): number {
    return os.uptime();
  },
};
