import type { ContainerTelemetry } from '@runtipi/common/schemas';
import { useContext, useMemo, type MouseEvent } from 'react';
import { useQueries, type Query } from '@tanstack/react-query';
import type { GetAppDto } from '@/api-client';
import { appDestinations, type AppDestinationData } from './app-destinations';
import { useBlockedAppEmbeds } from './app-embedding';
import { appOpeningMode, appUrl, primaryAppAddress } from './app-opening';
import type { AppLaunchRequest } from './app-window-state';
import { clusterRequest, type Cluster, type ClusterServer } from './cluster';
import { ClusterContext } from './cluster-context';
import { pairedServers, pairedIconUrl, pairedContainersKey } from './cluster-data';
import { pairedPrivateAccessMessage, usePairedPlatformAccess } from './cluster-platform-access';
import { isTailscaleAddress, privateAppAccessMessage } from './platform-access';
import { usePlatformAccess } from './platform-access-context';
import { useDesktopDisplay } from './preferences';
import { publicSecureAccessOrigin } from './secure-access';
import { heardFrom } from './server-power';
import { useWindowVisible } from './window-visibility';

export type ClusterManagedApp = AppDestinationData & {
  app: NonNullable<AppDestinationData['app']> & Pick<NonNullable<GetAppDto['app']>, 'id' | 'version' | 'ignoredVersion' | 'createdAt'>;
  info: AppDestinationData['info'] &
    Pick<GetAppDto['info'], 'urn' | 'name' | 'available' | 'categories'> &
    Partial<Pick<GetAppDto['info'], 'version' | 'short_desc' | 'source'>>;
  metadata: AppDestinationData['metadata'] &
    Pick<GetAppDto['metadata'], 'latestVersion'> &
    Partial<Pick<GetAppDto['metadata'], 'latestDockerVersion'>>;
};
export type ServerApps = {
  installed: ClusterManagedApp[];
  addresses: { internalIp?: string; port?: number; localDomain?: string; domain?: string; sslPort?: number };
  /** What this server lets its admin server do with an app. An older Orbis names nothing. */
  actions?: string[];
  omitted?: number;
  /** The server is away and this is the last known list. */
  offline?: { since?: number /** Milliseconds since the first question without an answer. */; quietFor?: number; suspended?: boolean };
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
  docker?: { data?: ContainerTelemetry; stale: boolean };
  path: string;
  stale: boolean;
  /** Why it is stale, in one word. */
  away?: 'offline' | 'suspended';
  updateAvailable: boolean;
  /** Set when the app can be opened from where this browser is. */
  request?: AppLaunchRequest & { launchUrl: string };
  /** Why a running app cannot be opened from here. */
  reason?: string;
};

export const pairedContainersQuery = (server: ClusterServer, visible: boolean) => ({
  queryKey: pairedContainersKey(server),
  queryFn: () => clusterRequest<ContainerTelemetry>(`/servers/${encodeURIComponent(server.id)}/read/containers`),
  enabled: visible && !server.local && server.role === 'member',
  refetchInterval: 30_000,
  refetchIntervalInBackground: false,
  staleTime: 29_000,
  retry: false,
});

export const serverAppsQuery = ({ id: serverId, pairing }: ClusterServer) => ({
  queryKey: ['cluster-server', serverId, 'apps', pairing],
  queryFn: async (): Promise<ServerApps> => {
    // The apps of this server are shown in the same list, so an answer of another version must not break it.
    const answer = await clusterRequest<Partial<ServerApps> | null>(`/servers/${encodeURIComponent(serverId)}/read/apps`);
    heardFrom(serverId, answer?.offline);
    return { ...answer, installed: answer?.installed ?? [], addresses: answer?.addresses ?? {} };
  },
  refetchIntervalInBackground: false,
  staleTime: 29_000,
});

/** On a public domain, nobody knows which network the browser is in. A private address can belong to another device there. */
const fromOutside = ({ access, location }: Pick<Browser, 'access' | 'location'>) =>
  access.status?.mode !== 'lan' && Boolean(publicSecureAccessOrigin(location.hostname));

const pairedHost = (server: ClusterServer, addresses: ServerApps['addresses'] = {}, outside = false) => {
  const paired = appUrl(server.url);
  if (paired && !isTailscaleAddress(paired.hostname) && (!outside || (paired.protocol === 'https:' && publicSecureAccessOrigin(paired.hostname))))
    return paired;
  const { internalIp, port = 80 } = addresses;
  if (!internalIp || outside || !Number.isInteger(port) || port < 1 || port > 65535) return;
  const host = internalIp.includes(':') ? `[${internalIp}]` : internalIp;
  const lan = appUrl(`http://${host}:${port}`);
  if (lan?.hostname !== host.toLowerCase() || isTailscaleAddress(host)) return;
  if (/^(?:(?:10|192\.168|172\.(?:1[6-9]|2\d|3[01]))\.[\d.]+|\[f[cd][0-9a-f]{2}:[a-f0-9:]+\])$/i.test(host)) return lan;
};

export function pairedDashboard(server: ClusterServer, addresses: ServerApps['addresses'] | undefined, browser: Browser) {
  if (browser.access.restricted) return appUrl(browser.paired.dashboards.get(server.id))?.origin;
  const outside = fromOutside(browser);
  const paired = pairedHost(server, addresses, outside);
  if (outside && paired) return paired.origin;
  if (outside || (!server.url && browser.location.protocol === 'https:')) {
    const domain = publicSecureAccessOrigin(addresses?.domain, addresses?.sslPort);
    if (domain && !isTailscaleAddress(new URL(domain).hostname)) return domain;
  }
  return paired?.origin;
}

function knownHost(host: string, server: ClusterServer, addresses: ServerApps['addresses']) {
  if (host === appUrl(server.url)?.hostname || host === pairedHost(server, addresses)?.hostname) return true;
  return [addresses.localDomain, addresses.domain].some((value) => {
    const domain = value?.toLowerCase();
    return domain && (host === domain || host.endsWith(`.${domain}`));
  });
}

export function clusterApp(server: ClusterServer, entry: ClusterManagedApp, inventory: ServerApps, stale: boolean, browser: Browser): ClusterApp {
  const { access, paired, location } = browser;
  const { app, info, metadata } = entry;
  const [appId = '', storeId = ''] = info.urn.split(':');
  const store = storeId === '_user' ? '' : `${encodeURIComponent(storeId)}/`;
  const key = server.local ? info.urn : `${server.id}/${info.urn}`;
  const logoUrl = server.local ? `/api/marketplace/apps/${encodeURIComponent(info.urn)}/image` : pairedIconUrl(server, info.urn);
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
    ...(stale && { away: inventory?.offline?.suspended ? ('suspended' as const) : ('offline' as const) }),
    updateAvailable: !stale && app.version < metadata.latestVersion && app.ignoredVersion !== metadata.latestVersion,
  };
  if (stale || !info.available || app.status !== 'running' || info.no_gui) return result;
  const outside = !server.local && fromOutside(browser);
  const hostname = (server.local ? location : pairedHost(server, inventory.addresses, outside))?.hostname;
  const addresses = server.local
    ? inventory.addresses
    : { ...inventory.addresses, internalIp: undefined, localDomain: outside ? undefined : inventory.addresses.localDomain };
  const privateApp = paired.apps.get(key);
  const launchUrl =
    access.restricted && !server.local
      ? (privateApp?.url ?? undefined)
      : primaryAppAddress(
          appDestinations(entry, addresses, hostname, access).filter(({ url }) => {
            if (server.local) return true;
            const target = new URL(url);
            return !isTailscaleAddress(target.hostname) && (!outside || (target.protocol === 'https:' && publicSecureAccessOrigin(target.hostname)));
          }),
          location.origin,
        );
  if (launchUrl) {
    const dashboard = server.local ? '' : pairedDashboard(server, inventory.addresses, browser);
    const request = { urn: key, name: info.name, categories: info.categories, recentKey: key, launchUrl, status: app.status };
    return {
      ...result,
      request: server.local
        ? { ...request, manageUrl: path }
        : {
            ...request,
            serverName: server.name,
            pairedServer: access.restricted || knownHost(new URL(launchUrl).hostname, server, inventory.addresses) ? undefined : server,
            logoUrl,
            manageUrl: dashboard && `${dashboard}/apps/${store}${encodeURIComponent(appId)}`,
          },
    };
  }
  if (access.restricted)
    result.reason = server.local
      ? privateAppAccessMessage(access.apps?.get(info.urn), access.appsPending, access.appsFailed, access.status)
      : pairedPrivateAccessMessage(privateApp, paired.pending, paired.failed, access.status);
  else if (outside)
    result.reason = `${info.name} has no address for this connection. Give it a domain in its settings on ${server.name}, or open Orbis at its local address.`;
  else if (hostname)
    result.reason = `${info.name} has no address outside its server. Open its port or give it a domain in its settings on ${server.name}.`;
  else result.reason = `Update Orbis on ${server.name} to open its apps from here.`;
  return result;
}

/** Opens an app like the own ones. A click that asks for a tab or a window keeps its usual meaning. */
export function openFromLink(
  event: MouseEvent<HTMLElement>,
  openApp: (request: AppLaunchRequest, tab?: boolean) => boolean,
  request: AppLaunchRequest | undefined,
) {
  if (!request || event.button === 2) return;
  const tab = event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey;
  if (tab && !request.pairedServer) return;
  if (openApp(request, tab)) event.preventDefault();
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

/** Whether a pinned app of a paired server is certainly gone. A server that is away, still loading or not shown to this account says nothing. */
export function pairedPinIsGone(
  pin: string,
  cluster: Cluster | undefined,
  lists: (Pick<ClusterServerApps, 'server' | 'inventory' | 'stale'> & { query?: { isStale: boolean } })[],
): boolean {
  if (!cluster) return false;
  const [serverId, urn] = pin.split('/');
  if (cluster.admin?.id !== serverId && !cluster.servers.some((server) => !server.local && server.id === serverId)) return true;
  const list = lists.find(({ server }) => server.id === serverId);
  return Boolean(
    list?.inventory &&
      !list.stale &&
      !list.query?.isStale &&
      !list.inventory.omitted &&
      !list.inventory.installed.some(({ info }) => info.urn === urn),
  );
}

/** The apps of several servers, each with the way to open it from here. */
export function useClusterApps(servers: ClusterServer[], { needed = true, health = true } = {}) {
  const visible = useWindowVisible();
  const enabled = visible && needed && servers.length > 0;
  const browser = useBrowser(enabled && servers.some((server) => !server.local));
  const queries = useQueries({
    queries: servers.map((server) => ({
      ...serverAppsQuery(server),
      enabled,
      refetchInterval: ({ state }: Query<ServerApps>) =>
        state.data?.installed.some(({ app }) => !['running', 'stopped', 'missing'].includes(app.status)) ? 5000 : 30_000,
      retry: 1,
    })),
  });
  const containers = useQueries({
    queries: health
      ? servers.map((server, index) => {
          const query = queries[index];
          return pairedContainersQuery(
            server,
            enabled && !query?.isError && !query?.data?.offline && !!query?.data?.installed.some(({ app }) => app.status === 'running'),
          );
        })
      : [],
  });
  return servers.map((server, index) => {
    const query = queries[index];
    const reading = containers[index];
    const inventory = query?.data;
    const stale = Boolean(query?.isError || inventory?.offline);
    return {
      server,
      query,
      inventory,
      stale,
      paired: browser.paired,
      dashboard: server.local ? undefined : pairedDashboard(server, inventory?.addresses, browser),
      apps: (inventory?.installed ?? []).map((entry) => ({
        ...clusterApp(server, entry, inventory as ServerApps, stale, browser),
        docker: reading && !server.local && server.role === 'member' ? { data: reading.data, stale: stale || reading.isError } : undefined,
      })),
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
