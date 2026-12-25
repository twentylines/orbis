import { afterEach, expect, it, vi } from 'vitest';
import { clusterRequest } from './cluster';
import { updateAppsOn, type Outcome } from './cluster-app-updates';

vi.mock('./cluster', () => ({ clusterRequest: vi.fn() }));
afterEach(() => void vi.mocked(clusterRequest).mockReset());

it('does not let a silent server hold up the others, and keeps the results in their order', async () => {
  const silent = Promise.withResolvers<unknown>();
  vi.mocked(clusterRequest).mockImplementation((path: string) => {
    if (path.includes('attic')) return silent.promise as never;
    if (path.includes('cellar')) return Promise.reject(new Error('Cellar cannot be reached.'));
    return Promise.resolve({ queued: 2, failed: 0, followed: true }) as never;
  });
  let shown: Outcome[] = [];
  const done = updateAppsOn(
    ['attic', 'cellar', 'home'].map((id) => ({ id, name: id })),
    (outcomes) => {
      shown = outcomes;
    },
  );
  await vi.waitFor(() =>
    expect(shown).toEqual([
      { server: 'cellar', message: 'Cellar cannot be reached.', failed: true },
      { server: 'home', message: '2 app updates queued. The Task centre shows how each one ends.', failed: false },
    ]),
  );
  silent.resolve({ queued: 1, failed: 1 });
  await done;
  expect(shown.map(({ server }) => server)).toEqual(['attic', 'cellar', 'home']);
  expect(shown[0]).toMatchObject({ message: '1 app update queued. 1 could not be queued. Track completion on this server.', failed: true });
});
