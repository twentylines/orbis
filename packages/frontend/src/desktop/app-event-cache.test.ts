import { expect, test } from 'bun:test';
import {
  appEventAffectsQuery,
  installationInvalidation,
  appDetailsChanged,
  linksChanged,
  batchUpdateChanged,
  eventChangesCatalogue,
} from './app-event-cache';

test('resynchronizes open app details and backups after missed events while keeping unrelated host queries cached', () => {
  for (const id of ['getApp', 'getAppBackups', 'getUserConfig'])
    expect(appEventAffectsQuery([{ _id: id, path: { urn: 'missed:store' } }], new Set(), true, true)).toBe(true);
  expect(appEventAffectsQuery([{ _id: 'appContext' }], new Set(), true, true)).toBe(true);
  expect(appEventAffectsQuery(['orbis-host-update-inventory'], new Set(), true, true)).toBe(false);
});

test('refreshes app inventories and affected details without refetching unrelated monitoring and update inventories', () => {
  const urns = new Set(['test:store']);
  for (const key of [
    [{ _id: 'getInstalledApps' }],
    [{ _id: 'getApp', path: { urn: 'test:store' } }],
    ['container-telemetry', '/api/system/containers'],
    ['cluster-server', 'server', 'apps'],
  ])
    expect(appEventAffectsQuery(key, urns, false)).toBe(true);
  for (const key of [
    [{ _id: 'getApp', path: { urn: 'other:store' } }],
    [{ _id: 'appContext' }],
    [{ _id: 'userContext' }],
    ['system-telemetry'],
    ['host-telemetry'],
    ['orbis-host-update-inventory'],
    ['metric-history'],
    [{ _id: 'searchApps' }],
  ])
    expect(appEventAffectsQuery(key, urns, false)).toBe(false);
  expect(appEventAffectsQuery([{ _id: 'searchApps', _infinite: true }], urns, true)).toBe(true);
});

test('a status tick refreshes only status-bearing details for that app', () => {
  const urn = 'test:store';
  const urns = new Set([urn]);
  const statusOnly = new Set<string>();
  expect(appEventAffectsQuery([{ _id: 'getApp', path: { urn } }], urns, false, false, statusOnly)).toBe(true);
  expect(appEventAffectsQuery([{ _id: 'appEmbeddingCheck', path: { urn } }], urns, false, false, statusOnly)).toBe(true);
  expect(appEventAffectsQuery([{ _id: 'getAppBackups', path: { urn } }], urns, false, false, statusOnly)).toBe(false);
  expect(appEventAffectsQuery([{ _id: 'getAppBackups', path: { urn } }], urns, false, false, urns)).toBe(true);
});

import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { useAppStatus } from '@/modules/app/helpers/use-app-status';
import { getAppQueryKey } from '@/api-client/@tanstack/react-query.gen';

const optimisticUrn = 'cache-app:fixture';
const applyStatusThroughHook = (client: QueryClient) => {
  function StatusChange() {
    useAppStatus().setOptimisticStatus('installing', optimisticUrn);
    return null;
  }
  return renderToStaticMarkup(createElement(QueryClientProvider, { client }, createElement(StatusChange)));
};

test('optimistic app status safely ignores an absent cache entry without inventing a partial app response', () => {
  const client = new QueryClient();
  expect(() => applyStatusThroughHook(client)).not.toThrow();
  expect(client.getQueryData(getAppQueryKey({ path: { urn: optimisticUrn } }))).toBeUndefined();
  expect(client.getQueryCache().getAll()).toHaveLength(0);
  client.clear();
});

test('a loaded not-installed response remains complete instead of acquiring a fake partial operational app', () => {
  const client = new QueryClient();
  const key = getAppQueryKey({ path: { urn: optimisticUrn } });
  const value = { info: { urn: optimisticUrn, name: 'Fixture' }, app: null, metadata: { localSubdomain: 'saved' } };
  client.setQueryData([...key], value);
  expect(() => applyStatusThroughHook(client)).not.toThrow();
  expect(client.getQueryData<typeof value>([...key])).toEqual(value);
  client.clear();
});

test('optimistic status changes preserve the real operational app, catalogue metadata and saved configuration', () => {
  const client = new QueryClient();
  const key = getAppQueryKey({ path: { urn: optimisticUrn } });
  const value = {
    info: { urn: optimisticUrn, name: 'Fixture' },
    app: { id: 9, status: 'stopped', config: { FIELD: 'preserved' } },
    metadata: { localSubdomain: 'saved' },
  };
  client.setQueryData([...key], value);
  applyStatusThroughHook(client);
  expect(client.getQueryData<typeof value>([...key])).toEqual({ ...value, app: { ...value.app, status: 'installing' } });
  expect(value.app?.status).toBe('stopped');
  client.clear();
});

test('install and uninstall refresh catalogue and affected app without reloading host telemetry and unrelated apps', () => {
  const refresh = installationInvalidation('notes:store');
  for (const _id of ['getInstalledApps', 'searchApps', 'getAppSources', 'appContext', 'getGuestApps']) expect(refresh([{ _id }])).toBe(true);
  expect(refresh([{ _id: 'getApp', path: { urn: 'notes:store' } }])).toBe(true);
  expect(refresh([{ _id: 'getApp', path: { urn: 'other:store' } }])).toBe(false);
  expect(refresh(['host-telemetry'])).toBe(false);
  expect(refresh(['orbis-host-update-status'])).toBe(false);
});

test('link changes refresh both link lists and leave unrelated data alone', () => {
  for (const _id of ['getLinks', 'getGuestLinks']) expect(linksChanged([{ _id }])).toBe(true);
  for (const key of [['host-telemetry'], [{ _id: 'appContext' }], [{ _id: 'getInstalledApps' }]]) expect(linksChanged(key)).toBe(false);
});

test('app edits stay local, while updating all apps also refreshes their versions and backups', () => {
  const local = appDetailsChanged('notes:store');
  for (const key of [['app-job', 1, 'notes:store'], ['template-diff', 'notes:store'], [{ _id: 'getUserConfig', path: { urn: 'notes:store' } }]])
    expect(local(key)).toBe(true);
  for (const key of [['template-diff', 'other:store'], [{ _id: 'getAppBackups', path: { urn: 'other:store' } }], [{ _id: 'searchApps' }]]) {
    expect(local(key)).toBe(false);
    expect(batchUpdateChanged(key)).toBe(true);
  }
  for (const key of [['host-telemetry'], ['theme-packs'], [{ _id: 'getGuestLinks' }]]) {
    expect(local(key)).toBe(false);
    expect(batchUpdateChanged(key)).toBe(false);
  }
});

test('a failed install refreshes the Store, a status tick does not', () => {
  expect(['install_success', 'install_error', 'uninstall_success', 'update_success'].every(eventChangesCatalogue)).toBe(true);
  expect(['status_change', 'start_success', 'update_error'].some(eventChangesCatalogue)).toBe(false);
});
