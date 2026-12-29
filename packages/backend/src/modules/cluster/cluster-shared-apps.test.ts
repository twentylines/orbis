import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fromAny } from '@total-typescript/shoehorn';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { NEVER } from 'rxjs';
import { mock } from 'vitest-mock-extended';
import type { ConfigurationService } from '@/core/config/configuration.service';
import type { LoggerService } from '@/core/logger/logger.service';
import type { SSEService } from '@/core/sse/sse.service';
import { createMockApp, createMockAppInfo } from '@/tests/helpers/app-mocks';
import type { AppsService } from '../apps/apps.service';
import type { PlatformAccessService } from '../platform-access/platform-access.service';
import { pairingId } from './cluster-certificate';
import { ClusterPlatformAccessService } from './cluster-platform-access';
import { ClusterSharedAppsService } from './cluster-shared-apps.service';
import { ClusterStateService } from './cluster-state.service';
import { ClusterService } from './cluster.service';
import { joinCluster } from './cluster.fixture';
import { ClusterNotCarriedOutException, ClusterSuspendedException, clusterRequest } from './cluster-transport';

vi.mock('./cluster-transport', async (original) => ({ ...(await original<typeof import('./cluster-transport')>()), clusterRequest: vi.fn() }));

type Body = Record<string, unknown>;
const secret = '1'.repeat(64);
const minute = 60_000;
const boss = { operator: true };
const apps = mock<AppsService>();
const access = mock<PlatformAccessService>();
const logger = mock<LoggerService>();
const installed = (name = 'photos', app = {}) => ({
  app: createMockApp({ status: 'running', domain: '', config: { PASSWORD: 'saved-private-value' }, ...app }),
  info: createMockAppInfo({ urn: `${name}:store` as never, name, categories: ['utilities'] }),
  metadata: { latestVersion: 1, latestDockerVersion: '1', localSubdomain: name },
});

let roots: string[];
let admin: ReturnType<typeof server>;
let member: ReturnType<typeof server>;
let memberId: string;
let adminId: string;
let peer: (body: Body, headers: Body) => Promise<unknown>;

function server(dataDir: string) {
  const config = fromAny<ConfigurationService, unknown>({
    get: (key: string) =>
      key === 'directories' ? { dataDir } : { internalIp: '192.168.1.10', port: 80, localDomain: 'home.local', sslPort: 443, domain: 'example.com' },
  });
  const state = new ClusterStateService(config);
  const shared = new ClusterSharedAppsService(state, apps, config, access, fromAny<SSEService, unknown>({ getTopicObservable: () => NEVER }), logger);
  const dependencies: unknown[] = Array.from({ length: 19 });
  dependencies[0] = state;
  dependencies[18] = shared;
  const service = new ClusterService(...(dependencies as ConstructorParameters<typeof ClusterService>));
  return { state, shared, service };
}
const requests = (action: string) =>
  vi
    .mocked(clusterRequest)
    .mock.calls.flatMap(([, , body, headers]) => ((body as Body).action === action ? [{ body: body as Body, headers: headers as Body }] : []));
const sent = () => requests('share-apps').map(({ body }) => body);
const change = (url: string) =>
  admin.state.transaction((state) => {
    for (const entry of state.peers) {
      entry.url = url;
      entry.insecureLan = url.startsWith('http:');
    }
  });
const away = () => new ClusterNotCarriedOutException('Cannot reach the paired server.', 'unreachable');

beforeEach(async () => {
  vi.resetAllMocks();
  roots = await Promise.all(['admin', 'member'].map((name) => fs.mkdtemp(path.join(os.tmpdir(), `orbis-shared-${name}-`))));
  admin = server(roots[0] as string);
  member = server(roots[1] as string);
  memberId = (await member.state.read()).id;
  await admin.state.create('Home', 'Hades');
  await admin.state.transaction((state) => {
    state.peers.push({ id: memberId, name: 'Attic', secret, url: 'https://192.168.1.2', insecureLan: false });
  });
  adminId = (await admin.state.read()).id;
  await joinCluster(member.state, { id: adminId, name: 'Hades', secret });
  apps.getInstalledInventory.mockResolvedValue({ installed: [installed()], omitted: 0 });
  access.status.mockResolvedValue(fromAny({ mode: 'lan', dashboardUrl: null }));
  peer = async (_body, headers) => member.state.receive('/api/cluster/peer', headers.packet, (identity, body) => member.service.peer(identity, body));
  vi.mocked(clusterRequest).mockImplementation(async (_origin, _endpoint, body, headers) => {
    const result = headers.read(await peer(body as Body, headers));
    if (result.status !== 200) throw new Error('Invalid answer');
    return result.answer as never;
  });
});
afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(roots.map((root) => fs.rm(root, { recursive: true, force: true })));
});

it('lets a member open the apps of its admin server, and never tells a setting of an app', async () => {
  expect(await member.service.describe(boss)).not.toHaveProperty('admin.apps');
  await expect(member.service.read(adminId, 'apps', {}, boss)).rejects.toThrow('Hades has not sent its apps yet');
  await admin.shared.share();
  expect(await member.service.describe(boss)).toMatchObject({ admin: { id: adminId, apps: true } });
  const inventory = await member.service.read(adminId, 'apps', {}, boss);
  expect(inventory).toMatchObject({
    installed: [{ app: { status: 'running', domain: '' }, info: { urn: 'photos:store', name: 'photos', categories: ['utilities'] } }],
    addresses: { internalIp: '192.168.1.10', port: 80, localDomain: 'home.local', sslPort: 443 },
  });
  expect(inventory).not.toHaveProperty('actions');
  expect(inventory).not.toHaveProperty('offline');
  const file = await fs.readFile(path.join(roots[1] as string, 'state', 'cluster-shared-apps.json'), 'utf8');
  expect(JSON.stringify([sent(), inventory, file])).not.toContain('saved-private-value');
  await expect(member.service.read(adminId, 'telemetry', {}, boss)).rejects.toThrow('Only the cluster admin server');
});

it('shows the list to signed-in accounts without granting control and hides it from guests', async () => {
  await admin.shared.share();
  expect(await member.service.describe()).not.toHaveProperty('admin.apps');
  await expect(member.service.read(adminId, 'apps')).rejects.toThrow('Sign in');
  for (const viewer of [{}, { operator: false }, boss]) {
    expect(await member.service.describe(viewer)).toHaveProperty('admin.apps', true);
    const inventory = await member.service.read(adminId, 'apps', {}, viewer);
    expect(inventory).toMatchObject({ installed: [{ info: { name: 'photos' } }] });
    expect(inventory).not.toHaveProperty('actions');
  }
  await expect(member.service.command(adminId, 'update-apps')).rejects.toThrow('Use the admin server');
  access.status.mockResolvedValue(fromAny({ mode: 'tailscale', dashboardUrl: 'https://attic.fixture-tailnet.ts.net/' }));
  const paired = new ClusterPlatformAccessService(member.state, access, member.shared);
  const list = vi.spyOn(member.shared, 'privateAccess');
  expect(await paired.paired(undefined)).toEqual({ version: 1, servers: {} });
  expect(list).not.toHaveBeenCalled();
});

it('sends the list again only when it changed or was lost', async () => {
  await admin.shared.share();
  await admin.shared.share();
  expect(sent()).toHaveLength(1);
  expect(requests('offer-apps')).toHaveLength(2);
  apps.getInstalledInventory.mockResolvedValue({ installed: [installed('photos', { status: 'stopped' })], omitted: 0 });
  await admin.shared.share();
  expect(sent()).toHaveLength(2);
  expect(await member.service.read(adminId, 'apps', {}, boss)).toMatchObject({ installed: [{ app: { status: 'stopped' } }] });
  await fs.rm(path.join(roots[1] as string, 'state', 'cluster-shared-apps.json'));
  member = server(roots[1] as string);
  await admin.shared.share();
  expect(sent()).toHaveLength(3);
});

it.each(['http://192.168.1.2', 'http://100.101.102.103', 'https://192.168.1.2'])(
  'requires a fresh signed reply before sharing over %s',
  async (url) => {
    await change(url);
    await admin.shared.share();
    expect(sent()).toHaveLength(1);
    apps.getInstalledInventory.mockResolvedValue({ installed: [installed('books')], omitted: 0 });
    peer = async () => ({ wanted: true });
    await admin.shared.share();
    expect(sent()).toHaveLength(1);
  },
);

it('never sends the list to a server that does not prove its pairing', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const real = peer;
  const answers = [
    async () => Promise.reject(new ClusterNotCarriedOutException('Refused', 'refused', 'Unsupported cluster request.')),
    async () => ({ wanted: true }),
    async (body: Body, headers: Body) => ({ ...((await real(body, headers)) as Body), payload: '{"wanted":true}', signature: '0'.repeat(64) }),
  ];
  for (const answer of answers) {
    vi.setSystemTime(Date.now() + 11 * minute);
    peer = answer;
    await admin.shared.share();
  }
  await member.state.leave();
  peer = real;
  vi.setSystemTime(Date.now() + 11 * minute);
  await admin.shared.share();
  expect(requests('offer-apps')).toHaveLength(4);

  expect(sent()).toHaveLength(0);
});

it('leaves an older Orbis alone for a while, and tries a server that is away again soon', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  peer = async () => Promise.reject(new ClusterNotCarriedOutException('Refused', 'refused', 'Unsupported cluster request.'));
  await admin.shared.share();
  await admin.shared.share();
  expect(requests('offer-apps')).toHaveLength(1);
  vi.setSystemTime(Date.now() + 11 * minute);
  peer = async () => Promise.reject(away());
  await admin.shared.share();
  await admin.shared.share();
  expect(requests('offer-apps')).toHaveLength(3);
});

it('forgets the list of an admin server once the pairing has ended', async () => {
  const file = path.join(roots[1] as string, 'state', 'cluster-shared-apps.json');
  await admin.shared.share();
  await member.shared.share();
  await expect(fs.access(file)).resolves.toBeUndefined();
  await member.state.leave();
  await member.shared.share();
  await expect(fs.access(file)).rejects.toThrow('ENOENT');
});

it('keeps the list after a restart, but not after the pairing has ended or was renewed', async () => {
  await admin.shared.share();
  member = server(roots[1] as string);
  expect(await member.service.read(adminId, 'apps', {}, boss)).toMatchObject({ installed: [{ info: { name: 'photos' } }] });
  await joinCluster(member.state, { id: adminId, name: 'Hades', secret: '2'.repeat(64) });
  await expect(member.service.read(adminId, 'apps', {}, boss)).rejects.toThrow('has not sent its apps yet');
  expect(await member.service.describe(boss)).not.toHaveProperty('admin.apps');
  await member.state.leave();
  await expect(member.service.read(adminId, 'apps', {}, boss)).rejects.toThrow('Only the cluster admin server');
});

it('only accepts a list from its own admin server', async () => {
  await admin.shared.share();
  const { body, headers } = requests('share-apps')[0] as { body: Body; headers: Body };
  await expect(peer(body, headers)).rejects.toThrow('already been used');
  await expect(peer(body, { ...headers, packet: { ...(headers.packet as Body), data: 'wrong' } })).rejects.toThrow('Invalid encrypted');
  await expect(admin.service.peer(headers, body)).rejects.toThrow('Invalid cluster signature');
});

it('drops what could lead a browser somewhere else, and refuses a list that is not one', async () => {
  const pairing = pairingId(adminId, memberId, secret);
  const { addresses, installed: entries } = JSON.parse(JSON.stringify(await admin.shared.inventory()));
  const share = (change: object) => ({ version: 1, installed: entries, omitted: 0, addresses, ...change });
  const entry = (app: object, info = {}) => ({ ...entries[0], app: { ...entries[0].app, ...app }, info: { ...entries[0].info, ...info } });
  const bad = [
    entry({ domain: 'evil.test/@x' }),
    entry({ port: 70_000 }),
    entry({}, { url_suffix: '@evil.test' }),
    entry({}, { url_suffix: '//evil.test/x' }),
    entry({}, { urn: '../../etc:store' }),
    'x',
  ];
  await member.shared.receive(share({ installed: [...bad, entry({ config: { TOKEN: 'extra' } })] }), pairing);
  const { installed: kept, omitted } = await member.shared.read(adminId, boss);
  expect(kept).toHaveLength(1);
  expect(omitted).toBe(bad.length);
  expect(JSON.stringify(kept)).not.toContain('extra');
  const elsewhere = { internalIp: '203.0.113.7', port: 0, localDomain: 'a/b', domain: 'x@evil.test', sslPort: 443 };
  for (const internalIp of ['203.0.113.7', '127.0.0.1', 'evil.test']) {
    await member.shared.receive(share({ addresses: { ...elsewhere, internalIp } }), pairing);
    expect((await member.shared.read(adminId, boss)).addresses).toEqual({ sslPort: 443 });
  }
  await member.shared.receive(share({ installed: [{ ...entries[0], metadata: { latestVersion: 1, localSubdomain: 'evil.test/x' } }] }), pairing);
  expect(await member.shared.read(adminId, boss)).toMatchObject({ installed: [], omitted: 1 });
  for (const wrong of [undefined, 'x', { ...share({}), version: 2 }, share({ addresses: null }), share({ omitted: -1 })])
    await expect(member.shared.receive(wrong, pairing)).rejects.toThrow('Check the shared app list.');
});

it('leaves out what does not fit into one request, and says how much that is', async () => {
  apps.getInstalledInventory.mockResolvedValue({ installed: Array.from({ length: 400 }, (_, index) => installed(`app-${index}`)), omitted: 2 });
  await admin.shared.share();
  expect(Buffer.byteLength(JSON.stringify(sent()[0]))).toBeLessThan(100_000);
  const { installed: kept, omitted } = await member.shared.read(adminId, boss);
  expect(kept.length).toBeGreaterThan(100);
  expect(kept.length + (omitted ?? 0)).toBe(402);
});

it('says since when the other server is away, in both directions and after a restart, without offering anything', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const now = Date.now();
  await admin.shared.share();
  expect(await admin.service.read(memberId, 'apps')).toMatchObject({ actions: expect.arrayContaining(['start']) });
  member = server(roots[1] as string);
  expect(await member.service.read(adminId, 'apps', {}, boss)).not.toHaveProperty('offline');
  vi.setSystemTime(now + 3 * minute);
  await admin.shared.share();
  vi.setSystemTime(now + 5 * minute);
  member = server(roots[1] as string);
  expect(await member.service.read(adminId, 'apps', {}, boss)).not.toHaveProperty('offline');
  vi.setSystemTime(now + 7 * 24 * 60 * minute);
  member = server(roots[1] as string);
  expect(await member.service.read(adminId, 'apps', {}, boss)).toMatchObject({ installed: [{}], offline: { since: now + 3 * minute } });

  peer = async () => Promise.reject(away());
  expect(await admin.service.read(memberId, 'apps')).toMatchObject({ installed: [{}], actions: [], offline: { since: now, quietFor: 0 } });
  vi.setSystemTime(Date.now() + 3 * minute);
  expect(await admin.service.read(memberId, 'apps')).toMatchObject({ offline: { since: now, quietFor: 3 * minute } });
  peer = async () => Promise.reject(new ClusterSuspendedException());
  expect(await admin.service.read(memberId, 'apps')).toMatchObject({ installed: [{}], actions: [], offline: { since: now, suspended: true } });
  peer = async () => Promise.reject(away());
  expect(await admin.service.read(memberId, 'apps')).not.toHaveProperty('offline.suspended');
  const restarted = server(roots[0] as string);
  expect(await restarted.service.read(memberId, 'apps')).toEqual({ installed: [], addresses: {}, actions: [], offline: { quietFor: 0 } });
  peer = async () => Promise.reject(new ClusterNotCarriedOutException('Pair the servers again.', 'signature'));
  await expect(restarted.service.read(memberId, 'apps')).rejects.toThrow('Pair the servers again.');
});

it('keeps nothing of an ended pairing, not even from an answer that comes late', async () => {
  await admin.service.read(memberId, 'apps');
  const before = await admin.service.describe(boss);
  const again = '2'.repeat(64);
  const renew = () =>
    admin.state.transaction((state) => {
      for (const entry of state.peers) entry.secret = again;
    });
  const real = peer;
  peer = async (body, headers) => {
    const answer = await real(body, headers);
    await renew();
    return answer;
  };
  await expect(admin.service.read(memberId, 'apps')).rejects.toThrow('changed');
  expect((await admin.service.describe(boss)).servers[1]).not.toEqual(before.servers[1]);
  peer = async () => Promise.reject(away());
  expect(await admin.service.read(memberId, 'apps')).toMatchObject({ installed: [], offline: {} });
});

it('checks what a member answers before anybody sees it', async () => {
  const answer = (value: unknown) => {
    peer = async (_body, headers) => member.state.receive('/api/cluster/peer', headers.packet, async () => value);
    return admin.service.read(memberId, 'apps');
  };
  const good = JSON.parse(JSON.stringify(await member.shared.inventory()));
  for (const wrong of [null, [], {}, { installed: {} }, { installed: [] }, { ...good, omitted: -1 }])
    await expect(answer(wrong)).rejects.toThrow('cannot be read');
  expect(await answer({ ...good, installed: [...good.installed, { app: {} }], actions: ['start', 7, 'unknown'], offline: { since: 1 } })).toEqual({
    ...good,
    actions: ['start'],
    omitted: 1,
  });
});

it('accepts no changed answer, and no unsigned one over plain HTTP even on the first read', async () => {
  const real = peer;
  peer = async (body, headers) => ({ ...((await real(body, headers)) as Body), payload: '{"installed":[],"addresses":{}}' });
  await expect(admin.service.read(memberId, 'apps')).rejects.toThrow('could not be verified');
  await change('http://192.168.1.2');
  const unsigned = async () => ({ installed: [], addresses: {} });
  peer = unsigned;
  await expect(admin.service.read(memberId, 'apps')).rejects.toThrow('could not be verified');
  peer = real;
  await admin.service.read(memberId, 'apps');
  peer = unsigned;
  await expect(admin.service.read(memberId, 'apps')).rejects.toThrow('could not be verified');
  await change('https://192.168.1.2');
  await expect(admin.service.read(memberId, 'apps')).rejects.toThrow('could not be verified');
});

it('asks a member once for a reading that several browsers want at the same moment', async () => {
  peer = async (_body, headers) => member.state.receive('/api/cluster/peer', headers.packet, async () => ({ sampledAt: 'now' }));
  await Promise.all([admin.service.read(memberId, 'telemetry'), admin.service.read(memberId, 'telemetry')]);
  await admin.service.read(memberId, 'telemetry');
  expect(requests('read')).toHaveLength(1);
  await admin.service.read(memberId, 'containers');
  await Promise.all([admin.service.read(memberId, 'install-port'), admin.service.read(memberId, 'install-port')]);
  expect(requests('read')).toHaveLength(4);
  peer = async () => Promise.reject(away());
  await expect(admin.service.read(memberId, 'host-sensors')).rejects.toThrow();
  peer = async (_body, headers) => member.state.receive('/api/cluster/peer', headers.packet, async () => ({ available: true }));
  expect(await admin.service.read(memberId, 'host-sensors')).toEqual({ available: true });
});

it('gives a member the private addresses of the admin server on the same tailnet only', async () => {
  const status = (name: string, net = 'fixture-tailnet') =>
    fromAny<never, unknown>({ mode: 'tailscale', dashboardUrl: `https://${name}.${net}.ts.net/` });
  const photos = { state: 'ready' as const, url: 'https://photos.hades.fixture-tailnet.ts.net/', reason: null };
  access.status.mockResolvedValue(status('hades'));
  access.launches.mockResolvedValue({ version: 1, apps: { 'photos:store': photos } });
  await admin.shared.share();
  const paired = new ClusterPlatformAccessService(member.state, access, member.shared);
  access.status.mockResolvedValue(status('attic'));
  expect(await paired.paired(undefined, { operator: false })).toEqual({
    version: 1,
    servers: { [adminId]: { dashboardUrl: 'https://hades.fixture-tailnet.ts.net/', apps: { 'photos:store': photos } } },
  });
  access.status.mockResolvedValue(status('attic', 'other-tailnet'));
  expect(await paired.paired(undefined, boss)).toEqual({ version: 1, servers: {} });
});

it('sends its apps as soon as somebody was paired, not a minute later', async () => {
  const { peers } = await admin.state.read();
  await admin.state.transaction((state) => {
    state.peers = [];
  });
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
  try {
    admin.shared.onModuleInit();
    await admin.state.transaction((state) => {
      state.peers = peers;
    });
    expect(sent()).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(2000);
  } finally {
    vi.useRealTimers();
    admin.shared.onModuleDestroy();
  }
  await vi.waitFor(() => expect(sent()).toHaveLength(1));
});
