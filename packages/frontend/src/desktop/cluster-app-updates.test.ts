import { afterEach, expect, it, vi } from 'vitest';
import { clusterRequest } from './cluster';
import { updateAppsOn } from './cluster-app-updates';

vi.mock('./cluster', () => ({ clusterRequest: vi.fn() }));
afterEach(() => void vi.mocked(clusterRequest).mockReset());

it('asks every server at once and keeps the results in their order', async () => {
  const slow = Promise.withResolvers<unknown>();
  vi.mocked(clusterRequest).mockImplementation((path: string) => {
    if (path.includes('attic')) return slow.promise as never;
    if (path.includes('cellar')) return Promise.reject(new Error('Cellar cannot be reached.'));
    return Promise.resolve({ queued: 2, failed: 0, followed: true }) as never;
  });
  const done = updateAppsOn(['attic', 'cellar', 'home'].map((id) => ({ id, name: id })));
  expect(clusterRequest).toHaveBeenCalledTimes(3);
  slow.resolve({ queued: 1, failed: 1 });
  expect(await done).toEqual([
    { server: 'attic', message: '1 app update queued. 1 could not be queued. Track completion on this server.', failed: true },
    { server: 'cellar', message: 'Cellar cannot be reached.', failed: true },
    { server: 'home', message: '2 app updates queued. The Task centre shows how each one ends.', failed: false },
  ]);
});
