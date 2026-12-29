import { QueryClient } from '@tanstack/react-query';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { clusterQueryKey } from '@/desktop/cluster';
import { checkPairedServers } from './check-servers';

const request = vi.hoisted(() => vi.fn());
vi.mock('@/lib/dashboard-session-transport', () => ({ dashboardFetch: (url: string, init?: RequestInit) => request(url, init) }));

const server = (id: string, local = false) => ({ id, name: id, url: local ? '' : `https://${id}.lan`, role: 'member', local, pairing: 'one' });
const pair = (...ids: string[]) => ({
  id: 'pair',
  name: 'Pair',
  role: 'admin',
  localId: 'home',
  servers: [server('home', true), ...ids.map((id) => server(id))],
});

let client: QueryClient;
let asked: string[];
let polls = 0;
beforeEach(() => {
  client = new QueryClient();
  asked = [];
  polls = 0;
  request.mockImplementation(async (url: string, init?: RequestInit) => {
    const [, id = '', , resource = ''] = url.replace('/api/cluster', '').split('/').slice(1);
    const what = init?.body ? JSON.parse(String(init.body)).action : resource;
    asked.push(`${id} ${what}`);
    if (what === 'apps') return Response.json({ installed: [], addresses: {}, ...(id === 'away' ? { offline: {} } : {}) });
    if (what === 'refresh-apps' && id === 'old') return Response.json({ message: 'Unsupported cluster command.' }, { status: 400 });
    if (what === 'packages-job') {
      polls += 1;
      return Response.json({
        available: true,
        job:
          polls < 3
            ? { id: 'job', state: polls === 1 ? 'complete' : 'running', kind: 'refresh' }
            : { id: 'next', state: 'complete', kind: 'refresh' },
      });
    }
    return Response.json({});
  });
});
afterEach(() => {
  client.clear();
  request.mockReset();
});

it('reads the list of servers first and lets every new one look for updates', async () => {
  client.setQueryData(clusterQueryKey, pair());
  await checkPairedServers(client, async () => client.setQueryData(clusterQueryKey, pair('attic')), true);
  expect(asked.filter((entry) => entry === 'attic apps')).toHaveLength(2);
  for (const what of ['refresh-apps', 'update-status', 'build', 'release', 'packages-refresh', 'packages']) expect(asked).toContain(`attic ${what}`);
  // The packages are read once the server has finished its own check.
  expect(asked.lastIndexOf('attic packages')).toBeGreaterThan(asked.lastIndexOf('attic packages-job'));
});

it('asks a server that is away nothing more, and an account without rights starts nothing', async () => {
  client.setQueryData(clusterQueryKey, pair('away', 'attic'));
  await checkPairedServers(client, async () => undefined, false);
  expect(asked.filter((entry) => entry.startsWith('away'))).toEqual(['away apps']);
  expect(asked.sort()).toEqual(['attic apps', 'attic build', 'attic release', 'attic update-status', 'away apps']);
});

it('leaves the servers of others alone when this one may not manage them', async () => {
  client.setQueryData(clusterQueryKey, { ...pair('attic'), role: 'member' });
  await checkPairedServers(client, async () => undefined, true);
  expect(asked).toEqual([]);
});
