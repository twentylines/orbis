import { useEffect, useRef } from 'react';
import { type Query, useQueries, useQueryClient } from '@tanstack/react-query';
import { WrapWords } from '@/components/wrap-words/wrap-words';
import { clusterRequest, useCluster, type ClusterServer } from './cluster';
import { Button } from '@/components/ui/Button';
import { serverAppsQuery, type ClusterServerApps, type ServerApps } from './paired-apps';
import type { DownloadProgress } from './download-progress';
import { type PowerOrder, usePowerOrders } from './server-power';
import { WakeServer } from './wake-server';
import { useWindowVisible } from './window-visibility';
import '@/modules/app/components/app-status/app-status.css';
import './server-state.css';

export type ServerState = { kind: 'online' | 'updating' | 'offline' | 'checking'; label: string };
export type UpdateStatus = {
  available: boolean;
  enrolled?: boolean;
  currentTag?: string;
  imageMatches?: boolean;
  coreState?: string;
  coreHealth?: string;
  reason?: string;
  job?: {
    id?: string;
    state: string;
    targetTag: string;
    message?: string;
    phase?: string | null;
    backupPercent?: number | null;
    download?: DownloadProgress;
  };
};

export const updateStatusQuery = ({ id: serverId, pairing }: ClusterServer) => ({
  queryKey: ['cluster-server', serverId, 'update-status', pairing],
  queryFn: () => clusterRequest<UpdateStatus>(`/servers/${encodeURIComponent(serverId)}/read/update-status`),
  refetchIntervalInBackground: false,
  staleTime: 29_000,
  retry: false,
});
export const isUpdatingOrbis = (status?: { job?: { state: string } }) => ['queued', 'running', 'recovering'].includes(status?.job?.state ?? '');

/** An update restarts Orbis, so the server is quiet for some minutes. */
const updateSilence = 15 * 60_000;
/** A server that restarts or loses its network for a moment is not offline yet. */
const patience = 2 * 60_000;
type Away = { since?: number; quietFor?: number; suspended?: boolean };
export const isConnecting = (offline: Away | undefined) => !offline?.suspended && (offline?.quietFor ?? patience) < patience;
/** How soon to ask again. Whoever is waited for is asked more often. */
export const appsPace = (offline: Away | undefined, usual = 30_000, order?: PowerOrder) =>
  order ? 3000 : offline?.suspended || isConnecting(offline) ? 5000 : usual;
const powering = { wake: 'Waking', suspend: 'Suspending', restart: 'Restarting', poweroff: 'Shutting down' };
export const statusPace = ({ state }: { state: { data?: UpdateStatus; status: string; dataUpdatedAt: number } }) =>
  isUpdatingOrbis(state.data) ? 4000 : state.status === 'error' && Date.now() - state.dataUpdatedAt < patience ? 5000 : 30_000;

export function serverState({
  pending,
  failed,
  offline,
  order,
  update,
  updateReadAt = 0,
  now = Date.now(),
}: {
  pending?: boolean;
  failed?: boolean;
  offline?: Away;
  order?: PowerOrder;
  update?: { job?: { state: string } };
  updateReadAt?: number;
  now?: number;
}): ServerState {
  if (order?.action === 'poweroff' && order.left) return { kind: 'offline', label: 'Offline' };
  if (order) return { kind: 'checking', label: powering[order.action] };
  if (offline?.suspended) return { kind: 'offline', label: 'Suspended' };
  const away = Boolean(offline || failed);
  if (isUpdatingOrbis(update) && (!away || now - updateReadAt < updateSilence)) return { kind: 'updating', label: away ? 'Connecting' : 'Updating' };
  if (away && (offline ? isConnecting(offline) : now - updateReadAt < patience)) return { kind: 'checking', label: 'Connecting' };
  if (offline?.since) {
    const since = new Date(offline.since);
    const today = new Date(now).toDateString() === since.toDateString();
    const time = today
      ? since.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })
      : since.toLocaleDateString(undefined, { day: 'numeric', month: 'short' });
    return { kind: 'offline', label: `Offline since ${time}` };
  }
  if (away) return { kind: 'offline', label: 'Offline' };
  return pending ? { kind: 'checking', label: 'Checking' } : { kind: 'online', label: 'Online' };
}

/** For a card whose readings do not come. */
export const awayWords = (state: ServerState | undefined) =>
  !state || state.label.startsWith('Offline') || state.kind === 'updating' ? 'Offline' : state.kind === 'online' ? 'Connecting' : state.label;

/** For a sentence about a server that is away. Nothing while that is not known. */
export function awayWord(state: ServerState | undefined) {
  if (!state || state.kind === 'online' || state.label === 'Checking') return undefined;
  return state.label.startsWith('Offline') ? 'offline' : state.label.toLowerCase();
}

/** A server that did what it was asked for is read again at once. */
export function useRefreshAfterPower(orders: Record<string, PowerOrder>) {
  const queryClient = useQueryClient();
  const before = useRef(orders);
  useEffect(() => {
    const done = Object.keys(before.current).filter((id) => !orders[id]);
    before.current = orders;
    for (const id of done) void queryClient.invalidateQueries({ queryKey: ['cluster-server', id] }, { cancelRefetch: false });
  }, [orders, queryClient]);
}

export function useServerStates(servers: ClusterServer[]) {
  const visible = useWindowVisible();
  const admin = useCluster().data?.role === 'admin';
  const orders = usePowerOrders();
  useRefreshAfterPower(orders);
  const apps = useQueries({
    queries: servers.map((server) => ({
      ...serverAppsQuery(server),
      enabled: visible && !server.local,
      refetchInterval: ({ state }: Query<ServerApps>) => appsPace(state.data?.offline, undefined, orders[server.id]),
      retry: 1,
    })),
  });
  const updates = useQueries({
    queries: servers.map((server) => ({
      ...updateStatusQuery(server),
      enabled: visible && admin && !server.local,
      refetchInterval: statusPace,
    })),
  });
  return servers.map((server, index) =>
    server.local
      ? serverState({})
      : serverState({
          pending: apps[index]?.isPending,
          failed: apps[index]?.isError,
          offline: apps[index]?.data?.offline,
          order: orders[server.id],
          update: updates[index]?.data,
          updateReadAt: updates[index]?.dataUpdatedAt,
        }),
  );
}

const dots = {
  online: 'status-dot status-gray status-dot-animated status-green',
  updating: 'status-dot status-gray status-dot-animated',
  offline: 'status-dot status-gray status-red',
  checking: 'status-dot status-gray',
};

export const ServerStateLabel = ({ state }: { state: ServerState }) => (
  <span className="appStatus server-state">
    <span className={dots[state.kind]} aria-hidden="true" />
    <span className="orbis-control-label text-muted">{state.label}</span>
  </span>
);

/** What is missing in a list that shows the apps of several servers. Nothing while all of them answer. */
export function PairedServerNote({ list: { server, query, inventory, stale } }: { list: ClusterServerApps }) {
  const [state] = useServerStates([server]);
  if (stale)
    return (
      <div part="notice" className="workspace-message paired-server-note" aria-live="polite">
        <p>
          <strong>
            <WrapWords text={server.name} />
          </strong>{' '}
          {state?.kind === 'updating'
            ? 'is updating Orbis.'
            : `is ${state && state.label !== 'Checking' ? state.label.replace(/^./, (letter) => letter.toLowerCase()) : 'connecting'}. ${inventory ? 'You see its last known apps.' : 'Its apps appear here when it is back.'}`}
        </p>
        {state?.label === 'Suspended' || state?.label === 'Waking' ? (
          <WakeServer worded id={server.id} name={server.name} suspended={state.label === 'Suspended'} />
        ) : (
          <Button onClick={() => void query?.refetch()}>Retry</Button>
        )}
      </div>
    );
  return inventory?.omitted ? (
    <p className="paired-server-note">
      {inventory.omitted} more {inventory.omitted === 1 ? 'app is' : 'apps are'} only listed on {server.name} itself.
    </p>
  ) : null;
}
