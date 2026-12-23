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
import { readHostSocket } from '../system/host-socket';
import { appNames, appTargets, ROUTES_FILE, routesFile, type AppRoute } from './tailnet-routes';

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
  keyExpiresAt: string | null;
  dashboardSetup?: 'enable-https';
  appNames?: boolean;
  nativeInstalled?: true;
  nativeNode?: NativeNode;
};
type AppDestination = { state: 'ready'; url: string; reason: null } | { state: 'unavailable'; url: null; reason: AppReason };
export type PrivateTransport = 'tcp' | 'udp';
export type TransportEndpoint<T extends PrivateTransport> = { protocol: T; host: string; port: number };
type PrivateAppRoute = { appOrigin: string; dashboardOrigin: string; urn: string; requiresSignIn: boolean };

const unknownStatus = (): DashboardStatus => ({
  version: 1,
  state: 'unavailable',
  dashboard: 'unavailable',
  dashboardUrl: null,
  keyExpiresAt: null,
});
const unavailableApp = (reason: AppReason): AppDestination => ({ state: 'unavailable', url: null, reason });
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
  return {
    version: 1,
    state,
    dashboard: dashboard === 'ready' && !ready ? 'unavailable' : dashboard,
    dashboardUrl: ready ? url.href : null,
    keyExpiresAt,
    ...(state === 'unavailable' && value.nativeInstalled === true ? { nativeInstalled: true } : {}),
    ...(node ? { nativeNode: node } : {}),
    ...(ready ? { appNames: value.appNames === true } : {}),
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
  private hosts?: ReadonlyMap<string, string>;
  private syncing?: Promise<AppRoute[]>;
  private changes?: Subscription;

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
    const status = await this.hostStatus();
    return { ...status, mode: modeForOrigin(origin, this.config.get('userSettings').localDomain) };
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

  private async updateRoutes() {
    const [status, installed] = await Promise.all([this.hostStatus(), this.apps.getApps()]);
    const dashboard = tailnetUrl(status.dashboardUrl);
    const file = path.join(this.config.get('directories').dataDir, 'traefik', 'dynamic', ROUTES_FILE);
    // Tailscale can be away for a moment. The names stay the same, so the proxy keeps them.
    if (!dashboard && status.state !== 'not-installed') return [];
    const network = process.env.RUNTIPI_DOCKER_NETWORK || 'runtipi_tipi_main_network';
    const containers = dashboard ? await this.docker.listContainers({ filters: { label: ['runtipi.managed=true'] } }) : [];
    const gateway = containers.map((item) => item.NetworkSettings?.Networks[network]?.Gateway).find(Boolean);
    const limit = pLimit(10);
    const names = appNames(installed);
    const routes = await Promise.all(
      installed.map((app) =>
        limit(async (): Promise<AppRoute> => {
          const urn = createAppUrn(app.appName, app.appStoreSlug);
          const info = app.status === 'running' ? await this.appFiles.getInstalledAppInfo(urn, undefined, { includeDescription: false }) : undefined;
          const own = containers.filter((item) => item.Labels['runtipi.appurn'] === urn && item.State === 'running');
          return { app, urn, info, name: names.get(app.id) ?? '', ...appTargets(app, info, own, network, gateway) };
        }),
      ),
    );
    if (dashboard) this.hosts = new Map(routes.map((route) => [`${route.name}.${dashboard.hostname}`, route.urn]));
    const text = dashboard && status.appNames ? routesFile(routes, dashboard.hostname) : null;
    const current = await readFile(file, 'utf8').catch(() => null);
    if (text === null) {
      if (current !== null) await rm(file, { force: true });
    } else if (text !== current) {
      await writeFile(`${file}.new`, text, { mode: 0o644 });
      await rename(`${file}.new`, file);
    }
    return routes;
  }

  async privateAppRoute(origin: string): Promise<PrivateAppRoute | null> {
    const dashboard = tailnetUrl((await this.hostStatus()).dashboardUrl);
    const target = tailnetUrl(origin);
    if (!dashboard || target?.origin !== origin || target.port !== dashboard.port) return null;
    if (!this.hosts) await this.routes();
    const urn = this.hosts?.get(target.hostname);
    const app = urn ? await this.apps.getAppByUrn(castAppUrn(urn)).catch(() => undefined) : undefined;
    if (!urn || app?.status !== 'running' || typeof app.enableAuth !== 'boolean') return null;
    return { appOrigin: origin, dashboardOrigin: dashboard.origin, urn, requiresSignIn: app.enableAuth };
  }

  async launches(origin?: string) {
    const status = await this.hostStatus();
    const dashboard = tailnetUrl(status.dashboardUrl);
    const routes = dashboard
      ? await this.routes()
      : (await this.apps.getApps()).map((app) => ({ app, urn: createAppUrn(app.appName, app.appStoreSlug), info: undefined, name: '', ports: [] }));
    const endpoints: Record<PrivateTransport, Record<string, TransportEndpoint<PrivateTransport>[]>> = { tcp: {}, udp: {} };
    const destination = ({ app, info, name, target, ports, urn }: AppRoute): AppDestination => {
      if (app.status !== 'running') return unavailableApp('app-stopped');
      if (!dashboard)
        return unavailableApp(status.dashboard === 'conflict' ? 'route-conflict' : status.state === 'connected' ? 'not-configured' : 'offline');
      if (app.enableAuth === false && origin === dashboard.origin) {
        for (const { protocol, port, web } of ports) {
          if (web && status.appNames) continue;
          endpoints[protocol][urn] ??= [];
          endpoints[protocol][urn].push({ protocol, host: dashboard.hostname, port });
        }
      }
      if (info?.no_gui) return unavailableApp('no-web-interface');
      if (!status.appNames) return unavailableApp('names-off');
      if (!info || !target) return unavailableApp('not-configured');
      const base = new URL(dashboard.href);
      base.hostname = `${name}.${dashboard.hostname}`;
      const url = URL.parse(info.url_suffix || '/', base.href);
      return url?.origin === base.origin && url.href.length <= 512
        ? { state: 'ready', url: url.href, reason: null }
        : unavailableApp('route-conflict');
    };
    return {
      version: 1 as const,
      apps: Object.fromEntries(routes.map((route) => [route.urn, destination(route)])),
      ...(Object.keys(endpoints.tcp).length ? { tcpEndpoints: endpoints.tcp } : {}),
      ...(Object.keys(endpoints.udp).length ? { udpEndpoints: endpoints.udp } : {}),
    };
  }
}
