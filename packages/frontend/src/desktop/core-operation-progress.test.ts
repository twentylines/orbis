import { expect, test } from 'bun:test';
import { applyCoreUpdate } from './core-update-api';
import { advanceCoreUpdate, type CoreUpdateWatch } from './core-update-state';
import {
  observeCoreOperationProgress,
  parseCoreOperationProgress,
  readCoreOperationProgress,
  type CoreOperationProgress,
} from './core-operation-progress';

const id = '11111111-2222-4333-8444-555555555555';
const targetTag = 'v0.6.1-beta.4';
const accepted = () => {
  const watch = advanceCoreUpdate(null, { type: 'accepted', id, targetTag });
  if (!watch) throw new Error('Invalid accepted update fixture');
  return watch;
};
// What guard.rs answers to a page that has not been unlocked.
const answer = (job: object) => ({
  available: true,
  coreState: 'exited',
  coreHealth: 'unknown',
  suspended: false,
  job: { id, targetTag, download: null, ...job },
});
const progress = (phase: NonNullable<CoreOperationProgress['job']>['phase'], state: NonNullable<CoreOperationProgress['job']>['state'] = 'running') =>
  parseCoreOperationProgress(answer({ state, phase }));

test('independent phases update the matching operation during a main-server outage', () => {
  let watch: CoreUpdateWatch | null = accepted();
  for (const [phase, expected] of [
    ['preparing', 'preparing'],
    ['backing-up', 'backing-up'],
    ['downloading', 'downloading'],
    ['stopping', 'updating'],
    ['snapshotting', 'updating'],
    ['installing', 'updating'],
    ['starting', 'starting'],
    ['verifying', 'checking'],
  ] as const) {
    watch = observeCoreOperationProgress(watch, progress(phase));
    expect(watch?.phase).toBe(expected);
  }
  expect(observeCoreOperationProgress(null, progress('starting'))?.id).toBe(id);
});

test('terminal progress never declares the target ready or initiates a fresh terminal watch', () => {
  const completed = progress('complete', 'complete');
  expect(observeCoreOperationProgress(accepted(), completed)).toMatchObject({ phase: 'checking', progressUnavailable: true });
  expect(observeCoreOperationProgress(null, completed)).toBeNull();
  const ready = { ...accepted(), phase: 'ready' as const, refreshIssued: true };
  expect(observeCoreOperationProgress(ready, completed)).toBe(ready);
});

test('a different job or target cannot overwrite the accepted operation', () => {
  const watch = accepted();
  const other = progress('starting');
  if (!other.job) throw new Error('Missing progress fixture');
  other.job.id = '11111111-2222-4333-8444-555555555556';
  expect(observeCoreOperationProgress(watch, other)).toBe(watch);
  other.job.id = id;
  other.job.targetTag = 'v0.6.1-beta.5';
  expect(observeCoreOperationProgress(watch, other)).toBe(watch);
  expect(observeCoreOperationProgress(watch, { job: null })).toBe(watch);
});

test('a restored version waits for the dashboard itself instead of claiming it works', () => {
  const restored = progress('rolled-back', 'rolled-back');
  expect(observeCoreOperationProgress(accepted(), restored)).toMatchObject({ phase: 'recovering', progressUnavailable: true });
  expect(observeCoreOperationProgress(null, restored)).toBeNull();
});

test('needs a known job and never copies arbitrary server text', () => {
  for (const input of [
    null,
    { job: null },
    answer({ state: 'idle' }),
    answer({ id: 'invalid' }),
    answer({ state: 'running', targetTag: 'https://elsewhere.invalid' }),
  ])
    expect(() => parseCoreOperationProgress(input)).toThrow('unavailable');
  expect(parseCoreOperationProgress(answer({ state: 'running', phase: '/private/path', snapshot: '/private/path', download: {} }))).toEqual({
    job: { id, targetTag, state: 'running', phase: null },
  });
  expect(parseCoreOperationProgress({ available: true, job: null })).toEqual({ job: null });
  expect(observeCoreOperationProgress(accepted(), progress('aborted', 'failed'))?.phase).toBe('failed');
});

test('reads bounded streamed JSON without needing Orbis or a healthy build response', async () => {
  const original = globalThis.fetch;
  const expected = progress('starting');
  globalThis.fetch = (async (url, options) => {
    expect(url).toBe('/recovery/api/status');
    expect(options?.cache).toBe('no-store');
    expect(options?.redirect).toBe('error');
    return Response.json(answer({ state: 'running', phase: 'starting' }));
  }) as typeof fetch;
  try {
    expect(await readCoreOperationProgress()).toEqual(expected);
  } finally {
    globalThis.fetch = original;
  }
});

test('cancels an oversized progress stream without reading it to completion', async () => {
  const original = globalThis.fetch;
  let cancelled = false;
  globalThis.fetch = Object.assign(
    async () =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new Uint8Array(16 * 1024 + 1));
          },
          cancel() {
            cancelled = true;
          },
        }),
      ),
    { preconnect: original.preconnect },
  );
  try {
    await expect(readCoreOperationProgress()).rejects.toThrow('unavailable');
    expect(cancelled).toBe(true);
  } finally {
    globalThis.fetch = original;
  }
});

test('late samples from either feed cannot undo verification or mask recovery', () => {
  const checking = observeCoreOperationProgress(accepted(), progress('verifying'));
  expect(observeCoreOperationProgress(checking, progress('installing'))).toBe(checking);
  expect(advanceCoreUpdate(checking, { type: 'status', status: { available: true, job: progress('installing').job } })).toBe(checking);
  expect(observeCoreOperationProgress(checking, progress('installing', 'recovering'))?.phase).toBe('recovering');
  expect(observeCoreOperationProgress(checking, progress('aborted', 'failed'))?.phase).toBe('failed');
});

test('a proxy restart can lose the reply without submitting installation twice', async () => {
  const original = globalThis.fetch;
  const calls: string[] = [];
  globalThis.fetch = (async (path, init) => {
    calls.push(init?.method ?? 'GET');
    if (String(path).endsWith('/apply')) throw new TypeError('Connection closed');
    return Response.json(answer({ state: 'running', phase: 'installing' }));
  }) as typeof fetch;
  try {
    expect(await applyCoreUpdate(id, targetTag)).toEqual({ jobId: id, state: 'running' });
    expect(calls).toEqual(['POST', 'GET']);
    globalThis.fetch = Object.assign(async () => Response.json({ message: 'Update refused' }, { status: 409 }), { preconnect: original.preconnect });
    await expect(applyCoreUpdate(id, targetTag)).rejects.toThrow('Update refused');
  } finally {
    globalThis.fetch = original;
  }
});
