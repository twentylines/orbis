import { useContext } from 'react';
import { ClusterContext } from './cluster-context';
import type { Cluster, ClusterServer } from './cluster';

/** Equal servers all manage each other, so each of them sees itself as the one in charge. A managed one sees only itself. */
export function seenFromHere(cluster: Cluster): Cluster {
  const { role, admin, servers } = cluster;
  const isMain = role === 'admin';
  const paired = servers.filter(({ local }) => !local);
  if (role !== 'member') return { ...cluster, isMain, others: paired };
  if (cluster.arrangement === 'equal' && paired.length)
    return {
      ...cluster,
      isMain,
      others: paired,
      role: 'admin',
      servers: servers.map((server) => ({ ...server, role: server.local ? 'admin' : 'member' })),
    };
  const others: ClusterServer[] = paired.length || !admin ? paired : [{ ...admin, url: '', role: 'admin', local: false }];
  return { ...cluster, isMain, others, servers: servers.filter(({ local }) => local) };
}

/** The servers whose apps can be opened from this one. A member knows only its admin server, and only by what that one sent. */
export function pairedServers(cluster: Cluster | undefined): ClusterServer[] {
  if (cluster?.role === 'admin') return cluster.servers.filter((server) => !server.local);
  const admin = cluster?.role === 'member' && cluster.admin?.apps ? cluster.admin : undefined;
  return admin ? [{ id: admin.id, name: admin.name, pairing: admin.pairing, url: '', role: 'admin', local: false }] : [];
}

export function pairedIconUrl(server: Pick<ClusterServer, 'id' | 'pairing'> & Partial<ClusterServer>, urn: string) {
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
