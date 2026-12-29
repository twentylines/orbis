import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { holdRestoreFlight } from '@/components/recovery-progress/restore-hold';
import { observeSuspension, openSuspensionScreen, watchSuspension } from './suspension';

const origin = 'https://orbis.test';
const replace = vi.fn();
const probe = vi.fn();
const close = vi.fn();
let stop: () => void;
let hint: (event: { data: string }) => void;

function response(url = `${origin}/api/health`, status = 503, marked = true, redirected = false) {
  return { url, status, redirected, ok: status === 200, headers: new Headers(marked ? { 'X-Orbis-Suspended': '1' } : {}) } as Response;
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.resetAllMocks();
  vi.stubGlobal('window', Object.assign(new EventTarget(), { location: { origin, pathname: '/dashboard', replace }, setInterval, clearInterval }));
  vi.stubGlobal('fetch', probe);
  vi.stubGlobal(
    'BroadcastChannel',
    class {
      set onmessage(callback: typeof hint) {
        hint = callback;
      }
      close = close;
    },
  );
  stop = watchSuspension();
});

afterEach(() => {
  stop();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

test('only a marked local API outage opens the power screen, once', () => {
  observeSuspension(response('https://remote.test/api/health'));
  observeSuspension(response(`${origin}/apps/health`));
  observeSuspension(response(undefined, 503, false));
  observeSuspension(response(undefined, 503, true, true));
  observeSuspension(response(undefined, 502));
  expect(replace).not.toHaveBeenCalled();
  observeSuspension(response());
  observeSuspension(response());
  expect(replace).toHaveBeenCalledExactlyOnceWith('/');
});

test('a confirmed suspend and a simultaneous health probe share one navigation', () => {
  openSuspensionScreen();
  expect(replace).toHaveBeenCalledExactlyOnceWith('/');
  observeSuspension(response());
  openSuspensionScreen();
  expect(replace).toHaveBeenCalledTimes(1);
});

test('a departure the browser called off does not silence the next answer', () => {
  openSuspensionScreen();
  vi.advanceTimersByTime(15_000);
  observeSuspension(response());
  expect(replace).toHaveBeenCalledTimes(2);
});

test('a sibling tab prompts a check but cannot put another tab to sleep', async () => {
  probe.mockResolvedValueOnce(response(undefined, 503, false)).mockResolvedValueOnce(response());
  hint({ data: 'suspended' });
  hint({ data: 'suspended' });
  await vi.advanceTimersByTimeAsync(0);
  expect(probe).toHaveBeenCalledTimes(1);
  expect(replace).not.toHaveBeenCalled();
  window.dispatchEvent(new Event('online'));
  await vi.advanceTimersByTimeAsync(0);
  expect(replace).toHaveBeenCalledExactlyOnceWith('/');
});

test('a separate session recovers from a network error and detects suspension without a channel', async () => {
  stop();
  vi.stubGlobal('BroadcastChannel', undefined);
  stop = watchSuspension();
  probe.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(response());
  await vi.advanceTimersByTimeAsync(4000);
  expect(replace).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(4000);
  expect(probe).toHaveBeenCalledWith('/api/health', expect.objectContaining({ method: 'HEAD', cache: 'no-store', credentials: 'omit' }));
  expect(replace).toHaveBeenCalledExactlyOnceWith('/');
});

test('a probe resolving after unmount cannot redirect the user', async () => {
  probe.mockResolvedValue(response());
  window.dispatchEvent(new Event('online'));
  stop();
  await vi.advanceTimersByTimeAsync(8000);
  expect(close).toHaveBeenCalledTimes(1);
  expect(probe).toHaveBeenCalledTimes(1);
  expect(replace).not.toHaveBeenCalled();
});

test('Sentinel stays open while Orbis sleeps, unless it was the one asked to suspend', () => {
  window.location.pathname = '/recovery/';
  observeSuspension(response());
  expect(replace).not.toHaveBeenCalled();
  openSuspensionScreen();
  expect(replace).toHaveBeenCalledExactlyOnceWith('/');
});

test('a restore that Memory Lane shows is not taken for a suspended server', () => {
  const land = holdRestoreFlight();
  observeSuspension(response());
  expect(replace).not.toHaveBeenCalled();
  land();
  observeSuspension(response());
  expect(replace).toHaveBeenCalledOnce();
});
