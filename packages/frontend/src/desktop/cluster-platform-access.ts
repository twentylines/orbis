import { dashboardFetch } from '@/lib/dashboard-session-transport';
import { useContext, useMemo } from 'react';
import { useQuery } from '@tanstack/react-query';
import { ClusterContext } from './cluster-context';
import { usePlatformAccess } from './platform-access-context';
import {
  pairedPlatformAccessKey,
  parsePrivateAppRoutes,
  privateAppAccessMessage,
  privateTailscaleUrl,
  type PlatformAccessStatus,
  type PrivateAppAccess,
  type PrivateAppAccessList,
  type PrivateTransport,
  type PrivateTransportEndpoint,
  type PrivateTransportEndpoints,
} from './platform-access';

type PairedPlatformAccess = {
  apps: PrivateAppAccessList;
  dashboards: ReadonlyMap<string, string>;
  tcpEndpoints: PrivateTransportEndpoints;
  udpEndpoints: PrivateTransportEndpoints;
};
const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const zone = (url: URL) => url.hostname.slice(url.hostname.indexOf('.') + 1);

export function projectPairedPrivateAppAccess(
  value: unknown,
  pairedIds: ReadonlySet<string>,
  localDashboardUrl: string | null | undefined,
  localApps?: PrivateAppAccessList,
  localTcpEndpoints?: PrivateTransportEndpoints<'tcp'>,
  localUdpEndpoints?: PrivateTransportEndpoints<'udp'>,
): PairedPlatformAccess {
  const apps = new Map<string, PrivateAppAccess>();
  const dashboards = new Map<string, string>();
  const tcpEndpoints = new Map<string, readonly PrivateTransportEndpoint[]>();
  const udpEndpoints = new Map<string, readonly PrivateTransportEndpoint[]>();
  const local = privateTailscaleUrl(localDashboardUrl);
  if (!local || !record(value) || value.version !== 1 || !record(value.servers) || Object.keys(value.servers).length > 12)
    return { apps, dashboards, tcpEndpoints, udpEndpoints };
  const reserved = new Set([local.hostname]);
  for (const app of localApps?.values() ?? []) {
    const url = privateTailscaleUrl(app.url);
    if (app.state === 'ready' && url) reserved.add(url.hostname);
  }
  for (const transport of [localTcpEndpoints, localUdpEndpoints]) {
    for (const endpoints of transport?.values() ?? []) {
      for (const { host } of endpoints) reserved.add(host);
    }
  }
  const peers = new Map<string, { dashboard: URL; routes: ReturnType<typeof parsePrivateAppRoutes> }>();
  const dashboardOwners = new Map<string, number>();
  for (const [id, peer] of Object.entries(value.servers)) {
    if (!pairedIds.has(id) || !record(peer) || !record(peer.apps) || Object.keys(peer.apps).length > 2048) continue;
    const dashboard = privateTailscaleUrl(peer.dashboardUrl);
    if (!dashboard || dashboard.pathname !== '/' || dashboard.search || dashboard.hash || zone(dashboard) !== zone(local)) continue;
    dashboardOwners.set(dashboard.hostname, (dashboardOwners.get(dashboard.hostname) ?? 0) + 1);
    peers.set(id, {
      dashboard,
      routes: parsePrivateAppRoutes({ version: 1, apps: peer.apps, tcpEndpoints: peer.tcpEndpoints, udpEndpoints: peer.udpEndpoints }),
    });
  }
  const owners = new Map<string, string>();
  const conflict = { state: 'unavailable', url: null, reason: 'route-conflict' } as const;
  for (const [id, peer] of peers) {
    if (reserved.has(peer.dashboard.hostname) || dashboardOwners.get(peer.dashboard.hostname) !== 1) continue;
    dashboards.set(id, peer.dashboard.href);
    for (const [urn, app] of peer.routes.apps) {
      if (urn.length > 256 || !/^[A-Za-z0-9_-]+:[A-Za-z0-9_-]+$/.test(urn)) continue;
      const key = `${id}/${urn}`;
      if (app.state === 'unavailable') {
        apps.set(key, app);
        continue;
      }
      const url = privateTailscaleUrl(app.url);
      if (!url || zone(url) !== zone(local) || reserved.has(url.hostname) || dashboardOwners.has(url.hostname)) {
        apps.set(key, conflict);
        continue;
      }
      const owner = owners.get(url.hostname);
      if (owner) {
        apps.set(owner, conflict);
        apps.set(key, conflict);
      } else {
        apps.set(key, app);
        owners.set(url.hostname, key);
      }
    }
  }
  const transports: [PrivateTransport, Map<string, readonly PrivateTransportEndpoint[]>][] = [
    ['tcp', tcpEndpoints],
    ['udp', udpEndpoints],
  ];
  for (const [transport, destinations] of transports) {
    const transportOwners = new Map<string, string>();
    for (const [id, peer] of peers) {
      if (!dashboards.has(id)) continue;
      for (const [urn, endpoints] of peer.routes[`${transport}Endpoints`]) {
        const key = `${id}/${urn}`;
        const app = apps.get(key);
        const host = endpoints[0]?.host;
        const url = host && privateTailscaleUrl(`https://${host}`);
        if (!app || !host || !url || zone(url) !== zone(local) || app.reason === 'app-stopped' || app.reason === 'auth-required') continue;
        if (reserved.has(host) || dashboardOwners.has(host) || owners.has(host)) continue;
        if (transport === 'tcp' && !host.startsWith(app.reason === 'no-web-interface' ? 'orbis-app-' : 'orbis-tcp-')) continue;
        const owner = transportOwners.get(host);
        if (owner) destinations.delete(owner);
        else {
          transportOwners.set(host, key);
          destinations.set(key, endpoints);
        }
      }
    }
  }
  return { apps, dashboards, tcpEndpoints, udpEndpoints };
}

export function usePairedPlatformAccess(needed: boolean) {
  const local = usePlatformAccess();
  const cluster = useContext(ClusterContext);
  const current = cluster?.isError ? undefined : cluster?.data;
  const dashboardUrl = local.status?.dashboardUrl;
  const sessionSignal = local.sessionSignal;
  const peers = useMemo(() => (current?.role === 'admin' ? current.servers.filter((server) => !server.local) : []), [current]);
  const pairedIds = useMemo(() => new Set(peers.map(({ id }) => id)), [peers]);
  const allowed = !!sessionSignal && local.restricted && local.status?.mode === 'tailscale' && !!dashboardUrl && peers.length > 0;
  const query = useQuery({
    queryKey: [pairedPlatformAccessKey, dashboardUrl, current?.id, peers.map(({ id, url, certificateSha256 }) => [id, url, certificateSha256])],
    queryFn: async ({ signal }): Promise<unknown> => {
      const combined = AbortSignal.any([signal, ...(sessionSignal ? [sessionSignal] : []), AbortSignal.timeout(16_000)]);
      const response = await dashboardFetch('/api/cluster/platform-access/apps', {
        credentials: 'same-origin',
        cache: 'no-store',
        redirect: 'error',
        signal: combined,
      });
      if (!response.ok) throw new Error('Paired private app addresses could not be checked.');
      const data: unknown = await response.json();
      combined.throwIfAborted();
      if (!record(data) || data.version !== 1 || !record(data.servers)) throw new Error('Paired private app addresses could not be read.');
      return data;
    },
    enabled: needed && allowed,
    staleTime: 15_000,
    gcTime: 0,
    retry: false,
    refetchOnWindowFocus: true,
    refetchInterval: (query) => {
      const data = query.state.data;
      return record(data) &&
        record(data.servers) &&
        Object.values(data.servers).some(
          (peer) => record(peer) && record(peer.apps) && Object.values(peer.apps).some((app) => record(app) && app.reason === 'checking'),
        )
        ? 1500
        : 30_000;
    },
  });
  const data = allowed && !query.isError ? query.data : undefined;
  const routes = useMemo(
    () => projectPairedPrivateAppAccess(data, pairedIds, dashboardUrl, local.apps, local.tcpEndpoints, local.udpEndpoints),
    [data, pairedIds, dashboardUrl, local.apps, local.tcpEndpoints, local.udpEndpoints],
  );
  return { ...routes, pending: allowed && query.isPending, failed: query.isError };
}

export function pairedPrivateAccessMessage(app: PrivateAppAccess | undefined, pending: boolean, failed: boolean, status?: PlatformAccessStatus) {
  if (app || pending || failed || (status && !status.dashboardUrl)) return privateAppAccessMessage(app, pending, failed, status);
  return 'Verify the paired server’s private Tailscale Dashboard on this tailnet. Update Orbis on the paired server if needed.';
}
