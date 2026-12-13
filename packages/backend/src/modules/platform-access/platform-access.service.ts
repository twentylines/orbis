import { castAppUrn, createAppUrn } from '@/common/helpers/app-helpers';
import { pLimit } from '@/common/helpers/file-helpers';
import { ConfigurationService } from '@/core/config/configuration.service';
import { Injectable } from '@nestjs/common';
import { isIP } from 'node:net';
import { AppFilesManager } from '../apps/app-files-manager';
import { AppsRepository } from '../apps/apps.repository';
import { controllerCaptureSocketIdentity } from '../host-updates/host-controller-config';
import { readHostSocket } from '../system/host-socket';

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
const appReasons = ['not-configured', 'offline', 'route-conflict', 'redirect-outside-private-origin', 'no-web-interface', 'checking'] as const;
type Mode = 'lan' | 'custom-domain' | 'tailscale';
type AppReason = (typeof appReasons)[number] | 'app-stopped' | 'auth-required';
type NativeNode = { hostname: string | null; version: string | null; addresses: string[] };
type DashboardStatus = {
  version: 1;
  state: (typeof nodeStates)[number];
  dashboard: (typeof dashboardStates)[number];
  dashboardUrl: string | null;
  keyExpiresAt: string | null;
  dashboardSetup?: 'enable-https';
  nativeInstalled?: true;
  nativeNode?: NativeNode;
};
const appAuthentication = ['direct', 'application', 'orbis'] as const;
type AppDestination =
  | { state: 'ready'; url: string; reason: null; authentication: (typeof appAuthentication)[number] }
  | { state: 'unavailable'; url: null; reason: AppReason };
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
const object = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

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
  if (!object(value)) return undefined;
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
  if (!object(value) || value.version !== 1) return unknownStatus();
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

function appDestinations(value: unknown, dashboard: URL): Map<string, AppDestination> {
  const apps = object(value) && value.version === 1 ? value.apps : null;
  if (!object(apps) || Object.keys(apps).length > 2048) return new Map();
  const tailnet = dashboard.hostname.slice(dashboard.hostname.indexOf('.') + 1);
  const routes = new Map<string, AppDestination>();
  const owners = new Map<string, string>();
  for (const [urn, candidate] of Object.entries(apps)) {
    if (object(candidate) && candidate.state === 'unavailable' && candidate.url === null) {
      routes.set(urn, unavailableApp(appReasons.find((item) => item === candidate.reason) ?? 'route-conflict'));
      continue;
    }
    const ready = object(candidate) && candidate.state === 'ready' && candidate.reason === null;
    const url = ready ? tailnetUrl(candidate.url) : null;
    const authentication = ready
      ? candidate.authentication === undefined
        ? 'direct'
        : appAuthentication.find((mode) => mode === candidate.authentication)
      : undefined;
    if (!url || !authentication || url.hostname === dashboard.hostname || url.hostname.slice(url.hostname.indexOf('.') + 1) !== tailnet) {
      routes.set(urn, unavailableApp('route-conflict'));
      continue;
    }
    const owner = owners.get(url.hostname);
    if (owner !== undefined) {
      // Browser cookies follow hostnames across ports, so each app needs its own host.
      routes.set(owner, unavailableApp('route-conflict'));
      routes.set(urn, unavailableApp('route-conflict'));
      continue;
    }
    owners.set(url.hostname, urn);
    routes.set(urn, {
      state: 'ready',
      url: url.href,
      reason: null,
      authentication,
    });
  }
  return routes;
}

function protectedDestinations(value: unknown, dashboard: URL) {
  const appRoutes = object(value) && value.version === 1 ? value.apps : null;
  if (!object(appRoutes)) return new Map<string, AppDestination>();
  const ready = Object.fromEntries(
    Object.entries(appRoutes).map(([urn, origin]) => {
      const url = tailnetUrl(origin);
      return [urn, { state: 'ready', url: url?.pathname === '/' ? url.href : null, reason: null }];
    }),
  );
  return appDestinations({ version: 1, apps: ready }, dashboard);
}

export function transportDestinations<T extends PrivateTransport>(
  value: unknown,
  dashboard: URL,
  reservedHosts: ReadonlySet<string | null>,
  protocol: T,
) {
  const result = new Map<string, TransportEndpoint<T>[]>();
  const records = object(value) && value.version === 1 ? value[`${protocol}Endpoints`] : null;
  if (!object(records) || Object.keys(records).length > 2048) return result;
  const alias = protocol === 'tcp' ? /^orbis-(?:app|tcp)-[a-f0-9]{24}\./ : /^orbis-udp-[a-f0-9]{24}\./;
  const tailnet = dashboard.hostname.slice(dashboard.hostname.indexOf('.') + 1);
  const owners = new Map<string, string>();
  for (const [urn, given] of Object.entries(records)) {
    if (!Array.isArray(given) || given.length === 0 || given.length > 32) continue;
    const endpoints = new Map<number, TransportEndpoint<T>>();
    let expectedHost: string | undefined;
    for (const endpoint of given) {
      if (!object(endpoint) || endpoint.protocol !== protocol || typeof endpoint.host !== 'string' || typeof endpoint.port !== 'number') break;
      const { host, port } = endpoint;
      const origin = tailnetUrl(`https://${host}`);
      if (
        origin?.hostname !== host ||
        host.slice(host.indexOf('.') + 1) !== tailnet ||
        !alias.test(host) ||
        host === dashboard.hostname ||
        reservedHosts.has(host) ||
        (expectedHost !== undefined && expectedHost !== host) ||
        !Number.isInteger(port) ||
        port < 1 ||
        port > 65535 ||
        endpoints.has(port)
      ) {
        break;
      }
      expectedHost = host;
      endpoints.set(port, { protocol, host, port });
    }
    if (!expectedHost || endpoints.size !== given.length) continue;
    const owner = owners.get(expectedHost);
    if (owner !== undefined) {
      result.delete(owner);
      continue;
    }
    owners.set(expectedHost, urn);
    result.set(
      urn,
      [...endpoints.values()].sort((a, b) => a.port - b.port),
    );
  }
  return result;
}

@Injectable()
export class PlatformAccessService {
  private recentStatus?: { result: Promise<DashboardStatus>; expiresAt: number };
  private pendingProtectedRoutes = new Map<string, Promise<Map<string, AppDestination>>>();

  constructor(
    private readonly apps: AppsRepository,
    private readonly config: ConfigurationService,
    private readonly appFiles: AppFilesManager,
  ) {}

  private async readHost<T>(
    route: '/v1/tailscale/status' | '/v1/tailscale/routes' | '/v1/tailscale/auth-routes',
    parse: (value: unknown) => T,
    unavailable: () => T,
  ) {
    const socket = process.env.ORBIS_HOST_SOCKET;
    if (!socket) return unavailable();
    try {
      const identity = await controllerCaptureSocketIdentity(socket);
      const result = await readHostSocket(socket, route, parse, unavailable);
      return (await controllerCaptureSocketIdentity(socket)) === identity ? result : unavailable();
    } catch {
      return unavailable();
    }
  }

  private hostStatus() {
    if (this.recentStatus && this.recentStatus.expiresAt > Date.now()) return this.recentStatus.result;
    const entry = { result: this.readHost('/v1/tailscale/status', dashboardStatus, unknownStatus), expiresAt: Number.POSITIVE_INFINITY };
    this.recentStatus = entry;
    void entry.result.then(() => {
      entry.expiresAt = Date.now() + 2000;
    });
    return entry.result;
  }

  async status(origin: string | undefined) {
    const status = await this.hostStatus();
    return { ...status, mode: modeForOrigin(origin, this.config.get('userSettings').localDomain) };
  }

  async isVerifiedDashboardOrigin(origin: string) {
    const dashboard = tailnetUrl((await this.hostStatus()).dashboardUrl);
    return dashboard?.origin === origin;
  }

  private protectedRoutes(dashboard: URL) {
    const pending = this.pendingProtectedRoutes.get(dashboard.origin);
    if (pending) return pending;
    // Concurrent app assets share one proof. The next request after it settles
    // checks live ownership again before receiving access.
    const result = this.readHost(
      '/v1/tailscale/auth-routes',
      (value) => protectedDestinations(value, dashboard),
      () => new Map<string, AppDestination>(),
    ).finally(() => this.pendingProtectedRoutes.delete(dashboard.origin));
    this.pendingProtectedRoutes.set(dashboard.origin, result);
    return result;
  }

  async privateAppRoute(origin: string): Promise<PrivateAppRoute | null> {
    const dashboard = tailnetUrl((await this.hostStatus()).dashboardUrl);
    if (!dashboard) return null;
    // Ownership and authentication policy are available independently of the HTTPS
    // health probe, whose request may itself pass through forward authentication.
    const bindings = await this.protectedRoutes(dashboard);
    for (const [urn, binding] of bindings) {
      if (binding.state !== 'ready' || tailnetUrl(binding.url)?.origin !== origin) continue;
      try {
        const app = await this.apps.getAppByUrn(castAppUrn(urn));
        if (app?.status !== 'running' || typeof app.enableAuth !== 'boolean') return null;
        return { appOrigin: origin, dashboardOrigin: dashboard.origin, urn, requiresSignIn: app.enableAuth };
      } catch {
        return null;
      }
    }
    return null;
  }

  async launches(origin?: string) {
    const [status, installed] = await Promise.all([this.hostStatus(), this.apps.getApps()]);
    const dashboard = tailnetUrl(status.dashboardUrl);
    const routeProof = dashboard
      ? await this.readHost(
          '/v1/tailscale/routes',
          (value) => {
            const web = appDestinations(value, dashboard);
            const webHosts = new Set(Array.from(web.values(), (entry) => (entry.state === 'ready' ? new URL(entry.url).hostname : null)));
            const transportProof = origin === dashboard.origin ? value : null;
            return {
              web,
              tcp: transportDestinations(transportProof, dashboard, webHosts, 'tcp'),
              udp: transportDestinations(transportProof, dashboard, webHosts, 'udp'),
            };
          },
          () => null,
        )
      : null;
    const routes = routeProof?.web;
    const missing = unavailableApp(
      status.dashboard === 'conflict' ? 'route-conflict' : status.state !== 'connected' || (dashboard && !routeProof) ? 'offline' : 'not-configured',
    );
    const needsBinding = installed.some((app) => {
      const route = routes?.get(createAppUrn(app.appName, app.appStoreSlug));
      return app.status === 'running' && route?.state === 'ready' && route.authentication !== 'direct';
    });
    const protectedRoutes = dashboard && needsBinding ? await this.protectedRoutes(dashboard) : null;
    const readMetadata = pLimit(10);
    const tcp = new Map<string, TransportEndpoint<'tcp'>[]>();
    const udp = new Map<string, TransportEndpoint<'udp'>[]>();
    const destinations = await Promise.all(
      installed.map(async (app) => {
        const urn = createAppUrn(app.appName, app.appStoreSlug);
        if (app.status !== 'running') return [urn, unavailableApp('app-stopped')];
        const tcpEndpoints = routeProof?.tcp.get(urn);
        const udpEndpoints = routeProof?.udp.get(urn);
        const transportInfo =
          app.enableAuth === false && (tcpEndpoints || udpEndpoints)
            ? await readMetadata(() => this.appFiles.getInstalledAppInfo(urn, undefined, { includeDescription: false }))
            : undefined;
        if (transportInfo && tcpEndpoints?.[0]?.host.startsWith(transportInfo.no_gui ? 'orbis-app-' : 'orbis-tcp-')) {
          tcp.set(urn, tcpEndpoints);
        }
        if (transportInfo && udpEndpoints) udp.set(urn, udpEndpoints);
        if (transportInfo?.no_gui === true) return [urn, unavailableApp('no-web-interface')];
        const route = routes?.get(urn);
        if (route?.state === 'unavailable' && route.reason === 'redirect-outside-private-origin') return [urn, route];
        const binding = protectedRoutes?.get(urn);
        const gatewayBound = binding?.state === 'ready' && route?.state === 'ready' && new URL(binding.url).origin === new URL(route.url).origin;
        if (app.enableAuth !== false && (route?.state !== 'ready' || route.authentication !== 'orbis' || !gatewayBound))
          return [urn, unavailableApp('auth-required')];
        if (route?.state !== 'ready') return [urn, route ?? missing];
        if (!app.enableAuth && route.authentication === 'orbis') return [urn, unavailableApp('route-conflict')];
        if (route.authentication === 'application' && !gatewayBound) return [urn, unavailableApp('route-conflict')];
        const info = transportInfo ?? (await readMetadata(() => this.appFiles.getInstalledAppInfo(urn, undefined, { includeDescription: false })));
        if (!info) return [urn, unavailableApp('not-configured')];
        if (info.no_gui) return [urn, unavailableApp('no-web-interface')];
        const base = new URL(route.url);
        const suffix = info.url_suffix;
        if (base.pathname !== '/' || !suffix) return [urn, { state: route.state, url: route.url, reason: null }];
        if (suffix.length + base.origin.length > 512 || !suffix.startsWith('/') || suffix.startsWith('//') || /[^!-~]|\\/.test(suffix)) {
          return [urn, unavailableApp('route-conflict')];
        }
        const address = new URL(suffix, base);
        if (address.href.length > 512 || address.origin !== base.origin) return [urn, unavailableApp('route-conflict')];
        return [urn, { state: route.state, url: address.href, reason: null }];
      }),
    );
    return {
      version: 1 as const,
      apps: Object.fromEntries(destinations),
      ...(tcp.size ? { tcpEndpoints: Object.fromEntries(tcp) } : {}),
      ...(udp.size ? { udpEndpoints: Object.fromEntries(udp) } : {}),
    };
  }
}
