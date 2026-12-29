import { ConfigurationService } from '@/core/config/configuration.service';
import { FilesystemService } from '@/core/filesystem/filesystem.service';
import { Injectable, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { HostMemoryService, type HostMemory, type MemoryScope } from './host-memory.service';
import { X509Certificate } from 'node:crypto';
import fs from 'node:fs/promises';
import { nativeSystemProbes, type NativeFilesystemEntry } from './native-system-probes';
import { cpuUsage, parseHostCpuStat, reportedCpuClockGHz, reportedCpuCores, reportedCpuModel, type CpuSnapshot } from './host-cpu';
import { parseRuntimeNetwork, runtimeNetworkRates, type RuntimeNetworkSnapshot } from './runtime-network';
import { freshSentinelSample, readSentinelSystemReadings } from './sentinel-system-readings';

const safe = (value: number | undefined | null) => (typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null);

const DISK_TTL_MS = 10_000;
const DISK_RETRY_MS = 2_000;
const DISK_STALE_LIMIT_MS = 30_000;
const DISK_PROBE_DEADLINE_MS = 30_000;
const NETWORK_TTL_MS = 1_000;
const NETWORK_RETRY_MS = 2_000;
const NETWORK_STALE_LIMIT_MS = 30_000;
const NETWORK_PROBE_DEADLINE_MS = 15_000;

type ProbeFreshness = 'current' | 'refreshing' | 'stale' | 'unavailable';

@Injectable()
export class SystemService {
  private previousHostCpu: CpuSnapshot | null = null;
  private previousHostCpuAt: number | null = null;
  private physicalCores?: Promise<number | null>;
  private lastHostReadingsAt: number | null = null;
  private previousRuntimeNetwork: RuntimeNetworkSnapshot | null = null;
  private networkInterface: { expiresAt: number; name: string } | null = null;
  private telemetryCache: { expiresAt: number; result: Awaited<ReturnType<SystemService['readTelemetry']>> } | null = null;
  private telemetryInFlight: Promise<Awaited<ReturnType<SystemService['readTelemetry']>>> | null = null;
  private disksCache: { sampledAt: number; expiresAt: number; result: NativeFilesystemEntry[] } | null = null;
  private disksInFlight: { startedAt: number; promise: Promise<NativeFilesystemEntry[]> } | null = null;
  private disksRetryAt = 0;
  private networkCache: { sampledAt: number; expiresAt: number; result: Awaited<ReturnType<SystemService['readRuntimeNetwork']>> } | null = null;
  private networkInFlight: { startedAt: number; promise: Promise<Awaited<ReturnType<SystemService['readRuntimeNetwork']>>> } | null = null;
  private networkRetryAt = 0;

  constructor(
    private readonly config: ConfigurationService,
    private readonly filesystem: FilesystemService,
    private readonly hostMemory: HostMemoryService,
  ) {}

  public async getSystemLoad() {
    const sample = await this.getTelemetry();
    const { totalBytes: total, availableBytes: available, scope } = sample.memory;
    if (total === null || total <= 0 || available === null || scope === 'unavailable')
      throw new ServiceUnavailableException('Memory usage is temporarily unavailable');
    const memResult = { total, used: total - available, source: scope === 'host-proc' ? ('host' as const) : scope };
    const [disk0] = sample.filesystems;

    const diskFree = Math.round((disk0?.availableBytes ?? 0) / 1024 / 1024 / 1024);
    const diskSize = Math.round((disk0?.sizeBytes ?? 0) / 1024 / 1024 / 1024);
    const diskUsed = diskSize - diskFree;
    const percentUsed = diskSize > 0 ? Math.round((diskUsed / diskSize) * 100) : 0;

    const memoryTotal = Math.round(Number(memResult.total) / 1024 / 1024 / 1024);
    const percentUsedMemory = memResult.total > 0 ? Math.round((memResult.used / memResult.total) * 1000) / 10 : 0;

    return {
      diskUsed: diskUsed || 0,
      diskSize: diskSize || 0,
      percentUsed: percentUsed || 0,
      diskStatus: sample.filesystemStatus,
      cpuLoad: sample.cpu.totalPercent || 0,
      memoryTotal: memoryTotal || 0,
      percentUsedMemory: percentUsedMemory || 0,
      memorySource: memResult.source,
    };
  }

  public async getTelemetry(forView: 'live' | 'history' = 'live') {
    if (forView === 'live') this.refreshDisks();
    if (this.telemetryCache && Date.now() < this.telemetryCache.expiresAt) return this.telemetryCache.result;
    if (!this.telemetryInFlight) {
      const startedAt = Date.now();
      this.telemetryInFlight = this.readTelemetry()
        .then((result) => {
          this.telemetryCache = { expiresAt: startedAt + 1000, result };
          return result;
        })
        .finally(() => {
          this.telemetryInFlight = null;
        });
    }
    return this.telemetryInFlight;
  }

  private refreshDisks() {
    const now = Date.now();
    if ((this.disksCache && now < this.disksCache.expiresAt) || now < this.disksRetryAt || this.disksInFlight) return;
    const startedAt = now;
    const promise = Promise.resolve()
      .then(() => nativeSystemProbes.fsSize())
      .then(
        (result) => {
          const completedAt = Date.now();
          this.disksCache = { sampledAt: completedAt, expiresAt: completedAt + DISK_TTL_MS, result };
          this.disksRetryAt = 0;
          return result;
        },
        () => {
          this.disksRetryAt = Date.now() + DISK_RETRY_MS;
          return [];
        },
      )
      .finally(() => {
        this.disksInFlight = null;
      });
    this.disksInFlight = { startedAt, promise };
  }

  private refreshNetwork() {
    const now = Date.now();
    if ((this.networkCache && now < this.networkCache.expiresAt) || now < this.networkRetryAt || this.networkInFlight) return;
    const startedAt = now;
    const promise = Promise.resolve()
      .then(() => this.readRuntimeNetwork())
      .then(
        (result) => {
          const completedAt = Date.now();
          if (completedAt - startedAt >= NETWORK_PROBE_DEADLINE_MS) this.previousRuntimeNetwork = null;
          this.networkCache = { sampledAt: completedAt, expiresAt: completedAt + NETWORK_TTL_MS, result };
          this.networkRetryAt = 0;
          return result;
        },
        () => {
          this.previousRuntimeNetwork = null;
          this.networkRetryAt = Date.now() + NETWORK_RETRY_MS;
          return [];
        },
      )
      .finally(() => {
        this.networkInFlight = null;
      });
    this.networkInFlight = { startedAt, promise };
  }

  private async readRuntimeNetwork() {
    try {
      const counters = parseRuntimeNetwork(await fs.readFile('/proc/net/dev', 'utf8'));
      if (!counters.size) throw new Error('No runtime network counters');
      if (!this.networkInterface || Date.now() >= this.networkInterface.expiresAt) {
        this.networkInterface = { name: await nativeSystemProbes.networkInterfaceDefault().catch(() => ''), expiresAt: Date.now() + 10000 };
      }
      const current =
        counters.get(this.networkInterface.name) ?? [...counters.values()].find((item) => item.iface !== 'lo') ?? counters.values().next().value;
      if (!current) return [];
      const snapshot = { ...current, at: performance.now() };
      const reading = runtimeNetworkRates(this.previousRuntimeNetwork, snapshot);
      this.previousRuntimeNetwork = snapshot;
      return [reading];
    } catch {
      this.previousRuntimeNetwork = null;
      return nativeSystemProbes.networkStats();
    }
  }

  private readDiskSnapshot(now: number): {
    result: NativeFilesystemEntry[];
    status: ProbeFreshness;
    sampledAt?: string;
  } {
    const inFlightFresh = this.disksInFlight !== null && now - this.disksInFlight.startedAt < DISK_PROBE_DEADLINE_MS;
    if (this.disksCache && now < this.disksCache.expiresAt) {
      return {
        result: this.disksCache.result,
        status: this.disksCache.result.length ? 'current' : inFlightFresh ? 'refreshing' : 'unavailable',
        sampledAt: new Date(this.disksCache.sampledAt).toISOString(),
      };
    }
    if (this.disksCache?.result.length && now - this.disksCache.sampledAt < DISK_STALE_LIMIT_MS) {
      return {
        result: this.disksCache.result,
        status: inFlightFresh ? 'refreshing' : 'stale',
        sampledAt: new Date(this.disksCache.sampledAt).toISOString(),
      };
    }
    return {
      result: [],
      status: inFlightFresh ? 'refreshing' : 'unavailable',
      ...(this.disksCache ? { sampledAt: new Date(this.disksCache.sampledAt).toISOString() } : {}),
    };
  }

  private readNetworkSnapshot(now: number): {
    result: Awaited<ReturnType<SystemService['readRuntimeNetwork']>>;
    status: ProbeFreshness;
    sampledAt?: string;
  } {
    const inFlightFresh = this.networkInFlight !== null && now - this.networkInFlight.startedAt < NETWORK_PROBE_DEADLINE_MS;
    if (
      this.networkCache &&
      (now < this.networkCache.expiresAt || (this.networkCache.result.length > 0 && now - this.networkCache.sampledAt <= 2000))
    ) {
      return {
        result: this.networkCache.result,
        status: this.networkCache.result.length ? 'current' : inFlightFresh ? 'refreshing' : 'unavailable',
        sampledAt: new Date(this.networkCache.sampledAt).toISOString(),
      };
    }
    if (this.networkCache?.result.length && now - this.networkCache.sampledAt < NETWORK_STALE_LIMIT_MS) {
      return {
        result: this.networkCache.result,
        status: inFlightFresh ? 'refreshing' : 'stale',
        sampledAt: new Date(this.networkCache.sampledAt).toISOString(),
      };
    }
    return {
      result: [],
      status: inFlightFresh ? 'refreshing' : 'unavailable',
      ...(this.networkCache ? { sampledAt: new Date(this.networkCache.sampledAt).toISOString() } : {}),
    };
  }

  private async readCpuInformation() {
    try {
      const mounted = await this.filesystem.readTextFile('/host/proc/cpuinfo');
      if (mounted?.trim()) return mounted;
    } catch {
      // Older installations mounted host CPU counters without cpuinfo.
    }
    return fs.readFile('/proc/cpuinfo', 'utf8');
  }

  /** Read once: the chip stays the same while the server runs. */
  private readPhysicalCores() {
    this.physicalCores ??= this.readCpuInformation().then(reportedCpuCores, () => null);
    return this.physicalCores;
  }

  private async readLegacyHostSystem() {
    const [cpuStatResult, uptimeResult, memoryResult, cpuInfoResult] = await Promise.allSettled([
      this.filesystem.readTextFile('/host/proc/stat'),
      this.filesystem.readTextFile('/host/proc/uptime'),
      this.hostMemory.getMemory(),
      this.readCpuInformation(),
    ]);

    const hostCounters = cpuStatResult.status === 'fulfilled' && cpuStatResult.value ? parseHostCpuStat(cpuStatResult.value) : null;
    const now = Date.now();
    if (this.previousHostCpuAt !== null && (now - this.previousHostCpuAt > 30_000 || now < this.previousHostCpuAt)) this.previousHostCpu = null;
    const hostCpu = hostCounters?.has('cpu') ? cpuUsage(this.previousHostCpu, hostCounters) : null;
    this.previousHostCpu = hostCounters?.has('cpu') ? hostCounters : null;
    this.previousHostCpuAt = hostCounters?.has('cpu') ? now : null;
    const runtimeCpu = hostCpu ? null : await nativeSystemProbes.currentLoad().catch(() => null);
    const uptime = uptimeResult.status === 'fulfilled' && uptimeResult.value ? Number(uptimeResult.value.split(/\s+/)[0]) : null;
    const memory: HostMemory | null = memoryResult.status === 'fulfilled' ? memoryResult.value : null;
    const memoryScope = memory?.source === 'host' ? 'host-proc' : (memory?.source ?? 'unavailable');
    const clock = reportedCpuClockGHz(cpuInfoResult.status === 'fulfilled' ? cpuInfoResult.value : null);
    const model = reportedCpuModel(cpuInfoResult.status === 'fulfilled' ? cpuInfoResult.value : null);
    return {
      sampledAt: Date.now(),
      cpu: {
        scope: hostCpu ? 'host-proc' : 'runtime',
        ...(model ? { model } : {}),
        totalPercent: safe(hostCpu?.totalPercent ?? runtimeCpu?.currentLoad),
        perCorePercent: hostCpu?.perCorePercent ?? runtimeCpu?.cpus.map((core) => safe(core.load)) ?? [],
        uptimeSeconds: safe(uptime ?? nativeSystemProbes.uptimeSeconds()),
        ...(clock === null ? {} : { reportedClockGHz: clock }),
      },
      memory: {
        scope: memoryScope as MemoryScope,
        totalBytes: safe(memory?.total),
        availableBytes: memory ? safe(memory.total - memory.used) : null,
        swapTotalBytes: safe(memory?.swapTotal),
        swapFreeBytes: safe(memory?.swapFree),
      },
    };
  }

  private async readHostSystem() {
    const preferred = await readSentinelSystemReadings();
    if (preferred && (this.lastHostReadingsAt === null || preferred.sampledAt >= this.lastHostReadingsAt))
      return { source: 'sentinel' as const, sample: preferred };
    return { source: 'legacy' as const, sample: await this.readLegacyHostSystem() };
  }

  private async readTelemetry() {
    // Blocked filesystem or network probes must never hold the CPU/memory sample or launch duplicate probes.
    this.refreshNetwork();
    const host = await this.readHostSystem();
    const now = Date.now();
    const disk = this.readDiskSnapshot(now);
    const network = this.readNetworkSnapshot(now);
    const preferred = host.source === 'sentinel' && freshSentinelSample(host.sample.sampledAt);
    const system = host.source === 'sentinel' && !preferred ? await this.readLegacyHostSystem() : host.sample;
    if (preferred) {
      // A return to the legacy provider needs a new baseline, not an interval across two providers.
      this.previousHostCpu = this.previousHostCpuAt = null;
    }
    this.lastHostReadingsAt = system.sampledAt;
    const cores = await this.readPhysicalCores();
    return {
      sampledAt: new Date(system.sampledAt).toISOString(),
      cpu: { ...system.cpu, ...(cores === null ? {} : { cores }) },
      memory: system.memory,
      filesystemStatus: disk.status,
      ...(disk.sampledAt ? { filesystemsSampledAt: disk.sampledAt } : {}),
      filesystems: disk.result
        .filter((item) => safe(item.size) !== null)
        .map((item) => ({
          mount: item.mount,
          filesystem: item.fs,
          sizeBytes: safe(item.size),
          usedBytes: safe(item.used),
          availableBytes: safe(item.available),
          scope: 'runtime',
        })),
      networkStatus: network.status,
      ...(network.sampledAt ? { networkSampledAt: network.sampledAt } : {}),
      network: network.result.map((interfaceStats) => ({
        interface: interfaceStats.iface,
        rxBytesPerSecond: network.status === 'current' ? safe(interfaceStats.rx_sec) : null,
        txBytesPerSecond: network.status === 'current' ? safe(interfaceStats.tx_sec) : null,
        receivedBytes: safe(interfaceStats.rx_bytes),
        transmittedBytes: safe(interfaceStats.tx_bytes),
        scope: 'runtime',
      })),
    };
  }

  public async getLocalCertificate() {
    const { dataDir } = this.config.get('directories');
    try {
      for (const name of ['ca.pem', 'cert.pem']) {
        const filePath = `${dataDir}/traefik/tls/${name}`;
        if (!(await this.filesystem.isFile(filePath))) continue;
        const file = await this.filesystem.readTextFile(filePath);
        if (file && file.length <= 65536) {
          const blocks = file.match(/-----BEGIN CERTIFICATE-----\r?\n[A-Za-z0-9+/=\r\n]+-----END CERTIFICATE-----/g);
          if (blocks?.length === 1 && blocks[0]) {
            const root = new X509Certificate(blocks[0]);
            if (root.ca && root.subject === root.issuer && root.verify(root.publicKey)) return root.toString();
          }
        }
        // An invalid current root must not expose another file as the trust certificate.
        break;
      }
    } catch {
      // Certificate parse and read failures must not expose file contents or server paths.
    }
    throw new NotFoundException('The local HTTPS certificate is not available. Finish certificate setup on the server, then try again.');
  }
}
