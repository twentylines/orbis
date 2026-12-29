import type { QueryClient } from '@tanstack/react-query';
import { type Cluster, type ClusterServer, clusterQueryKey } from '@/desktop/cluster';
import { pairedServers } from '@/desktop/cluster-data';
import { serverAppsQuery } from '@/desktop/paired-apps';
import { updateStatusQuery } from '@/desktop/server-state';
import { refreshPairedSystem } from './paired-systems';
import { command, pairedReleaseQuery } from './paired-updates';

/** The page opens after this long, even when a server still works on its list. Its card says so. */
const patience = 30_000;
const within = <T>(time: number, work: Promise<T>) => Promise.race([work, new Promise<void>((done) => setTimeout(done, time))]);

async function checkServer(queryClient: QueryClient, server: ClusterServer, operator: boolean) {
  const readApps = () => queryClient.fetchQuery({ ...serverAppsQuery(server), staleTime: 0, retry: false });
  const apps = await readApps();
  if (apps.offline) return;
  await Promise.allSettled([
    // An older Orbis cannot fetch its stores for others. It does so by itself every now and then.
    operator ? command(server.id, 'refresh-apps').then(readApps) : undefined,
    queryClient.fetchQuery({ ...updateStatusQuery(server), staleTime: 0 }),
    queryClient.fetchQuery({ ...pairedReleaseQuery(server), staleTime: 0 }),
    queryClient.invalidateQueries({ queryKey: ['cluster-server', server.id, 'sentinel'] }),
    operator ? refreshPairedSystem(queryClient, server, Date.now() + 2 * patience) : undefined,
  ]);
}

/** Reads which servers there are, then lets every one of them look for updates. */
export async function checkPairedServers(queryClient: QueryClient, refetchServers: () => Promise<unknown>, operator: boolean) {
  await refetchServers();
  const cluster = queryClient.getQueryData<Cluster>(clusterQueryKey);
  if (cluster?.role !== 'admin') return;
  await within(patience, Promise.allSettled(pairedServers(cluster).map((server) => checkServer(queryClient, server, operator))));
}
