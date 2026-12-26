import { LoggerService } from '@/core/logger/logger.service';
import { DesktopPreferencesService } from '@/modules/desktop-preferences/desktop-preferences.service';
import { HostUpdatesService } from '@/modules/host-updates/host-updates.service';
import { AppsService } from '@/modules/apps/apps.service';
import { ContainerTelemetryService } from '@/modules/system/container-telemetry.service';
import { HostTelemetryService } from '@/modules/system/host-telemetry.service';
import { OrbisReleaseChannelsService } from '@/modules/system/orbis-release-channels.service';
import { OrbisReleaseService } from '@/modules/system/orbis-release.service';
import { SystemService } from '@/modules/system/system.service';
import { TasksService } from '@/modules/tasks/tasks.service';
import { HttpException, Injectable, Optional } from '@nestjs/common';
import { taskIsActive, taskLabels, taskProgressLabel, taskStates } from '@runtipi/common/schemas/task-labels';
import { lists as listShapes, markPrefix } from '@runtipi/common/schemas/theme/registry';
import { type WidgetReading, type WidgetRow, type WidgetSourceName, type WidgetValue, widgetSources } from '@runtipi/common/schemas/widgets';
import { gt, valid } from 'semver';
import { MetricHistoryService } from '@/modules/system/metric-history.service';
import { readAiUsage } from './ai-usage';
import { type Contents, PlainFailure, SharedReading } from './shared-reading';

const day = 86_400_000;
const historyMinutes = 30;
const hostSteps: Record<string, string> = {
  downloading: 'Downloading',
  stopping: 'Stopping Orbis',
  snapshotting: 'Saving a copy',
  installing: 'Installing',
  starting: 'Starting',
  verifying: 'Checking',
  recovering: 'Going back',
};
/** "/mnt/media" is the "Media disk", and "/mnt/usb-drive" already says that it is one. */
const diskName = (mount: string) => {
  const name = mount.split('/').filter(Boolean).at(-1);
  if (!name) return 'System disk';
  const title = name[0]?.toUpperCase() + name.slice(1);
  return /dis[ck]|drive|nas|raid|usb|ssd|hdd/i.test(name) ? title : `${title} disk`;
};
/** A value that is not known is left out. A template can ask for that, and nobody sees a made-up zero. */
const known = (values: Record<string, WidgetValue | null | undefined>) =>
  Object.fromEntries(
    Object.entries(values).filter(([, value]) => value !== null && value !== undefined && (typeof value !== 'number' || Number.isFinite(value))),
  ) as Record<string, WidgetValue>;
const share = (part: number | null | undefined, whole: number | null | undefined) =>
  typeof part === 'number' && typeof whole === 'number' && whole > 0 && part >= 0 ? Math.min(100, (part / whole) * 100) : null;

/** The browser reads the clock and the account by itself. */
export type ServerSource = Exclude<WidgetSourceName, 'viewer'>;

type Installed = Awaited<ReturnType<AppsService['getInstalledApps']>>[number];
const hasUpdate = ({ app, metadata }: Installed) =>
  Number(app.version) < Number(metadata.latestVersion) && String(app.ignoredVersion) !== String(metadata.latestVersion);

@Injectable()
export class WidgetSourcesService {
  private readonly readings: Record<Exclude<ServerSource, 'updates'>, SharedReading>;
  private readonly updates: Record<'operator' | 'everyone', SharedReading>;

  constructor(
    private readonly logger: LoggerService,
    private readonly system: SystemService,
    private readonly host: HostTelemetryService,
    private readonly containers: ContainerTelemetryService,
    private readonly apps: AppsService,
    private readonly tasks: TasksService,
    private readonly releases: OrbisReleaseService,
    private readonly channels: OrbisReleaseChannelsService,
    @Optional() private readonly hostUpdates?: HostUpdatesService,
    @Optional() private readonly preferences?: DesktopPreferencesService,
    @Optional() private readonly history?: MetricHistoryService,
  ) {
    const shared = (name: ServerSource, load: () => Promise<Contents>) =>
      new SharedReading(widgetSources[name].every, load, (error) => this.explain(name, error));
    this.readings = {
      system: shared('system', () => this.readSystem()),
      history: shared('history', () => this.readHistory()),
      disks: shared('disks', () => this.readDisks()),
      apps: shared('apps', () => this.readApps()),
      tasks: shared('tasks', () => this.readTasks()),
      'ai-usage': shared('ai-usage', () => readAiUsage(process.env.ORBIS_HOST_SOCKET)),
    };
    this.updates = {
      operator: shared('updates', () => this.readUpdates(true)),
      everyone: shared('updates', () => this.readUpdates(false)),
    };
  }

  private explain(name: ServerSource, error: unknown) {
    if (error instanceof PlainFailure || error instanceof HttpException) return error.message;
    this.logger.error(`The widget source ${name} could not be read`, error);
    return `${widgetSources[name].label} could not be read. Orbis tries again by itself.`;
  }

  /** The caller has checked that this person may see the source. */
  async read(name: ServerSource, person: { id: number; operator: boolean }): Promise<WidgetReading> {
    if (name === 'updates') return this.updates[person.operator ? 'operator' : 'everyone'].read();
    const reading = await this.readings[name].read();
    if (name !== 'system' || !this.preferences || !Object.keys(reading.values).length) return reading;
    const { serverName } = await this.preferences.read(person.id);
    return { ...reading, values: { 'server.name': serverName, ...reading.values } };
  }

  private async readSystem(): Promise<Contents> {
    const [telemetry, host] = await Promise.all([this.system.getTelemetry(), this.host.read().catch(() => null)]);
    const { cpu, memory } = telemetry;
    const used = memory.totalBytes !== null && memory.availableBytes !== null ? memory.totalBytes - memory.availableBytes : null;
    const measured = host?.available && !host.stale ? host : null;
    const network = measured?.network.find(({ state, rxBytesPerSecond }) => state === 'up' && rxBytesPerSecond !== null);
    return {
      values: known({
        'cpu.percent': cpu.scope === 'host-proc' ? cpu.totalPercent : null,
        'memory.percent': share(used, memory.totalBytes),
        'memory.used': used,
        'memory.total': memory.totalBytes,
        'network.download': network?.rxBytesPerSecond,
        'network.upload': network?.txBytesPerSecond,
        'uptime.seconds': cpu.uptimeSeconds,
        'battery.percent': measured?.battery?.percent,
        'battery.charging': measured?.battery?.charging,
      }),
      lists: {},
    };
  }

  /** What the server writes down anyway. Nothing is measured for a widget. */
  private async readHistory(): Promise<Contents> {
    const points = (await this.history?.read('1h'))?.points ?? [];
    const minutes = points.map((point) => ({ minute: Math.round(Date.parse(point.at) / 60_000), point }));
    // A line across a time without readings would be made up, so it begins behind the last gap.
    const gap = minutes.reduce((last, { minute }, at) => (at > 0 && minute - (minutes[at - 1]?.minute ?? 0) > 2 ? at : last), 0);
    const recent = minutes.slice(gap).slice(-historyMinutes);
    const line = (field: 'cpu' | 'memory' | 'download' | 'upload') =>
      recent.flatMap(({ point }) => (point[field].average === null ? [] : [Math.round(point[field].average * 10) / 10]));
    return {
      values: {
        'cpu.history': recent.every(({ point }) => point.cpuScope === 'host-proc') ? line('cpu') : [],
        'memory.history': line('memory'),
        'download.history': line('download'),
        'upload.history': line('upload'),
      },
      lists: {},
    };
  }

  private async readDisks(): Promise<Contents> {
    const host = await this.host.read().catch(() => null);
    const found = host?.available && !host.stale && host.filesystems.length ? host.filesystems : (await this.system.getTelemetry()).filesystems;
    const disks = found
      .flatMap(({ mount, sizeBytes, usedBytes, availableBytes }) =>
        sizeBytes ? [{ mount, total: sizeBytes, used: usedBytes, free: availableBytes, percent: share(usedBytes, sizeBytes) }] : [],
      )
      .sort((left, right) => Number(right.mount === '/') - Number(left.mount === '/'));
    const main = disks[0];
    if (!main) throw new PlainFailure('The disks of this server cannot be read at the moment. Orbis tries again by itself.');
    return {
      values: known({ 'storage.percent': main.percent, 'storage.used': main.used, 'storage.free': main.free, 'storage.total': main.total }),
      lists: {
        disks: disks.slice(0, listShapes.disks.limit).map(({ mount, ...disk }) => known({ title: diskName(mount), ...disk })),
      },
    };
  }

  private async installed() {
    return (await this.apps.getInstalledApps({ includeDescription: false }))
      .filter(({ info }) => info.available)
      .sort((left, right) => left.info.name.localeCompare(right.info.name));
  }

  private async readApps(): Promise<Contents> {
    const [apps, containers] = await Promise.all([this.installed(), this.containers.read('health').catch(() => null)]);
    const found = containers?.available ? containers.containers : [];
    /** Only an app that somebody started should run. One that was stopped on purpose is not failing. */
    const failure = ({ app, info }: Installed) => {
      const own = app.status === 'running' ? found.filter(({ appUrn }) => appUrn === info.urn) : [];
      if (own.length && own.every(({ state }) => state === 'exited' || state === 'dead')) return 'Not running';
      return own.some(({ health }) => health === 'unhealthy') ? 'Not healthy' : null;
    };
    const row = ({ info }: Installed): WidgetRow => ({ id: info.urn, title: info.name, icon: info.urn });
    const attention = apps.flatMap((entry) => {
      const reason = entry.app.status === 'stopped' ? 'Stopped' : (failure(entry) ?? (hasUpdate(entry) ? 'Update available' : null));
      return reason ? [{ ...row(entry), reason }] : [];
    });
    return {
      values: {
        'apps.installed': apps.length,
        'apps.running': apps.filter(({ app }) => app.status === 'running').length,
        'apps.attention': attention.length,
        ...(containers?.available ? { 'apps.failing': apps.filter(failure).length } : {}),
      },
      lists: {
        apps: apps.slice(0, listShapes.apps.limit).map((entry) => ({
          ...row(entry),
          status: entry.app.status,
          off: entry.app.status !== 'running' || failure(entry) === 'Not running',
          ...(failure(entry) ? { level: 'warning' } : entry.app.status === 'running' ? { level: 'success' } : {}),
        })),
        attention: attention.slice(0, listShapes.attention.limit),
      },
    };
  }

  private async readUpdates(operator: boolean): Promise<Contents> {
    const installed = process.env.ORBIS_VERSION;
    const [apps, release, packages] = await Promise.all([
      this.installed(),
      process.env.ORBIS_INTERNAL_BUILD
        ? null
        : this.channels
            .read()
            .then(({ channel }) => this.releases.latest(channel))
            .catch(() => undefined),
      operator && this.hostUpdates ? this.hostUpdates.packages().catch(() => null) : null,
    ]);
    const orbis = Boolean(release?.imageManifestUrl && installed && valid(release.tag) && valid(installed) && gt(release.tag, installed));
    const updates = apps.filter(hasUpdate);
    const system = packages?.available ? (packages.packageCount ?? packages.packages?.length) : undefined;
    const rows: WidgetRow[] = [
      ...(orbis && release ? [{ title: 'Orbis', icon: `${markPrefix}orbis`, version: release.name || release.tag }] : []),
      ...updates.map(({ info, metadata }) => ({ title: info.name, icon: info.urn, version: metadata.latestDockerVersion })),
    ];
    return {
      values: known({
        'updates.available': updates.length + Number(orbis) + (system ?? 0),
        'updates.orbis': release === undefined ? null : orbis,
        'updates.system': system,
      }),
      lists: { updates: rows.slice(0, listShapes.updates.limit) },
    };
  }

  private async readTasks(): Promise<Contents> {
    const [{ tasks }, host] = await Promise.all([this.tasks.read(), this.hostUpdates?.status().catch(() => null)]);
    const job = host?.available ? host.job : null;
    const download = job?.phase === 'downloading' ? job.download : undefined;
    const nameOf = (task: (typeof tasks)[number]) => task.displayName ?? task.appUrn.split(':')[0] ?? '';
    const working: WidgetRow[] = [
      ...(job && ['queued', 'running', 'recovering'].includes(job.state)
        ? [
            known({
              title: 'Update',
              name: 'Orbis',
              icon: `${markPrefix}orbis`,
              step: hostSteps[job.phase ?? ''] ?? 'Preparing',
              percent: share(download?.currentBytes, download?.totalBytes),
            }),
          ]
        : []),
      ...tasks.filter(taskIsActive).map((task) => ({
        title: taskLabels[task.action],
        name: nameOf(task),
        icon: task.appUrn,
        step: taskProgressLabel(task) ?? taskStates[task.status],
      })),
    ];
    const failed = (status: (typeof tasks)[number]['status']) => ['failed', 'interrupted', 'unconfirmed'].includes(status);
    return {
      values: {
        'tasks.running': tasks.filter(taskIsActive).length,
        'tasks.failed': tasks.filter(({ status, updatedAt }) => failed(status) && Date.now() - Date.parse(updatedAt) < day).length,
      },
      lists: {
        working: working.slice(0, listShapes.working.limit),
        tasks: tasks.slice(0, listShapes.tasks.limit).map((task) => ({
          id: `task:${task.id}`,
          icon: task.appUrn,
          title: `${taskLabels[task.action]} ${nameOf(task)}`,
          status: taskStates[task.status],
          ...(failed(task.status) ? { level: 'error' } : task.status === 'succeeded' ? { level: 'success' } : {}),
          time: Date.parse(task.updatedAt),
        })),
      },
    };
  }
}
