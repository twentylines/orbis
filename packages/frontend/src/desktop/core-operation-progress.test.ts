import { expect, test } from 'bun:test';
import { applyCoreUpdate } from './core-update-api';
import { advanceCoreUpdate, type CoreUpdateWatch } from './core-update-state';
import {
  observeCoreOperationProgress,
  maintenancePageReady,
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
const progress = (phase: NonNullable<CoreOperationProgress['job']>['phase'], state: NonNullable<CoreOperationProgress['job']>['state'] = 'running') =>
  parseCoreOperationProgress({ version: 1, job: { id, targetTag, state, phase } });

test('independent phases update the matching operation during a main-server outage', () => {
  let watch: CoreUpdateWatch | null = accepted();
  for (const [phase, expected] of [
    ['preparing', 'preparing'],
    ['downloading', 'downloading'],
    ['updating-sentinel', 'updating-sentinel'],
    ['updating-host', 'updating-host'],
    ['installing', 'updating'],
    ['restarting', 'offline'],
    ['starting', 'starting'],
    ['verifying', 'checking'],
  ] as const) {
    watch = observeCoreOperationProgress(watch, progress(phase));
    expect(watch?.phase).toBe(expected);
  }
  expect(observeCoreOperationProgress(null, progress('restarting'))?.id).toBe(id);
});

test('terminal progress never declares the target ready or initiates a fresh terminal watch', () => {
  const completed = progress(null, 'complete');
  expect(observeCoreOperationProgress(accepted(), completed)?.phase).toBe('checking');
  expect(observeCoreOperationProgress(null, completed)).toBeNull();
  const ready = { ...accepted(), phase: 'ready' as const, refreshIssued: true };
  expect(observeCoreOperationProgress(ready, completed)).toBe(ready);
});

test('a different job or target cannot overwrite the accepted operation', () => {
  const watch = accepted();
  const other = progress('restarting');
  if (!other.job) throw new Error('Missing progress fixture');
  other.job.id = '11111111-2222-4333-8444-555555555556';
  expect(observeCoreOperationProgress(watch, other)).toBe(watch);
  other.job.id = id;
  other.job.targetTag = 'v0.6.1-beta.5';
  expect(observeCoreOperationProgress(watch, other)).toBe(watch);
  expect(observeCoreOperationProgress(watch, { version: 1, job: null })).toBe(watch);
});

test('rejects malformed or private progress fields and never copies arbitrary server text', () => {
  const valid = { version: 1, job: { id, targetTag, state: 'running', phase: 'restarting' } };
  for (const input of [
    null,
    { ...valid, token: 'private' },
    { ...valid, job: { ...valid.job, snapshot: '/private/path' } },
    { ...valid, job: { ...valid.job, phase: 'staged' } },
    { ...valid, job: { ...valid.job, state: 'idle' } },
    { ...valid, job: { ...valid.job, download: {} } },
    { ...valid, job: { ...valid.job, id: 'invalid' } },
  ])
    expect(() => parseCoreOperationProgress(input)).toThrow('unavailable');
  expect(observeCoreOperationProgress(accepted(), progress(null, 'failed'))?.phase).toBe('failed');
});

test('reads bounded streamed JSON without needing Orbis or a healthy build response', async () => {
  const original = globalThis.fetch;
  const expected = progress('restarting');
  globalThis.fetch = (async (url, options) => {
    expect(url).toBe('/api/system/core-update-progress');
    expect(options?.cache).toBe('no-store');
    expect(options?.redirect).toBe('error');
    return new Response(JSON.stringify(expected));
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

test('only the maintenance page for the accepted job can take over the current tab', async () => {
  const original = globalThis.fetch;
  const url = 'https://orbis.test/updates';
  try {
    for (const [job, target, marker, expected] of [
      [id, targetTag, '1', true],
      [id, 'v0.6.1', '1', false],
      ['other', targetTag, '1', false],
      [id, targetTag, '0', false],
    ] as const) {
      globalThis.fetch = (async (input, init) => {
        expect(input).toBe(url);
        expect(init).toMatchObject({ method: 'HEAD', cache: 'no-store', redirect: 'error', credentials: 'same-origin' });
        return new Response(null, { headers: { 'X-Orbis-Update': marker, 'X-Orbis-Update-Job': job, 'X-Orbis-Update-Target': target } });
      }) as typeof fetch;
      expect(await maintenancePageReady(id, targetTag, new AbortController().signal, url)).toBe(expected);
    }
  } finally {
    globalThis.fetch = original;
  }
});

test('late samples from either feed cannot undo verification or mask recovery', () => {
  const checking = observeCoreOperationProgress(accepted(), progress('verifying'));
  expect(observeCoreOperationProgress(checking, progress('installing'))).toBe(checking);
  expect(advanceCoreUpdate(checking, { type: 'status', status: { available: true, job: progress('installing').job } })).toBe(checking);
  expect(observeCoreOperationProgress(checking, progress('installing', 'recovering'))?.phase).toBe('recovering');
  expect(observeCoreOperationProgress(checking, progress(null, 'failed'))?.phase).toBe('failed');
  const restart = observeCoreOperationProgress(accepted(), progress('restarting'));
  expect(restart?.message).not.toBe('Orbis is restarting.');
});

test('a proxy restart can lose the reply without submitting installation twice', async () => {
  const original = globalThis.fetch;
  const calls: string[] = [];
  globalThis.fetch = (async (path, init) => {
    calls.push(init?.method ?? 'GET');
    if (String(path).endsWith('/apply')) throw new TypeError('Connection closed');
    return Response.json(progress('installing'));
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

test('measure only validated matching component work and reject stale counts without certifying completion', () => {
  const sample = (completed: number, phase = 'updating-host') =>
    parseCoreOperationProgress({ version: 1, job: { id, targetTag, phase, state: 'running', component: { completed, total: 6 } } });
  const current = observeCoreOperationProgress(accepted(), sample(4));
  expect(current?.component?.completed).toBe(4);
  expect(observeCoreOperationProgress(current, sample(3))?.component?.completed).toBe(4);
  expect(observeCoreOperationProgress(current, sample(6))?.phase).toBe('updating-host');
  expect(observeCoreOperationProgress(current, progress('installing'))?.component).toBeUndefined();
  for (const count of [-1, 1.5, 7]) expect(() => sample(count)).toThrow();
  expect(() => sample(1, 'installing')).toThrow();
});

test('shows a public diagnostic only for a failed or interrupted job', () => {
  const stopped = { ...progress('installing', 'interrupted').job, issue: 'file-missing' };
  expect(parseCoreOperationProgress({ version: 1, job: stopped }).job?.issue).toBe('file-missing');
  expect(() => parseCoreOperationProgress({ version: 1, job: { ...stopped, state: 'running' } })).toThrow();
  for (const issue of ['/private/log', 'constructor', 'new-host-code']) {
    expect(parseCoreOperationProgress({ version: 1, job: { ...stopped, issue } }).job).toEqual(progress('installing', 'interrupted').job);
  }
});
