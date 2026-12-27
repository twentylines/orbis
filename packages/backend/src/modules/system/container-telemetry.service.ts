import { Inject, Injectable } from '@nestjs/common';
import type Dockerode from 'dockerode';
import type { ContainerReading, ContainerTelemetry } from '@runtipi/common/schemas';
import { orbisServiceLabel } from '@runtipi/common/schemas/container-telemetry';
import { AppsRepository } from '../apps/apps.repository';
import { DOCKERODE } from '../docker/docker.module';
import { awaitedHelpers, completedService } from '../docker/finished-containers';

const safe = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null);
const safeInteger = (value: unknown, minimum = 0, maximum = Number.MAX_SAFE_INTEGER) =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= minimum && value <= maximum ? value : null;

function checkTime(value: unknown) {
  if (typeof value !== 'string' || value.length > 40 || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/.test(value))
    return null;
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) && timestamp > 0 && timestamp <= Date.now() + 5000 ? new Date(timestamp).toISOString() : null;
}

function healthcheckIssue(output: unknown): NonNullable<ContainerReading['readiness']>['lastCheckIssue'] {
  if (typeof output !== 'string') return null;
  const text = output.slice(0, 4096);
  if (/curl: \(6\)|could not resolve|name or service not known|EAI_AGAIN/i.test(text)) return 'dns';
  if (/curl: \(28\)|timed? out|healthcheck exceeded timeout/i.test(text)) return 'timeout';
  if (/curl: \(7\)|connection refused|ECONNREFUSED|failed to connect|could not connect to server/i.test(text)) return 'connection';
  if (/permission denied|operation not permitted/i.test(text)) return 'permission';
  if (/HTTP\/\S+\s+(?:401|403)\b|\bUnauthorized\b|\bForbidden\b/i.test(text)) return 'http-auth';
  if (/curl: \(22\)|HTTP\/\S+\s+[45]\d\d\b/i.test(text)) return 'http-error';
  if (/command not found|executable (?:file )?not found/i.test(text)) return 'command-missing';
  return null;
}

function healthcheckPort(test: string[] | undefined) {
  if (!Array.isArray(test) || test.length > 16 || test.some((part) => typeof part !== 'string' || part.length > 4096)) return null;
  const ports = new Set<number>();
  for (const match of test.join('\n').matchAll(/(?:^|[\s/'"])(?:localhost|127\.0\.0\.1|\[::1\]):([^/\s'"?&#;|)]+)/g)) {
    if (!match[1] || !/^\d{1,5}$/.test(match[1])) return null;
    const port = safeInteger(Number(match[1]), 1, 65535);
    if (port === null) return null;
    ports.add(port);
  }
  return ports.size === 1 ? [...ports][0] : null;
}

function configuredPort(environment: string[] | undefined) {
  for (let index = (environment?.length ?? 0) - 1; index >= 0; index--) {
    const entry = environment?.[index];
    if (typeof entry !== 'string' || !entry.startsWith('PORT=')) continue;
    const setting = entry.slice(5);
    return /^\d{1,5}$/.test(setting) ? safeInteger(Number(setting), 1, 65535) : null;
  }
  return null;
}

export function containerReadiness(inspection: Dockerode.ContainerInspectInfo): NonNullable<ContainerReading['readiness']> {
  const health = inspection.State.Health;
  const lastCheck = Array.isArray(health?.Log) ? health.Log.at(-1) : undefined;
  const interval = safeInteger(inspection.Config?.Healthcheck?.Interval, 1);
  const startPeriod = safeInteger(inspection.Config?.Healthcheck?.StartPeriod);
  const exitCode = safeInteger(lastCheck?.ExitCode, -2147483648, 2147483647);
  const failed = (health?.Status === 'unhealthy' || health?.Status === 'starting') && exitCode !== null && exitCode !== 0;
  return {
    failingStreak: safeInteger(health?.FailingStreak),
    lastCheckExitCode: exitCode,
    lastCheckAt: checkTime(lastCheck?.End),
    intervalSeconds: interval === null ? null : interval / 1_000_000_000,
    startPeriodSeconds: startPeriod === null ? null : startPeriod / 1_000_000_000,
    oomKilled: typeof inspection.State.OOMKilled === 'boolean' ? inspection.State.OOMKilled : null,
    restartCount: safeInteger(inspection.RestartCount),
    lastCheckIssue: failed ? healthcheckIssue(lastCheck?.Output) : null,
    healthcheckPort: failed ? healthcheckPort(inspection.Config?.Healthcheck?.Test) : null,
    configuredPort: failed ? configuredPort(inspection.Config?.Env) : null,
  };
}

export function containerUsage(stats: Dockerode.ContainerStats, previous?: Pick<Dockerode.ContainerStats, 'cpu_stats'>) {
  const current = stats.cpu_stats;
  const prior = previous?.cpu_stats ?? stats.precpu_stats;
  const currentCpu = safe(current?.cpu_usage?.total_usage);
  const priorCpu = safe(prior?.cpu_usage?.total_usage);
  const currentHost = safe(current?.system_cpu_usage);
  const priorHost = safe(prior?.system_cpu_usage);
  const cpuCount = (sample: typeof current) => safeInteger(sample?.online_cpus, 1) ?? safeInteger(sample?.cpu_usage?.percpu_usage?.length, 1);
  const currentCount = cpuCount(current);
  const previousCount = cpuCount(prior);
  const delta = currentCpu !== null && priorCpu !== null ? currentCpu - priorCpu : null;
  const systemDelta = currentHost !== null && priorHost !== null ? currentHost - priorHost : null;
  // system_cpu_usage already aggregates all host logical CPUs, independent of a container's quota.
  const cpuPercent =
    priorHost !== null &&
    priorHost > 0 &&
    delta !== null &&
    systemDelta !== null &&
    delta >= 0 &&
    systemDelta > 0 &&
    delta <= systemDelta &&
    (currentCount === null || previousCount === null || currentCount === previousCount)
      ? safe((delta / systemDelta) * 100)
      : null;
  const memory = stats.memory_stats;
  const cache = memory?.stats?.total_inactive_file ?? memory?.stats?.inactive_file ?? memory?.stats?.cache ?? 0;
  const usage = safe(memory?.usage);
  const memoryBytes = usage === null || cache > usage ? null : usage - (safe(cache) ?? 0);
  const networks = Object.values(stats.networks ?? {});
  const sumNetwork = (key: 'rx_bytes' | 'tx_bytes') => (networks.length ? networks.reduce((sum, item) => sum + (safe(item[key]) ?? 0), 0) : null);
  const block = stats.blkio_stats?.io_service_bytes_recursive;
  const sumBlock = (op: string) =>
    block ? block.filter((item) => item.op.toLowerCase() === op).reduce((sum, item) => sum + (safe(item.value) ?? 0), 0) : null;
  return {
    cpuPercent,
    memoryBytes,
    memoryLimitBytes: safe(memory?.limit),
    receivedBytes: sumNetwork('rx_bytes'),
    transmittedBytes: sumNetwork('tx_bytes'),
    blockReadBytes: sumBlock('read'),
    blockWriteBytes: sumBlock('write'),
  };
}

type ContainerIdentity = Pick<ContainerReading, 'id' | 'name' | 'appUrn' | 'service' | 'state'>;

type ContainerInventory = {
  selected: ContainerIdentity[];
  runningIds: Set<string>;
  omitted: number;
};

type HealthSample = {
  expiresAt: number;
  inventory: Promise<ContainerInventory>;
  readings: Promise<ContainerTelemetry>;
};

const unavailable = (): ContainerTelemetry => ({ sampledAt: new Date().toISOString(), available: false, containers: [], omitted: 0 });
const emptyUsage = {
  cpuPercent: null,
  memoryBytes: null,
  memoryLimitBytes: null,
  receivedBytes: null,
  transmittedBytes: null,
  blockReadBytes: null,
  blockWriteBytes: null,
  statsAvailable: false,
};

async function sampleContainers(containers: ContainerIdentity[], read: (info: ContainerIdentity) => Promise<void>) {
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(4, containers.length) }, async () => {
      while (next < containers.length) {
        const info = containers[next++];
        if (info) await read(info);
      }
    }),
  );
}

@Injectable()
export class ContainerTelemetryService {
  private health?: HealthSample;
  private metrics?: { expiresAt: number; value: ContainerTelemetry };
  private pendingMetrics?: Promise<ContainerTelemetry>;
  private previous = new Map<string, Pick<Dockerode.ContainerStats, 'cpu_stats'>>();

  constructor(
    @Inject(DOCKERODE) private readonly docker: Dockerode,
    private readonly apps: AppsRepository,
  ) {}

  async read(view: 'health' | 'metrics' = 'metrics'): Promise<ContainerTelemetry> {
    if (view === 'health') return this.healthSample().readings;
    if (this.metrics && this.metrics.expiresAt > Date.now()) return this.metrics.value;
    this.pendingMetrics ??= this.sampleMetrics(this.healthSample(), AbortSignal.timeout(4000))
      .then((value) => {
        this.metrics = { value, expiresAt: Date.now() + 5000 };
        return value;
      })
      .finally(() => {
        this.pendingMetrics = undefined;
      });
    return this.pendingMetrics;
  }

  private healthSample(): HealthSample {
    if (this.health && this.health.expiresAt > Date.now()) return this.health;
    const signal = AbortSignal.timeout(4000);
    const inventory = this.readInventory(signal);
    const sample: HealthSample = {
      inventory,
      expiresAt: Number.POSITIVE_INFINITY,
      readings: this.sampleHealth(inventory, signal).then((value) => {
        sample.expiresAt = Date.now() + 5000;
        return value;
      }),
    };
    this.health = sample;
    return sample;
  }

  private async readInventory(signal: AbortSignal): Promise<ContainerInventory> {
    const listOptions = { all: true, abortSignal: signal };
    const [all, apps] = await Promise.all([this.docker.listContainers(listOptions), this.apps.getApps('names')]);
    const projects = new Map(apps.map((app) => [`${app.appName}_${app.appStoreSlug}`, `${app.appName}:${app.appStoreSlug}`]));
    const selected = all.slice(0, 200).map((info) => ({
      id: info.Id,
      name: info.Names[0]?.replace(/^\//, '') ?? info.Id.slice(0, 12),
      appUrn: info.Labels['runtipi.appurn'] ?? projects.get(info.Labels['com.docker.compose.project'] ?? '') ?? null,
      service: info.Labels['com.docker.compose.service'] ?? null,
      state: info.State,
    }));
    return {
      selected,
      runningIds: new Set(all.filter((item) => item.State === 'running').map((item) => item.Id)),
      omitted: all.length - selected.length,
    };
  }

  private async sampleHealth(inventory: Promise<ContainerInventory>, signal: AbortSignal): Promise<ContainerTelemetry> {
    try {
      const { selected, omitted } = await inventory;
      const readings: ContainerReading[] = [];
      const awaited = new Set<string>();
      const completed: { reading: ContainerReading; service: string }[] = [];
      const inspectOptions = { size: false, abortSignal: signal };
      await sampleContainers(selected, async (info) => {
        const inspection = signal.aborted
          ? null
          : await this.docker
              .getContainer(info.id)
              .inspect(inspectOptions)
              .catch(() => null);
        const dockerHealth = inspection?.State.Health?.Status;
        const health =
          dockerHealth === 'healthy' || dockerHealth === 'unhealthy' || dockerHealth === 'starting'
            ? dockerHealth
            : inspection
              ? 'not-configured'
              : 'unknown';
        const reading: ContainerReading = {
          ...info,
          displayName: orbisServiceLabel(info),
          state: inspection?.State.Status ?? info.state,
          health,
          readiness: inspection ? containerReadiness(inspection) : null,
          ...emptyUsage,
        };
        readings.push(reading);
        if (!inspection) return;
        awaitedHelpers([inspection.Config?.Labels], awaited);
        const service = reading.appUrn && completedService(inspection);
        if (service) completed.push({ reading, service });
      });
      for (const { reading, service } of completed) {
        if (awaited.has(service)) reading.finished = true;
      }
      return {
        sampledAt: new Date().toISOString(),
        available: true,
        containers: readings.sort((left, right) => left.name.localeCompare(right.name)),
        omitted,
      };
    } catch {
      return unavailable();
    }
  }

  private async sampleMetrics(health: HealthSample, signal: AbortSignal): Promise<ContainerTelemetry> {
    const [base, usage] = await Promise.all([health.readings, this.sampleUsage(health.inventory, signal)]);
    if (!base.available) {
      this.previous.clear();
      return base;
    }
    return {
      ...base,
      sampledAt: new Date().toISOString(),
      containers: base.containers.map((container) => {
        const reading = usage.get(container.id);
        return reading ? { ...container, ...reading, statsAvailable: true } : container;
      }),
    };
  }

  private async sampleUsage(inventory: Promise<ContainerInventory>, signal: AbortSignal) {
    const usage = new Map<string, ReturnType<typeof containerUsage>>();
    try {
      const { runningIds, selected } = await inventory;
      for (const id of this.previous.keys()) if (!runningIds.has(id)) this.previous.delete(id);
      const statsOptions = { stream: false as const, 'one-shot': true, abortSignal: signal };
      await sampleContainers(
        selected.filter((item) => item.state === 'running'),
        async (info) => {
          if (signal.aborted) return;
          const stats = await this.docker
            .getContainer(info.id)
            .stats(statsOptions)
            .catch(() => null);
          if (!stats) return;
          usage.set(info.id, containerUsage(stats, this.previous.get(info.id)));
          this.previous.set(info.id, { cpu_stats: stats.cpu_stats });
        },
      );
    } catch {
      this.previous.clear();
    }
    return usage;
  }
}
