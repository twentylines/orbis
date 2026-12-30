import type { ReactElement, ReactNode } from 'react';
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { armStartedOperation, operationContinuityStorageName, writeOperationContinuity, type OperationContinuity } from './operation-continuity';

type Scene = { open: boolean; title: string; status?: string; detail?: string; progress?: number; actions?: ReactNode };
let scene: Scene | undefined;
vi.mock('react-router', () => ({ useLocation: () => ({ pathname: '/dashboard' }), useRevalidator: () => ({ revalidate: async () => undefined }) }));
vi.mock('@/components/startup/startup-boundary', () => ({ StartupBoundary: ({ children }: { children: ReactNode }) => children }));
vi.mock('@/components/startup/startup-surface', () => ({ StartupSurface: () => null }));
vi.mock('./recovery-scene', () => ({
  RecoveryScene: (value: Scene) => {
    scene = value;
    return value.open ? (value.actions as ReactElement) : null;
  },
}));
vi.mock('@/modules/system-reset/system-reset', () => ({ SystemResetWizard: () => null }));
vi.mock('@/lib/departure', () => ({ leaveForGood: () => left() }));

const { holdRestoreFlight } = await import('./restore-hold');
const { OperationBoundary } = await import('./operation-boundary');
await import('@/desktop/host-update-watch');
const left = vi.fn();
const id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const other = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const targetTag = 'v0.9.16';
const record = (status: string, own = id) => ({
  job: { id: own, status, stage: 'complete', message: 'The disk is full.', canCancel: false, updatedAt: 1, percent: null },
});
const update = (state: string, more = {}) => ({
  available: true,
  enrolled: true,
  imageMatches: true,
  coreState: 'running',
  coreHealth: 'healthy',
  currentTag: targetTag,
  job: { id, targetTag, state, message: 'The disk is full.' },
  ...more,
});
let restore: () => Response;
let host: () => Response;
let progress: () => Response;
let operation: () => object;
let healthy: boolean;
let hour = Date.now();

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance', 'Date'] });
  // The last answer is kept by the clock, which must not go back between tests.
  hour += 3_600_000;
  vi.setSystemTime(hour);
  scene = undefined;
  healthy = true;
  restore = () => Response.json({ job: null });
  host = () => Response.json(update('complete'));
  progress = () => Response.json({ statusCode: 404, message: 'This restore is over.' }, { status: 404 });
  operation = () => ({ state: 'idle' });
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(input instanceof Request ? input.url : String(input), 'http://localhost').pathname;
      if (path === '/api/system/operation-status') return Response.json(operation());
      if (path === '/api/health') return Response.json({ status: 'ok', details: { queue: { status: healthy ? 'up' : 'down' } } });
      if (path === '/api/system/build') return Response.json({ version: targetTag });
      if (path === '/api/host-updates/status') return host();
      if (path === '/api/system-backups/restores') return restore();
      if (path === '/api/system-backups/setup/progress' && JSON.parse(String(init?.body)).id === id) return progress();
      return new Response(null, { status: 503 });
    }),
  );
});
afterEach(() => {
  cleanup();
  sessionStorage.clear();
  left.mockClear();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const remember = (phase: OperationContinuity['phase'], operation: OperationContinuity['operation'] = 'restore') =>
  writeOperationContinuity(
    { version: 1, jobId: id, operation, savedAt: Date.now(), phase, ...(operation === 'restore' ? {} : { targetTag }) },
    sessionStorage,
  );
const open = async (time = 1000) => {
  render(
    <OperationBoundary>
      <p>Dashboard</p>
    </OperationBoundary>,
  );
  await wait(time);
};
const wait = async (time: number) => {
  for (let passed = 0; passed < time; passed += 100) await act(() => vi.advanceTimersByTimeAsync(100));
};
const dashboard = () => screen.queryByText('Dashboard') !== null;
const marker = () => sessionStorage.getItem(operationContinuityStorageName);

test('the page a finished restore reloaded into opens, and a later unreadable record does not close it', async () => {
  remember('booting');
  restore = () => Response.json(record('succeeded'));
  await open();
  expect(dashboard()).toBe(true);
  expect(marker()).toBeNull();
  restore = () => new Response(null, { status: 500 });
  await wait(30_000);
  expect(dashboard()).toBe(true);
  expect(left).not.toHaveBeenCalled();
});

test('a restore this page followed reloads once', async () => {
  armStartedOperation(id, 'restore', sessionStorage);
  restore = () => Response.json(record('succeeded'));
  await open(8000);
  expect(left).toHaveBeenCalledTimes(1);
  expect(JSON.parse(marker() ?? '{}').phase).toBe('reload');
});

test.each([
  ['signed out', () => new Response(null, { status: 401 })],
  ['not an operator', () => new Response(null, { status: 403 })],
  ['no record', () => Response.json({ job: null })],
  ['a different record', () => Response.json(record('succeeded', other))],
])('nothing is left to follow: %s', async (_name, answer) => {
  restore = answer;
  remember('booting');
  await open();
  expect(dashboard()).toBe(true);
  expect(left).not.toHaveBeenCalled();
  cleanup();
  remember('running');
  await open();
  expect(left).toHaveBeenCalledTimes(1);
  expect(marker()).toBeNull();
});

test('a server that is not ready keeps the screen until it is', async () => {
  healthy = false;
  remember('booting');
  await open(20_000);
  expect(scene?.open).toBe(true);
  expect(dashboard()).toBe(false);
  healthy = true;
  await wait(2000);
  expect(dashboard()).toBe(true);
});

const unreadable: [string, () => Response][] = [
  ['signed out', () => new Response(null, { status: 401 })],
  ['not an operator', () => new Response(null, { status: 403 })],
  ['unreadable', () => new Response(null, { status: 500 })],
];

test.each(unreadable)('a restore that unpacks while Orbis works is waited for: %s', async (_name, answer) => {
  restore = answer;
  progress = () => Response.json({ job: { ...record('running').job, stage: 'open', message: 'Unpacking the backup.', percent: 40 } });
  remember('running');
  await open(120_000);
  expect(scene?.open).toBe(true);
  expect(scene).toMatchObject({ title: 'Restoring', status: 'Restoring your server', detail: 'Unpacking the backup.', progress: 27 });
  expect(screen.queryByRole('button')).toBeNull();
  expect(left).not.toHaveBeenCalled();
  expect(marker()).not.toBeNull();
  progress = () => Response.json(record('succeeded'));
  await wait(12_000);
  expect(left).toHaveBeenCalledTimes(1);
});

test.each(unreadable)('a restore nobody can tell about is only left on purpose: %s', async (_name, answer) => {
  restore = answer;
  progress = () => new Response(null, { status: 503 });
  remember('running');
  await open(12_000);
  expect(scene?.open).toBe(true);
  expect(screen.queryByRole('button')).toBeNull();
  await wait(108_000);
  expect(left).not.toHaveBeenCalled();
  expect(scene).toMatchObject({ open: true, status: 'Orbis cannot see whether the restore is still running.' });
  expect(screen.getByRole('link', { name: 'Open Sentinel' }).getAttribute('href')).toBe('/recovery/');
  await act(async () => screen.getByRole('button', { name: 'Continue anyway' }).click());
  expect(left).toHaveBeenCalledTimes(1);
  expect(marker()).toBeNull();
});

test('a missing page of the proxy does not mean that a restore is over', async () => {
  restore = () => new Response('404 page not found', { status: 404 });
  progress = restore;
  remember('running');
  await open(60_000);
  expect(left).not.toHaveBeenCalled();
});

test('a restore that went back is explained and left without a session', async () => {
  restore = () => new Response(null, { status: 401 });
  progress = () => Response.json(record('rolled-back'));
  remember('running');
  await open(10_000);
  await act(async () => screen.getByRole('button', { name: 'Continue' }).click());
  await wait(100);
  expect(dashboard()).toBe(true);
});

test('what began after the last look keeps the screen', async () => {
  operation = () =>
    vi.mocked(fetch).mock.calls.some(([input]) => String(input).includes('/api/health'))
      ? { state: 'updating', operation: 'update' }
      : { state: 'idle' };
  host = () => Response.json(update('running'));
  remember('running');
  await open(30_000);
  expect(scene?.open).toBe(true);
  expect(left).not.toHaveBeenCalled();
});

test('a running restore is waited for', async () => {
  restore = () => Response.json({ job: { ...record('running').job, stage: 'replace' } });
  remember('running');
  await open(60_000);
  expect(scene?.open).toBe(true);
  expect(left).not.toHaveBeenCalled();
});

test('a restore that went back says why, and Continue works without its marker', async () => {
  restore = () => Response.json(record('rolled-back'));
  remember('running');
  await open(30_000);
  expect(scene).toMatchObject({ open: true, title: 'Previous state restored', detail: 'The disk is full.' });
  sessionStorage.clear();
  await act(async () => screen.getByRole('button', { name: 'Continue' }).click());
  await wait(100);
  expect(dashboard()).toBe(true);
});

test.each([
  ['forgotten', () => Response.json(update('complete', { job: null }))],
  ['replaced by another one', () => Response.json(update('complete', { job: { id: other, targetTag, state: 'complete' } }))],
])('an update that is %s holds the screen only for a moment', async (_name, answer) => {
  host = answer;
  remember('booting', 'update');
  await open(5000);
  expect(dashboard()).toBe(false);
  await wait(8000);
  expect(dashboard()).toBe(true);
  expect(marker()).toBeNull();
});

test.each([
  ['without its host', () => Response.json({ available: false })],
  ['unreadable', () => new Response(null, { status: 502 })],
])('an update nobody can tell about is only left on purpose: %s', async (_name, answer) => {
  host = answer;
  remember('running', 'update');
  await open(60_000);
  expect(left).not.toHaveBeenCalled();
  expect(scene).toMatchObject({ open: true, status: 'Orbis cannot see whether the update is still running.' });
  await act(async () => screen.getByRole('button', { name: 'Continue anyway' }).click());
  expect(left).toHaveBeenCalledTimes(1);
});

test.each([
  ['another image', { imageMatches: false }, 15_000, 'The update finished, but the Orbis that is running is not the one that was installed.'],
  [
    'a server that never reports it ready',
    { coreHealth: 'starting' },
    130_000,
    'The update finished, but the server does not report Orbis as ready.',
  ],
])('an update that ended with %s is a recovery case', async (_name, more, time, detail) => {
  host = () => Response.json(update('complete', more));
  remember('booting', 'update');
  await open(8000);
  expect(scene?.status).not.toBe('Update failed');
  await wait(time);
  expect(dashboard()).toBe(false);
  expect(scene).toMatchObject({ open: true, status: 'Update failed', detail });
  expect(screen.getByRole('link', { name: 'Open Sentinel' })).toBeTruthy();
  await act(async () => screen.getByRole('button', { name: 'Continue' }).click());
  await wait(100);
  expect(dashboard()).toBe(true);
  expect(marker()).toBeNull();
});

test('an update whose image is right after all still takes the usual way back', async () => {
  host = () => Response.json(update('complete', { imageMatches: false }));
  remember('running', 'update');
  await open(15_000);
  host = () => Response.json(update('complete'));
  await wait(5000);
  expect(left).toHaveBeenCalledTimes(1);
  expect(JSON.parse(marker() ?? '{}').phase).toBe('reload');
});

test('an update whose server gets ready late still takes the usual way back', async () => {
  healthy = false;
  remember('running', 'update');
  await open(20_000);
  expect(left).not.toHaveBeenCalled();
  healthy = true;
  await wait(5000);
  expect(left).toHaveBeenCalledTimes(1);
  expect(JSON.parse(marker() ?? '{}').phase).toBe('reload');
});

test('an update that still runs is waited for', async () => {
  host = () => Response.json(update('running'));
  remember('running', 'update');
  await open(60_000);
  expect(scene?.open).toBe(true);
  expect(left).not.toHaveBeenCalled();
});

test('a failed update says why, and Orbis can be opened when it works', async () => {
  host = () => Response.json(update('failed'));
  remember('running', 'update');
  await open(30_000);
  expect(scene).toMatchObject({ open: true, status: 'Update failed', detail: 'The disk is full.' });
  await act(async () => screen.getByRole('button', { name: 'Continue' }).click());
  expect(left).toHaveBeenCalledTimes(1);
  expect(marker()).toBeNull();
});

test('a restore that Memory Lane shows covers nothing, reloads nothing and keeps the page behind it', async () => {
  armStartedOperation(id, 'restore', sessionStorage);
  restore = () => Response.json(record('running'));
  let land: () => void = () => {};
  act(() => {
    land = holdRestoreFlight();
  });
  await open(3000);
  restore = () => new Response(null, { status: 502 });
  healthy = false;
  await wait(20_000);
  expect(dashboard()).toBe(true);
  expect(scene?.open).toBe(false);
  restore = () => Response.json(record('succeeded'));
  healthy = true;
  await wait(8000);
  expect(left).not.toHaveBeenCalled();
  expect(marker()).not.toBeNull();
  act(land);
  await wait(8000);
  expect(left).toHaveBeenCalledTimes(1);
});

const backup =
  (state: string, phase: string, more = {}) =>
  () =>
    Response.json({ ...update(state), currentTag: 'v0.9.15', job: { id, targetTag, state, phase, message: 'The disk is full.', ...more } });
const pressed = () => {
  const sent: string[] = [];
  const answer = globalThis.fetch;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string, init?: RequestInit) => {
      if (init?.method !== 'POST' || !/host-updates\/(apply|cancel)$/.test(String(input))) return answer(input, init);
      sent.push(`${String(input).split('/').at(-1)} ${init.body}`);
      return Response.json({ jobId: id, state: 'running' });
    }),
  );
  return sent;
};

test('a backup before an update can be cancelled while it runs', async () => {
  remember('running', 'update');
  host = backup('running', 'backing-up', { backupPercent: 47 });
  operation = () => ({ state: 'updating' });
  const sent = pressed();
  await open();
  act(() => screen.getByRole('button', { name: 'Cancel' }).click());
  await wait(200);
  expect(sent).toEqual([`cancel ${JSON.stringify({ jobId: id })}`]);
});

test('an update whose backup failed can go on without it', async () => {
  remember('running', 'update');
  host = backup('failed', 'backup-failed');
  const sent = pressed();
  await open(3000);
  expect(scene).toMatchObject({ open: true, status: 'Backup failed', detail: 'The disk is full.' });
  expect(left).not.toHaveBeenCalled();
  act(() => screen.getByRole('button', { name: 'Update without backup' }).click());
  await wait(200);
  expect(sent).toEqual([`apply ${JSON.stringify({ planId: id, withoutBackup: true })}`]);
});
