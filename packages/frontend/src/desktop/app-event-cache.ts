const storeQueries = new Set(['getAllAppStores', 'getEnabledAppStores', 'getInstalledApps', 'getGuestApps']);
const catalogueQueries = new Set(['searchApps', 'getAppSources']);
const statusQueries = new Set(['getApp', 'getAppJob', 'appEmbeddingCheck', 'appLifecycleGetUnfinishedUpdate']);
const noUrns = new Set<string>();

/** A failed installation can leave a stopped app behind, which the Store then shows as installed. */
const catalogueEvents = new Set(['install_success', 'install_error', 'uninstall_success', 'update_success']);
export const eventChangesCatalogue = (event: string) => catalogueEvents.has(event);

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
  if (catalogue && catalogueQueries.has(query._id ?? '')) return true;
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

export function linksChanged(key: readonly unknown[]) {
  const id = (key[0] as { _id?: string } | null)?._id;
  return id === 'getLinks' || id === 'getGuestLinks';
}

export function batchLifecycleChanged(key: readonly unknown[]) {
  const first = key[0];
  if (first === 'tasks' || first === 'app-job') return true;
  if (appEventAffectsQuery(key, noUrns, false)) return true;
  const query = first as { _id?: string; path?: { urn?: string } } | null;
  return query?._id === 'getGuestApps' || (!!query?.path?.urn && statusQueries.has(query._id ?? ''));
}

// An update can also change app versions, backup lists and template differences.
export function batchUpdateChanged(key: readonly unknown[]) {
  return (
    key[0] === 'template-diff' ||
    key[0] === 'tasks' ||
    key[0] === 'app-job' ||
    appEventAffectsQuery(key, noUrns, true, true) ||
    storeMembershipChanged(key)
  );
}

function storeMembershipChanged(key: readonly unknown[]) {
  const id = (key[0] as { _id?: string } | null)?._id;
  return id === 'appContext' || storeQueries.has(id ?? '');
}

export function appDetailsChanged(urn: string, catalogue = false) {
  const changed = new Set([urn]);
  return (key: readonly unknown[]) =>
    key[0] === 'tasks' ||
    (key[0] as { _id?: string } | null)?._id === 'getGuestApps' ||
    (key[0] === 'app-job' && key[2] === urn) ||
    (key[0] === 'template-diff' && key[1] === urn) ||
    appEventAffectsQuery(key, changed, catalogue);
}

export function installationInvalidation(urn: string) {
  const changed = appDetailsChanged(urn, true);
  return (key: readonly unknown[]) => changed(key) || storeMembershipChanged(key);
}

export function appStoreMutationInvalidation(store?: string) {
  return (key: readonly unknown[]) => {
    const first = key[0];
    if (first === 'template-diff') return store === undefined;
    if (!first || typeof first !== 'object') return false;
    const query = first as { _id?: string; path?: { urn?: string }; query?: { storeId?: string } };
    if (query._id === 'searchApps') return store === undefined || !query.query?.storeId || query.query.storeId === store;
    if (query._id === 'getAppSources') return true;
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
