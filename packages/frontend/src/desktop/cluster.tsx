import { dashboardFetch } from '@/lib/dashboard-session-transport';
import { useContext, useEffect, useRef, type ReactNode } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useLocation, useSearchParams } from 'react-router';
import type { AssistantFrom, ClusterArrangement, ServerLook } from '@runtipi/common/schemas/cluster';
import { useDesktopDisplay } from './preferences';
import { useAppContext } from '@/context/app-context';
import { useConnectionStore } from '@/stores/connection-store';
import { useHostUpdateWatch } from './host-update-watch';
import { coreWatchIsActive, coreUpdateTitle } from './core-update-state';
import { TrayFormContext } from './tray-form';
import { ClusterContext } from './cluster-context';
import { pairedServers, seenFromHere } from './cluster-data';
import { useIdlePreload } from '@/lib/idle-preload';
import { preloadPairedLibrary } from './paired-library-view';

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
  /** The picture somebody chose for it. */
  look?: ServerLook;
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
  admin?: { id: string; name: string; apps?: boolean; pairing?: string; look?: ServerLook };
};
export type ServerReading = { cpu: number | null; memory: number | null; online?: boolean };
export type ClusterContextValue = {
  data: Cluster | undefined;
  /** The server the readings of this page belong to. Only Monitor offers a choice. */
  selectedId: string;
  selectedServer: ClusterServer | undefined;
  select?: (id: string) => void;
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
  if (path.endsWith('/read/release')) return JSON.parse((await response.text()) || 'null') as T;
  return response.json() as Promise<T>;
}

export function ClusterProvider({ children }: { children: ReactNode }) {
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
  useIdlePreload(preloadPairedLibrary, pairedServers(cluster.data).length > 0);
  const selectedId = cluster.data?.localId ?? '';
  return (
    <ClusterContext.Provider
      value={{
        data: cluster.data,
        selectedId,
        selectedServer: cluster.data?.servers.find((server) => server.id === selectedId),
        isPending: cluster.isPending,
        isError: cluster.isError,
        refetch: cluster.refetch,
      }}
    >
      {children}
    </ClusterContext.Provider>
  );
}

export const serverParam = 'server';

/** Inside of it every reading belongs to the server that is chosen in the address. */
export function ChosenServer({ children }: { children: ReactNode }) {
  const cluster = useCluster();
  const [params, setParams] = useSearchParams();
  const location = useLocation();
  const asked = params.get(serverParam);
  const chosen = cluster.data?.servers.find((server) => server.id === asked) ?? cluster.selectedServer;
  const select = (id: string) =>
    setParams(
      (now) => {
        const next = new URLSearchParams(now);
        if (id === cluster.data?.localId) next.delete(serverParam);
        else next.set(serverParam, id);
        return next;
      },
      {
        replace: true,
        preventScrollReset: true,
        // The page is the same visit, so that nothing on it starts again.
        state: { ...location.state, entry: location.state?.entry ?? location.key },
      },
    );
  return (
    <ClusterContext.Provider value={{ ...cluster, selectedId: chosen?.id ?? cluster.selectedId, selectedServer: chosen, select }}>
      {children}
    </ClusterContext.Provider>
  );
}

export const useOptionalCluster = () => useContext(ClusterContext);

/** How this page reaches its server, in words and as a state. */
export function useClusterConnection() {
  const { userSettings } = useAppContext();
  const status = useConnectionStore((state) => state.status);
  const { watch, core, restart } = useHostUpdateWatch();
  const address = userSettings.internalIp;
  const restartingServer = restart?.job?.state === 'restarting';
  const updating = coreWatchIsActive(watch);
  const updateOffline =
    updating && (status !== 'connected' || (core?.available === true && (core.coreState !== 'running' || core.coreHealth !== 'healthy')));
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
        ? `Connected to this server at ${address}`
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

export function ClusterServerLabel() {
  return <span>{useDesktopDisplay().preferences.serverName}</span>;
}

export function useCluster() {
  const value = useContext(ClusterContext);
  if (!value) throw new Error('ClusterProvider is missing');
  return value;
}
