import { Injectable, type CallHandler, type ExecutionContext, type NestInterceptor } from '@nestjs/common';
import { tap } from 'rxjs';
import type { Request } from 'express';
import { taskAttentionKey, type TaskRecord } from '@runtipi/common/schemas/task-history';
import { isRecord } from '@/common/values';
import { ConfigurationService } from '@/core/config/configuration.service';
import { appStatus, serverAddresses } from '../agent-access/addresses';
import { hideSecretsDeep } from '../agent-access/agent-secrets';
import { pick, type InstalledApp } from '../agent-access/agent-tools';
import { cards, homeIds, isCard, type Preferences, tileId, wallpaperView, type Workspace } from '../agent-access/desk';
import { laneSummary } from '../agent-access/memory-lane-tools';
import type { WidgetPlaceContent } from '@runtipi/common/schemas/widgets';

const paths = new Set([
  '/apps/installed',
  '/system/load',
  '/desktop-preferences',
  '/themes/mine',
  '/widgets/places',
  '/system-backups/history',
  '/system-backups',
  '/tasks',
  '/tasks/attention',
  '/host-updates/status',
  '/system/orbis-release',
  '/system/orbis-release-channels',
  '/system/platform-access',
  '/system/platform-access/apps',
]);
type Sample = { at: number; value: unknown };
type Values = Record<string, unknown>;
const rows = (value: unknown) => (Array.isArray(value) ? value.filter(isRecord) : []);

function project(path: string, value: Values) {
  switch (path) {
    case '/system/load':
      return {
        ...(value.diskStatus === 'current' && Number(value.diskSize) > 0 && { diskGiB: value.diskSize, diskUsedPercent: value.percentUsed }),
        ...(Number(value.memoryTotal) > 0 && {
          memoryGiB: value.memoryTotal,
          memoryUsedPercent: value.percentUsedMemory,
          source: value.memorySource,
        }),
      };
    case '/apps/installed':
      return {
        omitted: Boolean(value.omitted),
        items: rows(value.installed)
          .slice(0, 31)
          .map(({ app, info, metadata }) => ({
            app: pick(app, [
              'status',
              'openPort',
              'port',
              'domain',
              'exposed',
              'exposedLocal',
              'enableAuth',
              'ignoredVersion',
              'version',
              'pendingRestart',
            ]),
            info: pick(info, ['urn', 'name', 'version', 'port', 'dynamic_config', 'url_suffix', 'https', 'no_gui']),
            metadata: pick(metadata, ['localSubdomain', 'latestVersion']),
          })),
      };
    case '/desktop-preferences':
      return {
        ...pick(value, ['preset', 'mode', 'serverName', 'density']),
        wallpaper: wallpaperView({ preferences: value as Preferences }).picture,
        workspace: value.workspace,
      };
    case '/widgets/places':
      return isRecord(value.places) ? value.places.home : undefined;
    case '/system-backups/history':
      return laneSummary(value);
    case '/themes/mine':
      return pick(value, ['theme', 'mode', 'scheme']);
    case '/system-backups':
      return (
        rows(value.jobs)
          .filter((job) => job.status === 'succeeded')
          .map((job) => job.createdAt)
          .sort((a, b) => Number(a) - Number(b))
          .at(-1) ?? null
      );
    case '/tasks':
      return rows(value.tasks).flatMap((task) => {
        const key = taskAttentionKey(task as TaskRecord);
        return key ? [{ key, ...pick(task, ['appUrn', 'action', 'status']) }] : [];
      });
    case '/tasks/attention':
      return value.keys;
    case '/host-updates/status':
      return pick(value, ['currentTag', 'coreState', 'restartRequired']);
    case '/system/orbis-release':
      return { tag: value.tag, packageReady: !!value.imageManifestUrl };
    case '/system/orbis-release-channels':
      return pick(value, ['current', 'installedVersion']);
    case '/system/platform-access':
      return pick(value, ['state', 'dashboard', 'dashboardUrl']);
    case '/system/platform-access/apps':
      return value.apps;
  }
}

/** Home from its first tile to its last. Without the widgets it was not read yet. */
function homeSummary(workspace: Workspace, placed: unknown) {
  const home = (isRecord(placed) && Array.isArray(placed.widgets) ? placed : { widgets: [] }) as WidgetPlaceContent;
  const tiles = homeIds({ preferences: { workspace } as Preferences, home }).map((id) => {
    const widget = home.widgets.find(({ key }) => tileId(key) === id);
    return widget ? `${widget.widget} ${widget.size}` : isCard(id) ? cards[id].name : id;
  });
  const apps = workspace.pinnedApps ?? [];
  return {
    tiles: tiles.slice(0, 16),
    ...(placed === undefined && { widgets: 'unknown, see get_home' }),
    apps: workspace.showAllApps ? 'all' : apps.slice(0, 12),
    ...((tiles.length > 16 || apps.length > 12) && { more: true }),
  };
}

@Injectable()
export class AssistantOverview implements NestInterceptor {
  private readonly samples = new Map<number, Map<string, Sample>>();
  private generation = 0;
  constructor(private readonly config: ConfigurationService) {}
  intercept(context: ExecutionContext, next: CallHandler) {
    const request = context.switchToHttp().getRequest<Request>();
    if (request.user?.operator !== true || request.authMethod !== 'session') return next.handle();
    const path = request.path.replace(/^\/api\//, '/');
    if (request.method !== 'GET') {
      if (
        !/^\/(?:app-lifecycle|apps|widgets|desktop-preferences|themes|system-backups|backups|user-settings|host-updates|system\/platform-access|tasks)(?:\/|$)/.test(
          path,
        )
      )
        return next.handle();
      return next.handle().pipe(tap({ next: () => this.clear(), error: () => this.clear() }));
    }
    if (request.agent || !paths.has(path) || (path === '/system/orbis-release' && request.query?.channel !== undefined)) return next.handle();
    const id = request.user.id;
    const at = Date.now();
    const { generation } = this;
    return next.handle().pipe(
      tap((value) => {
        if (generation !== this.generation || at < (this.samples.get(id)?.get(path)?.at ?? 0)) return;
        if (!isRecord(value)) {
          this.samples.get(id)?.delete(path);
          return;
        }
        const samples = this.samples.get(id) ?? new Map<string, Sample>();
        samples.set(path, { at, value: project(path, value) });
        this.samples.set(id, samples);
      }),
    );
  }
  clear() {
    this.generation += 1;
    this.samples.clear();
  }
  read(id: number) {
    return this.summary(id, false);
  }
  snapshot(id: number) {
    try {
      const data = JSON.stringify(this.summary(id, true));
      return Buffer.byteLength(data) <= 1800 ? data : undefined;
    } catch {
      return undefined;
    }
  }
  private summary(id: number, brief: boolean) {
    const samples = this.samples.get(id);
    const observedAt: Record<string, number> = {};
    const get = (path: string) => {
      const sample = samples?.get(path);
      if (!sample || sample.at > Date.now() || Date.now() - sample.at >= (brief ? 30000 : 300000)) return undefined;
      observedAt[path] = sample.at;
      return sample.value;
    };
    const settings = this.config.get('userSettings');
    const inventory = get('/apps/installed') as { items: InstalledApp[]; omitted: boolean } | undefined;
    const apps = inventory?.items;
    const limit = brief ? 12 : 30;
    const routes = get('/system/platform-access/apps');
    const seen = get('/tasks/attention');
    const alerts = get('/tasks');
    const { workspace, ...look } = (brief ? {} : (get('/desktop-preferences') ?? {})) as Values;
    const access = get('/system/platform-access');
    const summary = {
      observedAt: brief ? undefined : observedAt,
      server: serverAddresses(settings, access).map((item) => item.url),
      ...(brief && { load: get('/system/load'), tailscale: isRecord(access) ? access.state : undefined }),
      look: Object.keys(look).length ? look : undefined,
      home: isRecord(workspace) ? homeSummary(workspace as Workspace, get('/widgets/places')) : undefined,
      memoryLane: brief ? undefined : get('/system-backups/history'),
      theme: brief ? undefined : get('/themes/mine'),
      lastSuccessfulServerBackup: get('/system-backups'),
      updates: {
        installed: process.env.ORBIS_VERSION,
        host: get('/host-updates/status'),
        latest: get('/system/orbis-release'),
        channel: get('/system/orbis-release-channels'),
      },
      ...(Array.isArray(alerts) && {
        warnings: rows(alerts)
          .filter((alert) => !Array.isArray(seen) || !seen.includes(alert.key))
          .slice(0, 5)
          .map(({ appUrn, action, status }) => [appUrn, action, status]),
      }),
      ...(apps && {
        apps: apps.slice(0, limit).map((found) => {
          const { app, info, metadata } = found;
          const { addresses } = appStatus(found, { settings, routes: isRecord(routes) ? routes : {}, tasks: new Map() });
          if (brief)
            return {
              app: info.urn,
              status: app?.status,
              version: info.version,
              urls: addresses.filter((item) => item.reachable !== false).map((item) => item.url),
              ...(app?.pendingRestart === true && { restartPending: true }),
            };
          return [
            info.urn,
            app?.status,
            addresses.find((item) => item.reachable !== false)?.url,
            ...(app?.pendingRestart ? ['restart pending'] : []),
            ...(Number(app?.version) < Number(metadata.latestVersion) && app?.ignoredVersion !== metadata.latestVersion ? ['update'] : []),
          ];
        }),
        moreApps: apps.length > limit || !!inventory?.omitted,
      }),
    };
    while (summary.apps?.length && Buffer.byteLength(JSON.stringify(summary)) > (brief ? 1700 : 4400)) {
      summary.apps.pop();
      summary.moreApps = true;
    }
    return hideSecretsDeep(summary);
  }
}
