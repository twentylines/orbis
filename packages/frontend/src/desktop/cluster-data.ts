import { useContext } from 'react';
import { ClusterContext } from './cluster-context';
import type { Cluster, ClusterServer } from './cluster';

/** The servers whose apps can be opened from this one. A member knows only its admin server, and only by what that one sent. */
export function pairedServers(cluster: Cluster | undefined): ClusterServer[] {
  if (cluster?.role === 'admin') return cluster.servers.filter((server) => !server.local);
  const admin = cluster?.role === 'member' && cluster.admin?.apps ? cluster.admin : undefined;
  return admin ? [{ id: admin.id, name: admin.name, pairing: admin.pairing, url: '', role: 'admin', local: false }] : [];
}

export function pairedIconUrl(server: ClusterServer, urn: string) {
  const pairing = server.pairing ? `pairing=${encodeURIComponent(server.pairing)}&` : '';
  return `/api/cluster/servers/${encodeURIComponent(server.id)}/icon?${pairing}urn=${encodeURIComponent(urn)}`;
}

export const pairedContainersKey = (server: ClusterServer) => ['cluster-server', server.id, 'containers', server.pairing];

export function useServerPath() {
  const selectedServer = useContext(ClusterContext)?.selectedServer;
  return (path: string) => {
    if (!selectedServer || selectedServer.local) return path;
    const [pathname, query] = path.split('?');
    const resource = pathname?.replace('/api/system/', '');
    return `/api/cluster/servers/${encodeURIComponent(selectedServer.id)}/read/${resource}${query ? `?${query}` : ''}`;
  };
}
