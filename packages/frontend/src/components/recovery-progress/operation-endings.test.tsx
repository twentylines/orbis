import type { ReactElement, ReactNode } from 'react';
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { armStartedOperation, operationContinuityStorageName, writeOperationContinuity, type OperationContinuity } from './operation-continuity';

type Scene = { open: boolean; title: string; status?: string; detail?: string; actions?: ReactNode };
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

const { OperationBoundary } = await import('./operation-boundary');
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
let healthy: boolean;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance', 'Date'] });
  scene = undefined;
  healthy = true;
  restore = () => Response.json({ job: null });
  host = () => Response.json(update('complete'));
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const path = new URL(input instanceof Request ? input.url : String(input), 'http://localhost').pathname;
      if (path === '/api/system/operation-status') return Response.json({ state: 'idle' });
      if (path === '/api/health') return Response.json({ status: 'ok', details: { queue: { status: healthy ? 'up' : 'down' } } });
      if (path === '/api/system/build') return Response.json({ version: targetTag });
      if (path === '/api/host-updates/status') return host();
      if (path === '/api/system-backups/restores') return restore();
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

test('a record that cannot be read holds the screen only for a moment', async () => {
  restore = () => new Response(null, { status: 500 });
  remember('booting');
  await open(5000);
  expect(scene?.open).toBe(true);
  await wait(8000);
  expect(dashboard()).toBe(true);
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
  ['without its host', () => Response.json({ available: false })],
  ['unreadable', () => new Response(null, { status: 502 })],
  ['complete with another image', () => Response.json(update('complete', { imageMatches: false }))],
])('an update that is %s holds the screen only for a moment', async (_name, answer) => {
  host = answer;
  remember('booting', 'update');
  await open(5000);
  expect(dashboard()).toBe(false);
  await wait(8000);
  expect(dashboard()).toBe(true);
  expect(marker()).toBeNull();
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
