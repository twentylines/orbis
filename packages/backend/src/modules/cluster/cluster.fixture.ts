import type { ClusterStateService } from './cluster-state.service';
import { type clusterRequest, peerRefusal } from './cluster-transport';
import type { PeerIdentity } from './cluster-wire';

export function joinCluster(state: ClusterStateService, admin: { id: string; name: string; secret: string }, clusterName = 'Fixture cluster') {
  return state.transaction((value) => {
    Object.assign(value, { name: clusterName, admin, role: 'member', nonces: [] });
    delete value.invite;
  });
}

export async function deliverPacket(
  state: ClusterStateService,
  channel: Parameters<typeof clusterRequest>[3],
  handler: (identity: PeerIdentity, body: Record<string, unknown>) => Promise<unknown>,
  path: Parameters<typeof clusterRequest>[1] = '/api/cluster/peer',
) {
  const result = channel.read(await state.receive(path, channel.packet, handler));
  if (result.status !== 200) throw peerRefusal(result.status, result.answer);
  return result.answer;
}
