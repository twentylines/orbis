import { sendJson } from '@/lib/dashboard-json';
import { useContext, useMemo } from 'react';
import { useQuery } from '@tanstack/react-query';
import { ClusterContext } from './cluster-context';
import { usePlatformAccess } from './platform-access-context';
import {
  appsOnDashboard,
  endpointsOnDashboard,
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
): PairedPlatformAccess {
  const apps = new Map<string, PrivateAppAccess>();
  const dashboards = new Map<string, string>();
  const tcpEndpoints = new Map<string, readonly PrivateTransportEndpoint[]>();
  const udpEndpoints = new Map<string, readonly PrivateTransportEndpoint[]>();
  const local = privateTailscaleUrl(localDashboardUrl);
  const result = { apps, dashboards, tcpEndpoints, udpEndpoints };
  if (!local || !record(value) || value.version !== 1 || !record(value.servers) || Object.keys(value.servers).length > 12) return result;
  const taken = new Set([local.hostname]);
  for (const [id, peer] of Object.entries(value.servers)) {
    if (!pairedIds.has(id) || !record(peer) || !record(peer.apps) || Object.keys(peer.apps).length > 2048) continue;
    const dashboard = privateTailscaleUrl(peer.dashboardUrl);
    if (!dashboard || dashboard.pathname !== '/' || dashboard.search || dashboard.hash || zone(dashboard) !== zone(local)) continue;
    if (taken.has(dashboard.hostname)) continue;
    taken.add(dashboard.hostname);
    dashboards.set(id, dashboard.href);
    const routes = parsePrivateAppRoutes({ version: 1, apps: peer.apps, tcpEndpoints: peer.tcpEndpoints, udpEndpoints: peer.udpEndpoints });
    for (const [urn, app] of appsOnDashboard(routes.apps, dashboard.href)) {
      if (urn.length <= 256 && /^[A-Za-z0-9_-]+:[A-Za-z0-9_-]+$/.test(urn)) apps.set(`${id}/${urn}`, app);
    }
    for (const [endpoints, destinations] of [
      [routes.tcpEndpoints, tcpEndpoints],
      [routes.udpEndpoints, udpEndpoints],
    ] as const) {
      for (const [urn, own] of endpointsOnDashboard<PrivateTransport>(endpoints, dashboard.href)) {
        const app = apps.get(`${id}/${urn}`);
        if (app && app.reason !== 'app-stopped') destinations.set(`${id}/${urn}`, own);
      }
    }
  }
  return result;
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
      const response = await sendJson('/api/cluster/platform-access/apps', { signal: combined });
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
    refetchInterval: 30_000,
  });
  const data = allowed && !query.isError ? query.data : undefined;
  const routes = useMemo(() => projectPairedPrivateAppAccess(data, pairedIds, dashboardUrl), [data, pairedIds, dashboardUrl]);
  return { ...routes, pending: allowed && query.isPending, failed: query.isError };
}

export function pairedPrivateAccessMessage(app: PrivateAppAccess | undefined, pending: boolean, failed: boolean, status?: PlatformAccessStatus) {
  if (app || pending || failed || (status && !status.dashboardUrl)) return privateAppAccessMessage(app, pending, failed, status);
  return 'Verify the paired server’s private Tailscale Dashboard on this tailnet. Update Orbis on the paired server if needed.';
}
