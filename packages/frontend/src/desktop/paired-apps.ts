import { useContext, useMemo, type MouseEvent } from 'react';
import { useQueries, type Query } from '@tanstack/react-query';
import type { GetAppDto } from '@/api-client';
import { appDestinations, type AppDestinationData } from './app-destinations';
import { useBlockedAppEmbeds } from './app-embedding';
import { appOpeningMode, appUrl, primaryAppAddress } from './app-opening';
import type { AppLaunchRequest } from './app-window-state';
import { clusterRequest, type ClusterServer } from './cluster';
import { ClusterContext } from './cluster-context';
import { pairedServers } from './cluster-data';
import { pairedPrivateAccessMessage, usePairedPlatformAccess } from './cluster-platform-access';
import { isTailscaleAddress, privateAppAccessMessage } from './platform-access';
import { usePlatformAccess } from './platform-access-context';
import { useDesktopDisplay } from './preferences';
import { useWindowVisible } from './window-visibility';

export type ClusterManagedApp = AppDestinationData & {
  app: NonNullable<AppDestinationData['app']> & Pick<NonNullable<GetAppDto['app']>, 'id' | 'version' | 'ignoredVersion' | 'createdAt'>;
  info: AppDestinationData['info'] & Pick<GetAppDto['info'], 'urn' | 'name' | 'available' | 'categories'>;
  metadata: AppDestinationData['metadata'] & Pick<GetAppDto['metadata'], 'latestVersion'>;
};
export type ServerApps = {
  installed: ClusterManagedApp[];
  addresses: { internalIp?: string; port?: number; localDomain?: string; sslPort?: number };
  /** What this server lets its admin server do with an app. An older Orbis names nothing. */
  actions?: string[];
  omitted?: number;
  /** The server is away and this is the last known list. */
  offline?: { since?: number };
};
type Browser = {
  access: Pick<ReturnType<typeof usePlatformAccess>, 'restricted' | 'apps' | 'appsPending' | 'appsFailed' | 'status'>;
  paired: ReturnType<typeof usePairedPlatformAccess>;
  location: Location | URL;
};
export type ClusterApp = {
  key: string;
  server: ClusterServer;
  entry: ClusterManagedApp;
  logoUrl: string;
  path: string;
  stale: boolean;
  updateAvailable: boolean;
  /** Set when the app can be opened from where this browser is. */
  request?: AppLaunchRequest & { launchUrl: string };
  /** Why a running app cannot be opened from here. */
  reason?: string;
};

export const serverAppsQuery = (serverId: string) => ({
  queryKey: ['cluster-server', serverId, 'apps'],
  queryFn: () => clusterRequest<ServerApps>(`/servers/${encodeURIComponent(serverId)}/read/apps`),
  refetchIntervalInBackground: false,
  staleTime: 29_000,
});

const pairedHost = (server: ClusterServer, addresses: ServerApps['addresses'] = {}) => {
  const paired = appUrl(server.url);
  // Only a browser on the tailnet can use a Tailscale address.
  if (paired && !isTailscaleAddress(paired.hostname)) return paired;
  const { internalIp, port } = addresses;
  return internalIp ? appUrl(`http://${internalIp.includes(':') ? `[${internalIp}]` : internalIp}:${port ?? 80}`) : undefined;
};

/** The dashboard of a paired server, at the address that works from this browser. */
export function pairedDashboard(server: ClusterServer, addresses: ServerApps['addresses'] | undefined, { access, paired }: Browser) {
  const url = access.restricted ? appUrl(paired.dashboards.get(server.id)) : pairedHost(server, addresses);
  return url?.origin;
}

export function clusterApp(server: ClusterServer, entry: ClusterManagedApp, inventory: ServerApps, stale: boolean, browser: Browser): ClusterApp {
  const { access, paired, location } = browser;
  const { app, info, metadata } = entry;
  const [appId = '', storeId = ''] = info.urn.split(':');
  const store = storeId === '_user' ? '' : `${encodeURIComponent(storeId)}/`;
  const key = server.local ? info.urn : `${server.id}/${info.urn}`;
  const logoUrl = server.local
    ? `/api/marketplace/apps/${encodeURIComponent(info.urn)}/image`
    : `/api/cluster/servers/${encodeURIComponent(server.id)}/icon?urn=${encodeURIComponent(info.urn)}`;
  const path = server.local
    ? `/apps/${store}${encodeURIComponent(appId)}`
    : `/apps/servers/${encodeURIComponent(server.id)}/${encodeURIComponent(storeId)}/${encodeURIComponent(appId)}`;
  const result: ClusterApp = {
    key,
    server,
    entry,
    logoUrl,
    path,
    stale,
    updateAvailable: app.version < metadata.latestVersion && app.ignoredVersion !== metadata.latestVersion,
  };
  if (stale || !info.available || app.status !== 'running' || info.no_gui) return result;
  const hostname = (server.local ? location : pairedHost(server, inventory.addresses))?.hostname;
  const privateApp = paired.apps.get(key);
  const launchUrl =
    access.restricted && !server.local
      ? (privateApp?.url ?? undefined)
      : hostname && primaryAppAddress(appDestinations(entry, inventory.addresses, hostname, access), location.origin);
  if (launchUrl) {
    const dashboard = server.local ? '' : pairedDashboard(server, inventory.addresses, browser);
    const request = { urn: key, name: info.name, categories: info.categories, recentKey: key, launchUrl, status: app.status };
    return {
      ...result,
      request: server.local
        ? { ...request, manageUrl: path }
        : { ...request, serverName: server.name, logoUrl, manageUrl: dashboard && `${dashboard}/apps/${store}${encodeURIComponent(appId)}` },
    };
  }
  if (access.restricted)
    result.reason = server.local
      ? privateAppAccessMessage(access.apps?.get(info.urn), access.appsPending, access.appsFailed, access.status)
      : pairedPrivateAccessMessage(privateApp, paired.pending, paired.failed, access.status);
  else if (hostname)
    result.reason = `${info.name} has no address outside its server. Open its port or give it a domain in its settings on ${server.name}.`;
  else result.reason = `Update Orbis on ${server.name} to open its apps from here.`;
  return result;
}

/** Opens an app like the own ones. A click that asks for a tab or a window keeps its usual meaning. */
export function openFromLink(event: MouseEvent<HTMLElement>, openApp: (request: AppLaunchRequest) => boolean, request: AppLaunchRequest | undefined) {
  if (!request || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
  if (openApp(request)) event.preventDefault();
}

export function useBrowser(needed: boolean): Browser {
  const access = usePlatformAccess();
  const paired = usePairedPlatformAccess(needed);
  return { access, paired, location: window.location };
}

export const usePairedServers = () => {
  const cluster = useContext(ClusterContext)?.data;
  return useMemo(() => pairedServers(cluster), [cluster]);
};

/** The apps of several servers, each with the way to open it from here. */
export function useClusterApps(servers: ClusterServer[], needed = true) {
  const visible = useWindowVisible();
  const enabled = visible && needed && servers.length > 0;
  const browser = useBrowser(enabled && servers.some((server) => !server.local));
  const queries = useQueries({
    queries: servers.map((server) => ({
      ...serverAppsQuery(server.id),
      enabled,
      refetchInterval: ({ state }: Query<ServerApps>) =>
        state.data?.installed.some(({ app }) => !['running', 'stopped', 'missing'].includes(app.status)) ? 5000 : 30_000,
      retry: 1,
    })),
  });
  return servers.map((server, index) => {
    const query = queries[index];
    const inventory = query?.data;
    const stale = Boolean(query?.isError || inventory?.offline);
    return {
      server,
      query,
      inventory,
      stale,
      paired: browser.paired,
      dashboard: server.local ? undefined : pairedDashboard(server, inventory?.addresses, browser),
      apps: (inventory?.installed ?? []).map((entry) => clusterApp(server, entry, inventory as ServerApps, stale, browser)),
    };
  });
}
export type ClusterServerApps = ReturnType<typeof useClusterApps>[number];

/** Whether an app opens in a browser tab here, as chosen in the settings or because it refuses a window. */
export function useOpensInTab() {
  const { preferences } = useDesktopDisplay();
  const blocked = useBlockedAppEmbeds();
  return ({ key, request }: ClusterApp) =>
    Boolean(
      request &&
        (appOpeningMode(preferences.appLaunch, key, request.launchUrl, window.location.origin, true) === 'tab' ||
          blocked[key]?.url === request.launchUrl),
    );
}
