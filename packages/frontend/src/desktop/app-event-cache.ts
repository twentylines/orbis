const statusQueries = new Set(['getApp', 'getAppJob', 'appEmbeddingCheck']);
const noUrns = new Set<string>();

export function appEventAffectsQuery(
  key: readonly unknown[],
  urns: ReadonlySet<string>,
  catalogue: boolean,
  reconnect = false,
  changedDetails = urns,
) {
  const first = key[0];
  if (typeof first === 'string') {
    if (['container-telemetry', 'docker-apps'].includes(first)) return true;
    return first === 'cluster-server' && ['apps', 'docker-apps', 'containers'].includes(String(key[2]));
  }
  if (!first || typeof first !== 'object') return false;
  const query = first as { _id?: string; path?: { urn?: string } };
  if (query._id === 'getInstalledApps') return true;
  if (query._id === 'appContext') return reconnect;
  if (catalogue && query._id === 'searchApps') return true;
  const urn = query.path?.urn;
  return typeof urn === 'string' && (reconnect || changedDetails.has(urn) || (urns.has(urn) && statusQueries.has(query._id ?? '')));
}

export function appMutationInvalidation(urn: string, lifecycle = false) {
  const urns = new Set([urn]);
  return (key: readonly unknown[]) => {
    if (lifecycle) return key[0] === 'tasks' || (key[0] === 'app-job' && key[2] === urn) || appEventAffectsQuery(key, urns, false, false, noUrns);
    const first = key[0];
    if (!first || typeof first !== 'object') return false;
    const query = first as { _id?: string; path?: { urn?: string } };
    return query?._id === 'getInstalledApps' || (query?._id === 'getApp' && query.path?.urn === urn);
  };
}

const storeQueries = new Set(['getAllAppStores', 'getEnabledAppStores', 'getInstalledApps', 'getGuestApps']);

export function appStoreMutationInvalidation(store?: string) {
  return (key: readonly unknown[]) => {
    const first = key[0];
    if (first === 'template-diff') return store === undefined;
    if (!first || typeof first !== 'object') return false;
    const query = first as { _id?: string; path?: { urn?: string }; query?: { storeId?: string } };
    if (query._id === 'searchApps') return store === undefined || !query.query?.storeId || query.query.storeId === store;
    if (query._id === 'getApp') {
      if (store === undefined) return true;
      const urn = query.path?.urn;
      const separator = urn?.indexOf(':') ?? -1;
      return separator > 0 && urn?.slice(separator + 1) === store;
    }
    if (query._id === 'getAppComposeDiff' || query._id === 'getAppConfigDiff') return store === undefined;
    return storeQueries.has(query._id ?? '');
  };
}
