import { afterEach, expect, it, vi } from 'vitest';
import { mock } from 'vitest-mock-extended';
import { LoggerService } from '@/core/logger/logger.service';
import { GithubService } from './github.service';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});
it('reads and caches upstream release news on demand and keeps stale data on failure', async () => {
  vi.useFakeTimers();
  const release = { tag_name: 'v4.2.0', body: 'Changelog' };
  const requests = vi
    .fn()
    .mockResolvedValueOnce(Response.json(release))
    .mockResolvedValueOnce(Response.json([release, { ...release, prerelease: true }]))
    .mockRejectedValue(new Error('offline'));
  vi.stubGlobal('fetch', requests);
  const github = new GithubService(mock<LoggerService>());
  expect(github.getCachedReleaseNews('4.1.0').status).toBe('unavailable');
  expect(requests).not.toHaveBeenCalled();
  await Promise.all([github.refreshReleaseNews(), github.refreshReleaseNews()]);
  await github.refreshReleaseNews();
  expect(requests).toHaveBeenCalledTimes(2);
  expect(github.getCachedReleaseNews('4.1.0')).toMatchObject({ status: 'fresh', releases: [{ version: 'v4.2.0', body: 'Changelog' }] });
  vi.advanceTimersByTime(3600001);
  await github.refreshReleaseNews();
  expect(github.getCachedReleaseNews('4.1.0')).toMatchObject({ status: 'stale', latest: 'v4.2.0' });
});
