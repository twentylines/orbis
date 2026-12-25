import { afterEach, expect, it, vi } from 'vitest';
import { checkAppEntrance, checkBrowserConnection } from './app-frame-check';

const url = 'https://notes.home.lan/ui';
const path = '/.well-known/orbis-frame-1234567890abcdef12345678';
const signal = new AbortController().signal;
const reply = (reason: string) => new Response(null, { status: 204, headers: { 'X-Orbis-Window': reason } });

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('retries a route still loading without forwarding the dashboard credential', async () => {
  vi.useFakeTimers();
  const fetch = vi.fn().mockRejectedValueOnce(new Error('not yet')).mockResolvedValue(reply('ready'));
  vi.stubGlobal('fetch', fetch);
  const result = checkAppEntrance(url, path, signal);
  await vi.runAllTimersAsync();
  expect((await result).reason).toBe('window-ready');
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(fetch).toHaveBeenCalledWith(new URL(path, url), { method: 'HEAD', credentials: 'include', signal, redirect: 'error', cache: 'no-store' });
});

it('does not send a probe outside the app or continue after cancellation', async () => {
  const fetch = vi.fn();
  vi.stubGlobal('fetch', fetch);
  for (const unsafe of ['//bad.example/', 'https://other.test/', '/admin', `${path}?redirect=1`]) {
    expect((await checkAppEntrance(url, unsafe, signal)).reason).toBe('window-unavailable');
  }
  await checkAppEntrance(url, path, AbortSignal.abort());
  expect(fetch).not.toHaveBeenCalled();
});

it.each(['redirect', 'authentication-required'])('reports %s before loading a blocked login', async (reason) => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(reply(reason)));
  expect(await checkAppEntrance(url, path, signal)).toEqual({ status: 'unknown', reason });
});

it('stops on network failure even if the browser would emit an iframe load event', async () => {
  vi.useFakeTimers();
  const fetch = vi.fn().mockRejectedValue(new Error('offline'));
  vi.stubGlobal('fetch', fetch);
  const result = checkAppEntrance(url, path, signal);
  await vi.runAllTimersAsync();
  expect((await result).reason).toBe('window-unavailable');
  expect(fetch).toHaveBeenCalledTimes(4);
  expect((await checkBrowserConnection(url, signal)).reason).toBe('window-unavailable');
});
