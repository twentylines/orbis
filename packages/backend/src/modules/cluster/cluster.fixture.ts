import type { ClusterStateService } from './cluster-state.service';

export function joinCluster(state: ClusterStateService, admin: { id: string; name: string; secret: string }, clusterName = 'Fixture cluster') {
  return state.transaction((value) => {
    Object.assign(value, { name: clusterName, admin, role: 'member', nonces: [] });
    delete value.invite;
  });
}
