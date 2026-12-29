import { interruptible } from '@/common/interruptible';
import { doorKey } from '@/common/door-key';
import { isRecord } from '@/common/values';
import { castAppUrn, createAppUrn } from '@/common/helpers/app-helpers';
import { pLimit } from '@/common/helpers/file-helpers';
import { ConfigurationService } from '@/core/config/configuration.service';
import { LoggerService } from '@/core/logger/logger.service';
import { SSEService } from '@/core/sse/sse.service';
import { Inject, Injectable, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import type Dockerode from 'dockerode';
import { readFile, rename, rm, writeFile } from 'node:fs/promises';
import { isIP } from 'node:net';
import path from 'node:path';
import { debounceTime, type Subscription } from 'rxjs';
import { AppFilesManager } from '../apps/app-files-manager';
import { AppsRepository } from '../apps/apps.repository';
import { DOCKERODE } from '../docker/docker.module';
import { dockerAppGroup, dockerAppHash } from '../docker-apps/docker-apps.model';
import { readHostSocket } from '../system/host-socket';
import { appNames, appTargets, mainService, ROUTES_FILE, routesFile, type AppRoute } from './tailnet-routes';

const nodeStates = [
  'not-installed',
  'unavailable',
  'disconnected',
  'needs-login',
  'needs-approval',
  'key-expired',
  'connecting',
  'connected',
] as const;
const dashboardStates = ['not-configured', 'unavailable', 'conflict', 'ready'] as const;
type Mode = 'lan' | 'custom-domain' | 'tailscale';
type AppReason = 'not-configured' | 'offline' | 'route-conflict' | 'no-web-interface' | 'app-stopped' | 'names-off';
type NativeNode = { hostname: string | null; version: string | null; addresses: string[] };
type DashboardStatus = {
  version: 1;
  state: (typeof nodeStates)[number];
  dashboard: (typeof dashboardStates)[number];
  dashboardUrl: string | null;
  appBaseUrl?: string;
  keyExpiresAt: string | null;
  dashboardSetup?: 'enable-https';
  appNames?: boolean;
  nativeInstalled?: true;
  nativeNode?: NativeNode;
};
type AppDestination = { state: 'ready'; url: string; reason: null } | { state: 'unavailable'; url: null; reason: AppReason };
export type PrivateTransport = 'tcp' | 'udp';
export type TransportEndpoint<T extends PrivateTransport> = { protocol: T; host: string; port: number };
type Routes = { apps: AppRoute[]; addresses: ReadonlyMap<string, string> };
type PrivateAppRoute = { appOrigin: string; dashboardOrigin: string; urn: string; requiresSignIn: boolean };

const unknownStatus = (): DashboardStatus => ({
  version: 1,
  state: 'unavailable',
  dashboard: 'unavailable',
  dashboardUrl: null,
  keyExpiresAt: null,
});
const unavailableApp = (reason: AppReason): AppDestination => ({ state: 'unavailable', url: null, reason });
const noRoutes: Routes = { apps: [], addresses: new Map() };
/** The ports that Host opens on the name of the server, one for each app. */
export const isDoorPort = (port: string) => /^21\d{3}$/.test(port);
const isPort = (value: unknown): value is number => typeof value === 'number' && Number.isInteger(value) && value > 0 && value < 65536;

function tailnetUrl(value: unknown): URL | null {
  if (typeof value !== 'string' || value.length > 512 || !value.startsWith('https://') || /[^!-~]|[\\?#]/.test(value)) return null;
  const url = URL.parse(value);
  if (!url || url.port === '0' || url.username || url.password || url.pathname.startsWith('//')) return null;
  const labels = url.hostname.split('.');
  return labels.length >= 4 && url.hostname.endsWith('.ts.net') && labels.every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))
    ? url
    : null;
}

function nativeNode(value: unknown): NativeNode | undefined {
  if (!isRecord(value)) return undefined;
  const hostname = typeof value.hostname === 'string' && tailnetUrl(`https://${value.hostname}`)?.hostname === value.hostname ? value.hostname : null;
  const version =
    typeof value.version === 'string' && value.version.length <= 80 && /^\d+\.\d+\.\d+[A-Za-z0-9.+-]*$/.test(value.version) ? value.version : null;
  const addresses = Array.isArray(value.addresses)
    ? [
        ...new Set(
          value.addresses.slice(0, 8).filter((address): address is string => {
            if (typeof address !== 'string' || address.length > 45) return false;
            const family = isIP(address);
            if (family === 6) return address.toLowerCase().startsWith('fd7a:115c:a1e0:');
            if (family !== 4) return false;
            const [first, second] = address.split('.').map(Number);
            return first === 100 && second !== undefined && second >= 64 && second <= 127;
          }),
        ),
      ]
    : [];
  return hostname || version || addresses.length ? { hostname, version, addresses } : undefined;
}

function dashboardStatus(value: unknown): DashboardStatus {
  if (!isRecord(value) || value.version !== 1) return unknownStatus();
  const state = nodeStates.find((item) => item === value.state);
  const dashboard = dashboardStates.find((item) => item === value.dashboard);
  if (!state || !dashboard) return unknownStatus();
  const url = state === 'connected' && dashboard === 'ready' ? tailnetUrl(value.dashboardUrl) : null;
  const key = value.keyExpiresAt;
  const keyExpiresAt =
    typeof key === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?(?:Z|[+-]\d\d:\d\d)$/.test(key) && Number.isFinite(Date.parse(key))
      ? key
      : null;
  const ready = url?.pathname === '/';
  const node = state === 'connected' ? nativeNode(value.nativeNode) : undefined;
  const base = dashboard === 'unavailable' ? tailnetUrl(value.appBaseUrl) : null;
  const appsOnly = base?.pathname === '/' && base.hostname === node?.hostname;
  return {
    version: 1,
    state,
    dashboard: dashboard === 'ready' && !ready ? 'unavailable' : dashboard,
    dashboardUrl: ready ? url.href : null,
    keyExpiresAt,
    ...(state === 'unavailable' && value.nativeInstalled === true ? { nativeInstalled: true } : {}),
    ...(node ? { nativeNode: node } : {}),
    ...(appsOnly ? { appBaseUrl: base.href } : {}),
    ...(ready || appsOnly ? { appNames: value.appNames === true } : {}),
    ...(state === 'connected' && dashboard === 'unavailable' && value.dashboardSetup === 'enable-https'
      ? { dashboardSetup: value.dashboardSetup }
      : {}),
  };
}

function modeForOrigin(origin: string | undefined, localDomain: string): Mode {
  const host = URL.parse(origin ?? '')
    ?.hostname.replace(/^\[|\]$/g, '')
    .replace(/\.$/, '');
  if (!host) return 'lan';
  const [first, second = 0] = isIP(host) === 4 ? host.split('.').map(Number) : [];
  if (host.endsWith('.ts.net') || (first === 100 && second >= 64 && second <= 127) || host.startsWith('fd7a:115c:a1e0:')) {
    return 'tailscale';
  }
  if (isIP(host) || !host.includes('.') || host.endsWith('.local') || host.endsWith('.lan') || host === localDomain.toLowerCase()) return 'lan';
  return 'custom-domain';
}

export function transportDestinations<T extends PrivateTransport>(value: unknown, dashboard: URL, protocol: T) {
  const result = new Map<string, TransportEndpoint<T>[]>();
  const records = isRecord(value) && value.version === 1 ? value[`${protocol}Endpoints`] : null;
  if (!isRecord(records) || Object.keys(records).length > 2048) return result;
  for (const [urn, given] of Object.entries(records)) {
    if (!Array.isArray(given)) continue;
    const ports = given.flatMap((item: unknown) =>
      isRecord(item) && item.protocol === protocol && item.host === dashboard.hostname && isPort(item.port) ? [item.port] : [],
    );
    const unique = [...new Set(ports)].sort((a, b) => a - b).slice(0, 32);
    if (unique.length)
      result.set(
        urn,
        unique.map((port) => ({ protocol, host: dashboard.hostname, port })),
      );
  }
  return result;
}

@Injectable()
export class PlatformAccessService implements OnModuleInit, OnModuleDestroy {
  private recentStatus?: { result: Promise<DashboardStatus>; expiresAt: number };
  private origins?: ReadonlyMap<string, AppRoute>;
  private syncing?: Promise<Routes>;
  private asked?: { body: string; dashboard: string; until: number; addresses: ReadonlyMap<string, string> };
  private changes?: Subscription;
  private daemon?: string;

  constructor(
    private readonly apps: AppsRepository,
    private readonly config: ConfigurationService,
    private readonly appFiles: AppFilesManager,
    private readonly events: SSEService,
    private readonly logger: LoggerService,
    @Inject(DOCKERODE) private readonly docker: Dockerode,
  ) {}

  onModuleInit() {
    if (!process.env.ORBIS_HOST_SOCKET) return;
    const sync = () => void this.routes().catch((error) => this.logger.warn('Private app addresses were not updated:', error));
    this.changes = this.events.getTopicObservable('app').pipe(debounceTime(1000)).subscribe(sync);
    sync();
  }

  onModuleDestroy() {
    this.changes?.unsubscribe();
  }

  private hostStatus() {
    if (this.recentStatus && this.recentStatus.expiresAt > Date.now()) return this.recentStatus.result;
    const socket = process.env.ORBIS_HOST_SOCKET;
    const result = readHostSocket(socket, '/v1/tailscale/status', dashboardStatus, unknownStatus).catch(unknownStatus);
    const entry = { result, expiresAt: Number.POSITIVE_INFINITY };
    this.recentStatus = entry;
    void result.then(() => {
      entry.expiresAt = Date.now() + 2000;
    });
    return result;
  }

  async status(origin: string | undefined) {
    const { appBaseUrl, ...status } = await this.hostStatus();
    return {
      ...status,
      ...(appBaseUrl ? { appPortsOnly: true } : {}),
      mode: modeForOrigin(origin, this.config.get('userSettings').localDomain),
    };
  }

  async isVerifiedDashboardOrigin(origin: string) {
    const dashboard = tailnetUrl((await this.hostStatus()).dashboardUrl);
    return dashboard?.origin === origin;
  }

  /** Gives every app its private name and tells the proxy about it. */
  private routes() {
    this.syncing ??= this.updateRoutes().finally(() => {
      this.syncing = undefined;
    });
    return this.syncing;
  }

  /** Host opens a port of the private name for each app. It keeps them open while the dashboard is away. */
  private async openDoors(apps: object[], dashboard: URL): Promise<ReadonlyMap<string, string>> {
    const request = { key: doorKey, apps };
    const body = JSON.stringify(apps);
    if (this.asked?.body === body && this.asked.dashboard === dashboard.hostname && this.asked.until > Date.now()) return this.asked.addresses;
    const parse = (value: unknown) => {
      const found = isRecord(value) && value.version === 1 && isRecord(value.apps) ? Object.entries(value.apps) : [];
      return new Map(
        found.flatMap(([id, address]) => {
          const url = tailnetUrl(address);
          return url?.hostname === dashboard.hostname && isDoorPort(url.port) ? [[id, url.origin] as const] : [];
        }),
      );
    };
    const none = () => new Map<string, string>();
    const addresses = await readHostSocket(process.env.ORBIS_HOST_SOCKET, '/v1/tailscale/apps', parse, none, request).catch((error) => {
      this.logger.warn('Private app addresses could not be opened:', error);
      return none();
    });
    // Something else can change what Tailscale serves, so this is asked again now and then.
    this.asked = addresses.size || !apps.length ? { body, dashboard: dashboard.hostname, until: Date.now() + 60_000, addresses } : undefined;
    return addresses;
  }

  private async updateRoutes(): Promise<Routes> {
    const [status, installed] = await Promise.all([this.hostStatus(), this.apps.getApps()]);
    const dashboard = tailnetUrl(status.dashboardUrl ?? status.appBaseUrl);
    const file = path.join(this.config.get('directories').dataDir, 'traefik', 'dynamic', ROUTES_FILE);
    // Tailscale can be away for a moment. The names stay the same, so the proxy keeps them.
    if (!dashboard && status.state !== 'not-installed') return noRoutes;
    const network = process.env.RUNTIPI_DOCKER_NETWORK || 'runtipi_tipi_main_network';
    const abortSignal = AbortSignal.timeout(3000);
    const containers = dashboard
      ? await interruptible(abortSignal, () => this.docker.listContainers({ filters: { label: ['runtipi.managed=true'] }, abortSignal }))
      : [];
    const gateway = containers.map((item) => item.NetworkSettings?.Networks[network]?.Gateway).find(Boolean);
    const limit = pLimit(10);
    const names = appNames(installed);
    const routes = await Promise.all(
      installed.map((app) =>
        limit(async (): Promise<AppRoute> => {
          const urn = createAppUrn(app.appName, app.appStoreSlug);
          const info = app.status === 'running' ? await this.appFiles.getInstalledAppInfo(urn, undefined, { includeDescription: false }) : undefined;
          const own = containers.filter((item) => item.Labels['runtipi.appurn'] === urn && item.State === 'running');
          const compose = own.length ? await this.appFiles.getSourceDockerComposeYaml(urn).catch(() => undefined) : undefined;
          const targets = appTargets(app, info, own, network, gateway, mainService(compose?.content));
          return { app, urn, info, name: names.get(app.id) ?? '', ...targets };
        }),
      ),
    );
    const doors = routes.flatMap(({ app, urn, info, door, closed }) =>
      door && !info?.no_gui ? [{ id: urn, ...door, signIn: app.enableAuth !== false || closed === true }] : [],
    );
    const addresses = dashboard ? await this.openDoors(doors, dashboard) : noRoutes.addresses;
    if (dashboard) {
      this.origins = new Map(
        routes.flatMap((route) => {
          const named = [`https://${route.name}.${dashboard.host}`, route] as const;
          const opened = addresses.get(route.urn);
          return opened ? [named, [opened, route] as const] : [named];
        }),
      );
    }
    const text = dashboard && status.appNames ? routesFile(routes, dashboard.hostname) : null;
    const current = await readFile(file, 'utf8').catch(() => null);
    if (text === null) {
      if (current !== null) await rm(file, { force: true });
    } else if (text !== current) {
      await writeFile(`${file}.new`, text, { mode: 0o644 });
      await rename(`${file}.new`, file);
    }
    return { apps: routes, addresses };
  }

  async privateAppRoute(origin: string): Promise<PrivateAppRoute | null> {
    const status = await this.hostStatus();
    const dashboard = tailnetUrl(status.dashboardUrl ?? status.appBaseUrl);
    const target = tailnetUrl(origin);
    if (!dashboard || target?.origin !== origin) return null;
    if (!this.origins) await this.routes();
    const route = this.origins?.get(origin);
    const urn = route?.urn;
    const app = urn ? await this.apps.getAppByUrn(castAppUrn(urn)).catch(() => undefined) : undefined;
    if (!urn || app?.status !== 'running' || typeof app.enableAuth !== 'boolean') return null;
    const requiresSignIn = app.enableAuth || route?.closed === true;
    if (requiresSignIn && !status.dashboardUrl) return null;
    return { appOrigin: origin, dashboardOrigin: dashboard.origin, urn, requiresSignIn };
  }

  /** Containers that run without Orbis have addresses too. Each port is one app, as in the list of Docker apps. */
  private async containerLaunches(dashboard: URL): Promise<[string, AppDestination][]> {
    const parse = (value: unknown) =>
      isRecord(value) && value.version === 1 && Array.isArray(value.containers)
        ? value.containers.flatMap((item: unknown) => {
            const url = isRecord(item) ? tailnetUrl(item.url) : null;
            return isRecord(item) &&
              typeof item.name === 'string' &&
              isPort(item.port) &&
              url?.hostname === dashboard.hostname &&
              isDoorPort(url.port)
              ? [{ name: item.name, port: item.port, url: url.href }]
              : [];
          })
        : [];
    const found = await readHostSocket(process.env.ORBIS_HOST_SOCKET, '/v1/tailscale/containers', parse, () => []);
    if (!found.length) return [];
    const abortSignal = AbortSignal.timeout(3000);
    const [daemon, running] = await interruptible(abortSignal, () =>
      Promise.all([this.daemon ?? this.docker.info().then(({ ID }) => String(ID)), this.docker.listContainers({ abortSignal })]),
    );
    this.daemon = daemon;
    return found.flatMap(({ name, port, url }) => {
      const container = running.find((item) => item.Names.includes(`/${name}`));
      return container
        ? [[`docker:${dockerAppHash([daemon, dockerAppGroup(container)])}:${port}`, { state: 'ready' as const, url, reason: null }] as const]
        : [];
    }) as [string, AppDestination][];
  }

  async launches(origin?: string) {
    const status = await this.hostStatus();
    const dashboard = tailnetUrl(status.dashboardUrl ?? status.appBaseUrl);
    const [{ apps, addresses }, containers] = dashboard
      ? await Promise.all([this.routes(), this.containerLaunches(dashboard).catch(() => [])])
      : [noRoutes, []];
    const routes: AppRoute[] = dashboard
      ? apps
      : (await this.apps.getApps()).map((app) => ({ app, urn: createAppUrn(app.appName, app.appStoreSlug), info: undefined, name: '', ports: [] }));
    const endpoints: Record<PrivateTransport, Record<string, TransportEndpoint<PrivateTransport>[]>> = { tcp: {}, udp: {} };
    const destination = ({ app, info, name, target, door, closed, ports, urn }: AppRoute): AppDestination => {
      if (app.status !== 'running') return unavailableApp('app-stopped');
      if (!dashboard)
        return unavailableApp(status.dashboard === 'conflict' ? 'route-conflict' : status.state === 'connected' ? 'not-configured' : 'offline');
      const address = status.dashboardUrl && status.appNames && target ? `https://${name}.${dashboard.host}` : addresses.get(urn);
      if (app.enableAuth === false && status.dashboardUrl && origin === dashboard.origin) {
        for (const { protocol, port, web } of ports) {
          if (web && address) continue;
          endpoints[protocol][urn] ??= [];
          endpoints[protocol][urn].push({ protocol, host: dashboard.hostname, port });
        }
      }
      if (info?.no_gui) return unavailableApp('no-web-interface');
      if (!status.dashboardUrl && (app.enableAuth !== false || closed)) return unavailableApp('offline');
      if (!info || (!target && !door)) return unavailableApp('not-configured');
      if (!address) return unavailableApp('names-off');
      const url = URL.parse(info.url_suffix || '/', address);
      return url?.origin === address && url.href.length <= 512 ? { state: 'ready', url: url.href, reason: null } : unavailableApp('route-conflict');
    };
    return {
      version: 1 as const,
      apps: Object.fromEntries([...routes.map((route) => [route.urn, destination(route)] as const), ...containers]),
      ...(Object.keys(endpoints.tcp).length ? { tcpEndpoints: endpoints.tcp } : {}),
      ...(Object.keys(endpoints.udp).length ? { udpEndpoints: endpoints.udp } : {}),
    };
  }
}
