import { afterEach, describe, expect, it, vi } from 'vitest';
import type { LoggerService } from '@/core/logger/logger.service';
import { GithubService } from './github.service';

const version = '4.12.0';
const release = { tag_name: 'v4.13.0', body: 'release notes', created_at: '2026-11-30T00:00:00Z', draft: false, prerelease: false };

function response(value: unknown) {
  return new Response(JSON.stringify(value), { headers: { 'content-type': 'application/json' } });
}

function service() {
  return new GithubService({ debug: vi.fn() } as unknown as LoggerService);
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('optional Runtipi release news', () => {
  it('shares two network requests across cold refreshes and returns local version before they settle', async () => {
    const pending = Promise.withResolvers<void>();
    const requests = vi.fn(async (url: string) => {
      await pending.promise;
      return response(url.endsWith('/latest') ? release : [release, { ...release, tag_name: 'unversioned' }, { ...release, prerelease: true }]);
    });
    vi.stubGlobal('fetch', requests);
    const github = service();
    const refreshes = Array.from({ length: 8 }, () => github.refreshReleaseNews());
    expect(new Set(refreshes).size).toBe(1);
    expect(github.getCachedReleaseNews(version)).toMatchObject({ current: version, status: 'unavailable', checkedAt: null });
    pending.resolve();
    await Promise.all(refreshes);
    expect(github.getCachedReleaseNews(version)).toMatchObject({
      current: version,
      latest: release.tag_name,
      status: 'fresh',
      releases: [{ version: release.tag_name, body: release.body }],
    });
    await github.refreshReleaseNews();
    expect(requests).toHaveBeenCalledTimes(2);
  });

  it('aborts both requests at the deadline, keeps stale metadata and backs off', async () => {
    vi.useFakeTimers();
    const requests = vi.fn(async (url: string) => response(url.endsWith('/latest') ? release : [release]));
    vi.stubGlobal('fetch', requests);
    const github = service();
    await github.refreshReleaseNews();
    const initial = github.getCachedReleaseNews(version);
    vi.setSystemTime(Date.now() + 61 * 60 * 1000);
    const signals: AbortSignal[] = [];
    const blocked = vi.fn((_url: string, options: RequestInit) => {
      const signal = options.signal as AbortSignal;
      signals.push(signal);
      return new Promise<Response>((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
    });
    vi.stubGlobal('fetch', blocked);

    const refresh = github.refreshReleaseNews();
    expect(github.getCachedReleaseNews(version)).toEqual({ ...initial, status: 'stale' });
    await vi.advanceTimersByTimeAsync(3000);
    await refresh;
    expect(signals).toHaveLength(2);
    expect(signals.every((signal) => signal.aborted)).toBe(true);
    expect(github.getCachedReleaseNews(version)).toEqual({ ...initial, status: 'stale' });
    await github.refreshReleaseNews();
    expect(blocked).toHaveBeenCalledTimes(2);
  });
});
