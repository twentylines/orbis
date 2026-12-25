import type { ReactNode } from 'react';
import { useQueries } from '@tanstack/react-query';
import { WrapWords } from '@/components/wrap-words/wrap-words';
import { clusterRequest, useCluster, type ClusterServer } from './cluster';
import { serverAppsQuery } from './paired-apps';
import { useWindowVisible } from './window-visibility';
import '@/modules/app/components/app-status/app-status.css';
import './server-state.css';

export type ServerState = { kind: 'online' | 'updating' | 'offline' | 'checking'; label: string };
type UpdateStatus = { job?: { state: string } };

/** An update restarts Orbis, so the server is quiet for some minutes. */
const updateSilence = 15 * 60_000;

export function serverState({
  pending,
  failed,
  offline,
  update,
  updateReadAt = 0,
  now = Date.now(),
}: {
  pending?: boolean;
  failed?: boolean;
  offline?: { since?: number };
  update?: UpdateStatus;
  updateReadAt?: number;
  now?: number;
}): ServerState {
  const away = Boolean(offline || failed);
  if (['running', 'recovering'].includes(update?.job?.state ?? '') && (!away || now - updateReadAt < updateSilence))
    return { kind: 'updating', label: 'Updating' };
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

export function useServerStates(servers: ClusterServer[]) {
  const visible = useWindowVisible();
  const admin = useCluster().data?.role === 'admin';
  const apps = useQueries({
    queries: servers.map((server) => ({ ...serverAppsQuery(server.id), enabled: visible && !server.local, refetchInterval: 30_000, retry: 1 })),
  });
  const updates = useQueries({
    queries: servers.map((server) => ({
      queryKey: ['cluster-server', server.id, 'update-status'],
      queryFn: () => clusterRequest<UpdateStatus>(`/servers/${encodeURIComponent(server.id)}/read/update-status`),
      enabled: visible && admin && !server.local,
      refetchInterval: 30_000,
      refetchIntervalInBackground: false,
      staleTime: 29_000,
      retry: false,
    })),
  });
  return servers.map((server, index) =>
    server.local
      ? serverState({})
      : serverState({
          pending: apps[index]?.isPending,
          failed: apps[index]?.isError,
          offline: apps[index]?.data?.offline,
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

export function ServerHeading({ name, state, children }: { name: string; state: ServerState; children?: ReactNode }) {
  return (
    <header className="cluster-server-heading">
      <h2>
        <WrapWords text={name} />
      </h2>
      <ServerStateLabel state={state} />
      {children}
    </header>
  );
}
