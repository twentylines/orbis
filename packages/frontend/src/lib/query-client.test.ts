import { expect, test } from 'bun:test';
import { QueryObserver } from '@tanstack/react-query';
import { appMutationInvalidation, appStoreMutationInvalidation } from '@/desktop/app-event-cache';
import { clearAccountQueries, createAppQueryClient } from './query-client';

function watchedQueries() {
  const client = createAppQueryClient();
  const requests = { apps: 0, monitoring: 0 };
  const unsubscribe = (['apps', 'monitoring'] as const).map((key) => {
    client.setQueryData([key], 0);
    return new QueryObserver(client, {
      queryKey: [key],
      queryFn: () => ++requests[key],
      staleTime: Number.POSITIVE_INFINITY,
    }).subscribe(() => undefined);
  });
  client.setQueryData(['inactive'], 'retained');
  return {
    client,
    requests,
    close: () => {
      for (const stop of unsubscribe) stop();
      client.clear();
    },
  };
}

test('read-only reviews preserve active and inactive query caches', async () => {
  const scope = watchedQueries();
  try {
    const mutation = scope.client.getMutationCache().build(scope.client, {
      meta: { invalidates: false },
      mutationFn: async () => ({ planId: 'review-only' }),
    });
    expect(await mutation.execute(undefined)).toEqual({ planId: 'review-only' });
    await Bun.sleep(0);
    expect(scope.requests).toEqual({ apps: 0, monitoring: 0 });
    expect(
      scope.client
        .getQueryCache()
        .getAll()
        .every((query) => !query.state.isInvalidated),
    ).toBe(true);
    expect(scope.client.getQueryData<string>(['inactive'])).toBe('retained');
  } finally {
    scope.close();
  }
});

test('state-changing operations retain the existing global refresh', async () => {
  const scope = watchedQueries();
  try {
    await scope.client
      .getMutationCache()
      .build(scope.client, { mutationFn: async () => 'saved' })
      .execute(undefined);
    await Bun.sleep(0);
    expect(scope.requests).toEqual({ apps: 1, monitoring: 1 });
    expect(scope.client.getQueryCache().find({ queryKey: ['inactive'] })?.state.isInvalidated).toBe(true);
  } finally {
    scope.close();
  }
});

test('a schedule save updates its dependent cache without refetching apps or monitoring', async () => {
  const scope = watchedQueries();
  try {
    await scope.client
      .getMutationCache()
      .build(scope.client, {
        meta: { invalidates: false },
        mutationFn: async () => '03:00',
        onSuccess: (time) => scope.client.setQueryData(['schedule'], time),
      })
      .execute(undefined);
    expect(scope.client.getQueryData<string>(['schedule'])).toBe('03:00');
    expect(scope.requests).toEqual({ apps: 0, monitoring: 0 });
  } finally {
    scope.close();
  }
});

test('starting an app refreshes its status, installed counts and tasks while leaving the catalogue and unrelated queries alone', async () => {
  const client = createAppQueryClient();
  const urn = 'test:store';
  const observed = [
    { key: [{ _id: 'getInstalledApps' }], expected: 1 },
    { key: [{ _id: 'getApp', path: { urn } }], expected: 1 },
    { key: [{ _id: 'getAppBackups', path: { urn } }], expected: 0 },
    { key: [{ _id: 'getApp', path: { urn: 'other:store' } }], expected: 0 },
    { key: ['tasks'], expected: 1 },
    { key: ['app-job', 1, urn], expected: 1 },
    { key: ['app-job', 1, 'other:store'], expected: 0 },
    { key: [{ _id: 'searchApps' }], expected: 0 },
    { key: [{ _id: 'appContext' }], expected: 0 },
    { key: ['host-telemetry'], expected: 0 },
  ];
  const subscriptions = observed.map(({ key, expected }) => {
    let requests = 0;
    client.setQueryData(key, 0);
    const unsubscribe = new QueryObserver(client, {
      queryKey: key,
      queryFn: () => ++requests,
      staleTime: Number.POSITIVE_INFINITY,
    }).subscribe(() => undefined);
    return { key, expected, unsubscribe, count: () => requests };
  });
  try {
    await client
      .getMutationCache()
      .build(client, {
        meta: { invalidates: appMutationInvalidation(urn, true) },
        mutationFn: async () => ({ success: true }),
      })
      .execute(undefined);
    expect(subscriptions.map(({ count }) => count())).toEqual(subscriptions.map(({ expected }) => expected));
    for (const { key, expected } of subscriptions) expect(client.getQueryData<number>(key)).toEqual(expected);
  } finally {
    for (const { unsubscribe } of subscriptions) unsubscribe();
    client.clear();
  }
});

test('a review can still refresh its own resource explicitly', async () => {
  const scope = watchedQueries();
  try {
    await scope.client
      .getMutationCache()
      .build(scope.client, {
        meta: { invalidates: false },
        mutationFn: async () => 'reviewed',
        onSuccess: () => scope.client.invalidateQueries({ queryKey: ['apps'] }),
      })
      .execute(undefined);
    expect(scope.requests).toEqual({ apps: 1, monitoring: 0 });
    expect(scope.client.getQueryCache().find({ queryKey: ['inactive'] })?.state.isInvalidated).toBe(false);
  } finally {
    scope.close();
  }
});

test.each([
  { description: 'changing one store', store: 'custom', allStores: 0 },
  { description: 'refreshing all stores', store: undefined, allStores: 1 },
])('$description updates the affected catalogue without refreshing settings', async ({ store, allStores }) => {
  const client = createAppQueryClient();
  const observed = [
    { key: [{ _id: 'getAllAppStores' }], reads: 1 },
    { key: [{ _id: 'getEnabledAppStores' }], reads: 1 },
    { key: [{ _id: 'getInstalledApps' }], reads: 1 },
    { key: [{ _id: 'getGuestApps' }], reads: 1 },
    { key: [{ _id: 'searchApps', _infinite: true, query: { search: 'music' } }], reads: 1 },
    { key: [{ _id: 'searchApps', _infinite: true, query: { storeId: 'custom' } }], reads: 1 },
    { key: [{ _id: 'searchApps', _infinite: true, query: { storeId: 'other' } }], reads: allStores },
    { key: [{ _id: 'getApp', path: { urn: 'media:custom' } }], reads: 1 },
    { key: [{ _id: 'getApp', path: { urn: 'media:other' } }], reads: allStores },
    { key: [{ _id: 'getAppConfigDiff', path: { urn: 'media:other' } }], reads: allStores },
    { key: [{ _id: 'getAppComposeDiff', path: { urn: 'media:other' } }], reads: allStores },
    { key: ['template-diff', 'adopted:_user'], reads: allStores },
    { key: [{ _id: 'appContext' }], reads: 0 },
    { key: [{ _id: 'getUserConfig', path: { urn: 'media:custom' } }], reads: 0 },
    { key: ['framework-workspace-appearance', 7, 1], reads: 0 },
    { key: ['drive-health', '/api/system/drives'], reads: 0 },
  ];
  const subscriptions = observed.map(({ key, reads }) => {
    client.setQueryData(key, 0);
    let requests = 0;
    const unsubscribe = new QueryObserver(client, {
      queryKey: key,
      queryFn: () => ++requests,
      staleTime: Number.POSITIVE_INFINITY,
    }).subscribe(() => undefined);
    return { unsubscribe, requests: () => requests, reads };
  });
  try {
    await client
      .getMutationCache()
      .build(client, { meta: { invalidates: appStoreMutationInvalidation(store) }, mutationFn: async () => true })
      .execute(undefined);
    expect(subscriptions.map(({ requests }) => requests())).toEqual(subscriptions.map(({ reads }) => reads));
  } finally {
    for (const { unsubscribe } of subscriptions) unsubscribe();
    client.clear();
  }
});

test('failed reviews do not disturb unrelated caches', async () => {
  const scope = watchedQueries();
  try {
    const mutation = scope.client.getMutationCache().build(scope.client, {
      meta: { invalidates: false },
      mutationFn: async () => {
        throw new Error('Compatibility unavailable');
      },
    });
    await expect(mutation.execute(undefined)).rejects.toThrow('Compatibility unavailable');
    expect(scope.requests).toEqual({ apps: 0, monitoring: 0 });
  } finally {
    scope.close();
  }
});

test('signing out clears account queries and mutation data while retaining the signed-out session', async () => {
  const client = createAppQueryClient();
  const key = ['session'];
  client.setQueryData(key, { isLoggedIn: true });
  client.setQueryData(['app-settings'], { draft: 'private account data' });
  client.setQueryData(['passkeys'], ['account credential metadata']);
  await client
    .getMutationCache()
    .build(client, { meta: { invalidates: false }, mutationFn: async () => 'saved account result' })
    .execute(undefined);

  await clearAccountQueries(client, key, { isLoggedIn: false });

  expect(client.getQueryData<{ isLoggedIn: boolean }>(key)).toEqual({ isLoggedIn: false });
  expect(client.getQueryCache().getAll()).toHaveLength(1);
  expect(client.getMutationCache().getAll()).toHaveLength(0);
  client.clear();
});

test('a late account response cannot repopulate the cache after sign-out', async () => {
  const client = createAppQueryClient();
  let completeRequest: (value: string) => void = () => undefined;
  const request = client.fetchQuery({
    queryKey: ['private-account'],
    queryFn: () =>
      new Promise<string>((resolve) => {
        completeRequest = resolve;
      }),
  });
  const cancelled = request.catch(() => undefined);

  await clearAccountQueries(client, ['session'], { isLoggedIn: false });
  completeRequest('late private response');
  await cancelled;
  await Bun.sleep(0);

  expect(client.getQueryData(['private-account'])).toBeUndefined();
  expect(client.getQueryCache().getAll()).toHaveLength(1);
  expect(client.getQueryData<{ isLoggedIn: boolean }>(['session'])).toEqual({ isLoggedIn: false });
  client.clear();
});
