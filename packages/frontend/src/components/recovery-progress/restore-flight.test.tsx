import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { operationContinuityStorageName } from './operation-continuity';
import { useCoast, useServerRestore } from './restore-flight';

const id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const job = (status: string, more: object = {}) => ({
  job: { id, status, stage: 'replace', message: 'Replacing the data', canCancel: false, updatedAt: 1, percent: null, ...more },
});
let answer: (path: string) => Response;
let hour = Date.now();
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'performance', 'Date'] });
  hour += 3_600_000;
  vi.setSystemTime(hour);
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => answer(new URL(input instanceof Request ? input.url : String(input), 'http://localhost').pathname)),
  );
});
afterEach(() => {
  cleanup();
  sessionStorage.clear();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});
const wait = async (time: number) => {
  for (let passed = 0; passed < time; passed += 500) await act(() => vi.advanceTimersByTimeAsync(500));
};
const working = (path: string, restore: object) => {
  if (path === '/api/system-backups/restores') return Response.json(restore);
  if (path === '/api/system/operation-status') return Response.json({ state: 'idle' });
  if (path === '/api/health') return Response.json({ status: 'ok', details: { queue: { status: 'up' } } });
  return new Response(null, { status: 404 });
};

test('a way without news goes on, never back and never to its end', async () => {
  const { result, rerender } = renderHook(({ base, on }) => useCoast(base, on), { initialProps: { base: 0.6, on: true } });
  const shown = [result.current];
  await wait(20_000);
  shown.push(result.current);
  // The next step begins behind the place the way has reached by itself.
  rerender({ base: 0.65, on: true });
  shown.push(result.current);
  await wait(600_000);
  shown.push(result.current);
  rerender({ base: 0.7, on: false });
  shown.push(result.current);
  expect(shown).toEqual([...shown].sort((a, b) => a - b));
  expect(shown[1]).toBeGreaterThan(0.7);
  expect(shown.at(-1)).toBeLessThan(1);
  rerender({ base: 1, on: false });
  expect(result.current).toBe(1);
  // Something else starts again from the beginning.
  rerender({ base: 0, on: false });
  expect(result.current).toBe(0);
});

test('a restore is followed while Orbis is away, and is done once the server is ready', async () => {
  let ready = false;
  answer = (path) => working(path, job('running'));
  const { result } = renderHook(() => useServerRestore(id));
  await wait(1000);
  expect(result.current).toMatchObject({ status: 'running', step: 'replace', away: false });
  expect(JSON.parse(sessionStorage.getItem(operationContinuityStorageName) ?? '{}')).toMatchObject({ jobId: id, operation: 'restore' });
  answer = () => new Response(null, { status: 502 });
  await wait(30_000);
  expect(result.current).toMatchObject({ status: 'running', step: 'replace', away: true, over: false });
  answer = (path) =>
    path === '/api/health' && !ready ? Response.json({ status: 'ok', maintenance: true }) : working(path, job('succeeded', { message: 'Done' }));
  await wait(6000);
  expect(result.current).toMatchObject({ status: 'running', step: 'check', away: false });
  ready = true;
  await wait(6000);
  expect(result.current).toMatchObject({ status: 'succeeded', over: false });
  expect(sessionStorage.getItem(operationContinuityStorageName)).toBeNull();
});

test('a server that knows nothing of it any more is told apart from one that is done', async () => {
  answer = (path) => working(path, { job: null });
  const { result } = renderHook(() => useServerRestore(id));
  await wait(4000);
  expect(result.current).toMatchObject({ status: 'succeeded', over: true });
});
