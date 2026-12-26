import { afterEach, expect, it, vi } from 'vitest';
import { checkAppEntrance, checkBrowserConnection, enterLocalWindow } from './app-frame-check';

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

it('exchanges the ticket only at the dashboard hostname and verifies the cookie before framing', async () => {
  const fetch = vi.fn().mockResolvedValue(reply('ready'));
  vi.stubGlobal('fetch', fetch);
  const ticket = 'a'.repeat(64);
  expect(await enterLocalWindow('https://home.lan', { port: 21999, ticket }, signal)).toEqual({
    status: 'not-blocked-by-headers',
    reason: 'local-window',
    frameUrl: 'https://home.lan:21999/.well-known/orbis-window/open',
  });
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(fetch).toHaveBeenNthCalledWith(
    1,
    new URL('https://home.lan:21999/.well-known/orbis-window'),
    expect.objectContaining({ method: 'POST', credentials: 'include', body: ticket, redirect: 'error' }),
  );
  expect(fetch.mock.calls[1]?.[1]).not.toHaveProperty('body');
  fetch.mockResolvedValueOnce(reply('ready')).mockResolvedValueOnce(new Response(null, { status: 403 }));
  expect((await enterLocalWindow('http://10.1.2.3', { port: 21999, ticket }, signal)).reason).toBe('access-rejected');
  for (const port of [80, 443, 20999, 22000, 21000.5])
    expect((await enterLocalWindow('http://10.1.2.3', { port, ticket }, signal)).frameUrl).toBeUndefined();
  expect(fetch).toHaveBeenCalledTimes(4);
});

it('stops waiting for a filtered port in two seconds', async () => {
  const timer = vi.spyOn(AbortSignal, 'timeout');
  vi.stubGlobal(
    'fetch',
    vi.fn(
      (_url: URL, { signal }: { signal: AbortSignal }) => new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason))),
    ),
  );
  const result = await enterLocalWindow('http://10.1.2.3', { port: 21001, ticket: 'b'.repeat(64) }, signal);
  expect(timer).toHaveBeenCalledWith(2000);
  timer.mockRestore();
  expect(result).toEqual({ status: 'unknown', reason: 'entrance-unavailable' });
});

it('offers recovery for an app that rejects the new Host or its proxy', async () => {
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(reply('ready'))
    .mockResolvedValueOnce(new Response(null, { status: 421 }));
  vi.stubGlobal('fetch', fetch);
  expect(await enterLocalWindow('https://10.1.2.3', { port: 21998, ticket: 'c'.repeat(64) }, signal)).toEqual({
    status: 'blocked',
    reason: 'address-rejected',
  });
});

it('explains why a ticket cannot be redeemed outside the local network', async () => {
  const fetch = vi.fn().mockResolvedValue(new Response(null, { status: 403 }));
  vi.stubGlobal('fetch', fetch);
  expect(await enterLocalWindow('https://10.1.2.3', { port: 21998, ticket: 'c'.repeat(64) }, signal)).toEqual({
    status: 'blocked',
    reason: 'local-operator',
  });
  expect(fetch).toHaveBeenCalledTimes(1);
});

it('keeps an insecure redirect out of an HTTPS frame', async () => {
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(reply('ready'))
    .mockResolvedValueOnce(new Response(null, { status: 422 }));
  vi.stubGlobal('fetch', fetch);
  expect(await enterLocalWindow('https://10.1.2.3', { port: 21998, ticket: 'c'.repeat(64) }, signal)).toEqual({
    status: 'blocked',
    reason: 'mixed-content',
  });
});
