import { dashboardFetch } from '@/lib/dashboard-session-transport';
import { Suspense, useContext, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useLocation, useNavigate } from 'react-router';
import { IconSwitchHorizontal } from '@tabler/icons-react';
import type { AssistantFrom, ClusterArrangement } from '@runtipi/common/schemas/cluster';
import { useDesktopDisplay } from './preferences';
import type { Telemetry } from './telemetry';
import { useAppContext } from '@/context/app-context';
import { useConnectionStore } from '@/stores/connection-store';
import { useHostUpdateWatch } from './host-update-watch';
import { coreWatchIsActive, coreUpdateTitle } from './core-update-state';
import { TrayFormContext } from './tray-form';
import { ClusterContext } from './cluster-context';
import { seenFromHere } from './cluster-data';
import { createLazy, useOpenedOnce } from '@/lib/lazy-component';
import { useIdlePreload } from '@/lib/idle-preload';
import { preloadClusterViews } from './cluster-view';
import './cluster.css';

export const serverSelector = createLazy(
  () => import('./cluster-rack'),
  (module) => module.ServerSelector,
);
const ServerSelector = serverSelector.Component;
const preloadSwitch = () => {
  void serverSelector.preload();
  void preloadClusterViews();
};

export type ClusterServer = {
  id: string;
  name: string;
  url: string;
  role: 'admin' | 'member';
  local: boolean;
  certificateSha256?: string;
  pairing?: string;
  /** What the assistant of that server may do on this one. */
  assistantFrom?: AssistantFrom;
};
export type Cluster = {
  id: string;
  name: string;
  role: 'standalone' | 'admin' | 'member';
  localId: string;
  servers: ClusterServer[];
  /** This server is the one the others were paired with. `role` says who may manage the others, which among equal servers is every one. */
  isMain?: boolean;
  arrangement?: ClusterArrangement;
  /** Every paired server, also those that cannot be managed from here. */
  others?: ClusterServer[];
  /** On a member. `apps` is set when the admin server lets this one open its apps. */
  admin?: { id: string; name: string; apps?: boolean; pairing?: string };
};
export type ServerReading = { cpu: number | null; memory: number | null; online?: boolean };
export type ClusterContextValue = {
  data: Cluster | undefined;
  selectedId: string;
  selectedServer: ClusterServer | undefined;
  merged: boolean;
  select: (id: string) => void;
  isPending: boolean;
  isError: boolean;
  refetch: () => Promise<unknown>;
};
export const clusterQueryKey = ['orbis-cluster'] as const;

export async function clusterRequest<T>(path: string, method = 'GET', body?: unknown): Promise<T> {
  const response = await dashboardFetch(`/api/cluster${path}`, {
    method,
    credentials: 'include',
    headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!response.ok) {
    const result = (await response.json().catch(() => null)) as { message?: string | string[] } | null;
    throw new Error(typeof result?.message === 'string' ? result.message : 'The cluster request failed. Try again.');
  }
  if (response.status === 204) return undefined as T;
  return response.json() as Promise<T>;
}

export function ClusterProvider({ children }: { children: ReactNode }) {
  const location = useLocation();
  const navigate = useNavigate();
  const cluster = useQuery({
    queryKey: clusterQueryKey,
    queryFn: () => clusterRequest<Cluster>('').then(seenFromHere),
    staleTime: 15_000,
    refetchInterval: 30_000,
    refetchIntervalInBackground: false,
    retry: 1,
  });
  const queryClient = useQueryClient();
  const pairings = useRef<Map<string, string>>(undefined);
  useEffect(() => {
    if (!cluster.data) return;
    const { servers, admin } = cluster.data;
    const current = new Map(servers.map(({ id, url, pairing }) => [id, pairing ?? url]));
    if (admin) current.set(admin.id, admin.pairing ?? 'admin');
    // What an ended pairing answered must not be shown for the next one.
    for (const [id, pairing] of pairings.current ?? [])
      if (!current.has(id)) queryClient.removeQueries({ queryKey: ['cluster-server', id] });
      else if (current.get(id) !== pairing) void queryClient.resetQueries({ queryKey: ['cluster-server', id] });
    pairings.current = current;
  }, [cluster.data, queryClient]);
  const [selection, setSelection] = useState('');
  const localId = cluster.data?.localId ?? '';
  const selectedId =
    selection === 'all' && (cluster.data?.servers.length ?? 0) > 1
      ? 'all'
      : cluster.data?.servers.some((server) => server.id === selection)
        ? selection
        : localId;
  const selectedServer = cluster.data?.servers.find((server) => server.id === selectedId);
  useLayoutEffect(() => {
    const previewId = /^\/apps\/servers\/([^/]+)\/[^/]+\/[^/]+\/?$/.exec(location.pathname)?.[1];
    const previewServer = cluster.data?.servers.find((server) => encodeURIComponent(server.id) === previewId);
    if (previewServer && selectedId !== 'all' && selectedId !== previewServer.id) {
      setSelection(previewServer.id);
    } else if (
      !previewServer &&
      localId &&
      selectedId !== localId &&
      (location.pathname.startsWith('/apps/') || location.pathname.startsWith('/app-store/'))
    ) {
      setSelection(localId);
    }
  }, [cluster.data?.servers, localId, selectedId, location.pathname]);
  const select = (id: string) => {
    if ((id === 'all' && (cluster.data?.servers.length ?? 0) > 1) || cluster.data?.servers.some((server) => server.id === id)) {
      const opener = document.activeElement;
      setSelection(id);
      requestAnimationFrame(() => {
        if (opener?.isConnected || document.activeElement !== document.body) return;
        document.querySelector<HTMLElement>('.bar-chip, .cluster-switcher, .desktop-dock-item[aria-current="page"]')?.focus({ preventScroll: true });
      });
      if (location.pathname.startsWith('/apps/')) void navigate('/apps');
      else if (location.pathname.startsWith('/app-store/')) void navigate('/app-store');
    }
  };
  return (
    <ClusterContext.Provider
      value={{
        data: cluster.data,
        selectedId,
        selectedServer,
        merged: selectedId === 'all',
        select,
        isPending: cluster.isPending,
        isError: cluster.isError,
        refetch: cluster.refetch,
      }}
    >
      {children}
    </ClusterContext.Provider>
  );
}

export const useOptionalCluster = () => useContext(ClusterContext);

/** How this page reaches the chosen server, in words and as a state. */
export function useClusterConnection() {
  const { selectedServer } = useCluster();
  const { userSettings } = useAppContext();
  const hubStatus = useConnectionStore((state) => state.status);
  const { watch, core, restart } = useHostUpdateWatch();
  const remote = selectedServer && !selectedServer.local ? selectedServer : null;
  const reading = useQuery({
    queryKey: ['cluster-server', remote?.id ?? 'none', 'telemetry'],
    queryFn: () => clusterRequest<Telemetry>(`/servers/${encodeURIComponent(remote?.id ?? '')}/read/telemetry`),
    enabled: !!remote && hubStatus === 'connected',
    staleTime: 9000,
    refetchInterval: 10000,
    refetchIntervalInBackground: false,
    retry: false,
  });
  const status =
    hubStatus !== 'connected' ? hubStatus : remote ? (reading.isError ? 'reconnecting' : reading.isPending ? 'connecting' : 'connected') : hubStatus;
  let address = userSettings.internalIp;
  if (remote) {
    try {
      address = new URL(remote.url).hostname;
    } catch {
      address = '';
    }
  }
  const restartingServer = !remote && restart?.job?.state === 'restarting';
  const updating = !remote && coreWatchIsActive(watch);
  const updateOffline =
    updating && (hubStatus !== 'connected' || (core?.available === true && (core.coreState !== 'running' || core.coreHealth !== 'healthy')));
  const connectionState = restartingServer ? 'update-offline' : updating ? (updateOffline ? 'update-offline' : 'updating') : status;
  const label = restartingServer
    ? 'Restarting server'
    : updating && watch
      ? watch.progressUnavailable
        ? 'Reconnecting'
        : coreUpdateTitle(watch.phase, watch.operation)
      : status === 'connected'
        ? address || 'Address unavailable'
        : status === 'connecting'
          ? 'Connecting'
          : 'Reconnecting';
  const description = restartingServer
    ? `${label}. ${restart?.job?.message ?? ''}`
    : updating
      ? `${label}. ${watch?.message ?? ''}`
      : status === 'connected' && address
        ? `Connected to ${remote?.name ?? 'admin server'} at ${address}`
        : label;
  return { state: connectionState, label, description };
}

export function ClusterConnection() {
  const tray = useContext(TrayFormContext);
  const { state: connectionState, label, description } = useClusterConnection();
  return (
    <output
      className={tray ? undefined : 'desktop-connection'}
      {...(tray && { part: 'tray.item', 'data-tray': 'connection', 'data-level': connectionState === 'connected' ? undefined : 'warning' })}
      data-connection-kind={connectionState === 'connected' ? 'address' : 'status'}
      data-connection-state={connectionState}
      aria-label={description}
    >
      {tray ? (
        <span part="tray.item.icon">{tray.picture('connection', <span className="shell-connection-dot" />)}</span>
      ) : (
        <>
          <span className={`desktop-connection-dot is-${connectionState}`} aria-hidden="true">
            {connectionState === 'connected' ? <span className="desktop-connection-pulse" /> : null}
          </span>
          <span className="desktop-connection-label">{label}</span>
        </>
      )}
    </output>
  );
}

export function useServerLabel() {
  const cluster = useCluster();
  const { preferences } = useDesktopDisplay();
  return cluster.merged
    ? (cluster.data?.name ?? preferences.serverName)
    : cluster.selectedServer && !cluster.selectedServer.local
      ? cluster.selectedServer.name
      : preferences.serverName;
}

export function ClusterServerLabel() {
  return <span>{useServerLabel()}</span>;
}

export function useCluster() {
  const value = useContext(ClusterContext);
  if (!value) throw new Error('ClusterProvider is missing');
  return value;
}

export function ClusterSwitcher() {
  const cluster = useCluster();
  const tray = useContext(TrayFormContext);
  const opener = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const opened = useOpenedOnce(open);
  const hasMultiple = (cluster.data?.servers.length ?? 0) >= 2;
  useIdlePreload(preloadSwitch, hasMultiple);
  if (!hasMultiple) return null;
  return (
    <>
      <button
        type="button"
        className={tray ? 'shell-control' : 'desktop-icon-button cluster-switcher'}
        {...(tray && { part: 'tray.item', 'data-tray': 'servers' })}
        ref={opener}
        aria-label={`Switch server in ${cluster.data?.name}`}
        aria-haspopup="dialog"
        aria-expanded={open}
        onPointerEnter={preloadSwitch}
        onFocus={preloadSwitch}
        onClick={() => setOpen(true)}
      >
        {tray ? (
          <span part="tray.item.icon">{tray.picture('servers', <IconSwitchHorizontal stroke={1.75} aria-hidden="true" />)}</span>
        ) : (
          <IconSwitchHorizontal size={20} aria-hidden="true" />
        )}
      </button>
      {opened ? (
        <Suspense fallback={null}>
          <ServerSelector open={open} onOpenChange={setOpen} returnFocus={() => opener.current} />
        </Suspense>
      ) : null}
    </>
  );
}
