import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fromAny } from '@total-typescript/shoehorn';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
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
import { ClusterNotCarriedOutException, clusterRequest } from './cluster-transport';

vi.mock('./cluster-transport', async (original) => ({ ...(await original<typeof import('./cluster-transport')>()), clusterRequest: vi.fn() }));

type Body = Record<string, unknown>;
const secret = '1'.repeat(64);
const minute = 60_000;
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
  const shared = new ClusterSharedAppsService(state, apps, config, access, mock<SSEService>(), logger);
  const dependencies: unknown[] = Array.from({ length: 19 });
  dependencies[0] = state;
  dependencies[18] = shared;
  const service = new ClusterService(...(dependencies as ConstructorParameters<typeof ClusterService>));
  return { state, shared, service };
}
const sent = () => vi.mocked(clusterRequest).mock.calls.map(([, , body]) => body as Body);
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
  apps.getInstalledApps.mockResolvedValue([installed()]);
  access.status.mockResolvedValue(fromAny({ mode: 'lan', dashboardUrl: null }));
  peer = async (body, headers) => JSON.parse(JSON.stringify(await member.service.peer(headers, JSON.parse(JSON.stringify(body)))));
  vi.mocked(clusterRequest).mockImplementation((_origin, _endpoint, body, headers) => peer(body as Body, headers as Body) as Promise<never>);
});
afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(roots.map((root) => fs.rm(root, { recursive: true, force: true })));
});

it('lets a member open the apps of its admin server, and never tells a setting of an app', async () => {
  expect(await member.service.describe()).not.toHaveProperty('admin.apps');
  await expect(member.service.read(adminId, 'apps')).rejects.toThrow('Hades has not sent its apps yet');
  await admin.shared.share();
  expect(await member.service.describe()).toMatchObject({ admin: { id: adminId, apps: true } });
  const inventory = await member.service.read(adminId, 'apps');
  expect(inventory).toMatchObject({
    installed: [{ app: { status: 'running', domain: '' }, info: { urn: 'photos:store', name: 'photos', categories: ['utilities'] } }],
    addresses: { internalIp: '192.168.1.10', port: 80, localDomain: 'home.local', sslPort: 443 },
  });
  expect(inventory).not.toHaveProperty('actions');
  expect(inventory).not.toHaveProperty('offline');
  const file = await fs.readFile(path.join(roots[1] as string, 'state', 'cluster-shared-apps.json'), 'utf8');
  expect(JSON.stringify([sent(), inventory, file])).not.toContain('saved-private-value');
  await expect(member.service.read(adminId, 'telemetry')).rejects.toThrow('Only the cluster admin server');
});

it('sends the list again only when it changed, or to say that this server is still there', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  await admin.shared.share();
  await admin.shared.share();
  expect(sent()).toHaveLength(1);
  apps.getInstalledApps.mockResolvedValue([installed('photos', { status: 'stopped' })]);
  await admin.shared.share();
  expect(sent()).toHaveLength(2);
  expect(await member.service.read(adminId, 'apps')).toMatchObject({ installed: [{ app: { status: 'stopped' } }] });
  vi.setSystemTime(Date.now() + 6 * minute);
  await admin.shared.share();
  expect(sent()).toHaveLength(3);
});

it('leaves an older Orbis alone for a while, and tries a server that is away again soon', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  peer = async () => Promise.reject(new ClusterNotCarriedOutException('Refused', 'refused', 'Unsupported cluster request.'));
  await admin.shared.share();
  await admin.shared.share();
  expect(sent()).toHaveLength(1);
  vi.setSystemTime(Date.now() + 11 * minute);
  peer = async () => Promise.reject(away());
  await admin.shared.share();
  await admin.shared.share();
  expect(sent()).toHaveLength(3);
});

it('keeps the list after a restart, but not after the pairing has ended or was renewed', async () => {
  await admin.shared.share();
  member = server(roots[1] as string);
  expect(await member.service.read(adminId, 'apps')).toMatchObject({ installed: [{ info: { name: 'photos' } }] });
  await joinCluster(member.state, { id: adminId, name: 'Hades', secret: '2'.repeat(64) });
  await expect(member.service.read(adminId, 'apps')).rejects.toThrow('has not sent its apps yet');
  expect(await member.service.describe()).not.toHaveProperty('admin.apps');
  await member.state.leave();
  await expect(member.service.read(adminId, 'apps')).rejects.toThrow('Only the cluster admin server');
});

it('only accepts a list from its own admin server', async () => {
  await admin.shared.share();
  const [body] = sent();
  const headers = vi.mocked(clusterRequest).mock.calls[0]?.[3] as Body;
  await expect(member.service.peer(headers, body as Body)).rejects.toThrow('already been used');
  await expect(member.service.peer({ ...headers, 'x-orbis-signature': '0'.repeat(64) }, body as Body)).rejects.toThrow('Invalid cluster signature');
  await expect(admin.service.peer(headers, body as Body)).rejects.toThrow('Invalid cluster signature');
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
    entry({}, { urn: '../../etc:store' }),
    'x',
  ];
  await member.shared.receive(share({ installed: [...bad, entry({ config: { TOKEN: 'extra' } })] }), pairing);
  const { installed: kept } = await member.shared.read(adminId);
  expect(kept).toHaveLength(1);
  expect(JSON.stringify(kept)).not.toContain('extra');
  for (const wrong of [
    undefined,
    'x',
    { ...share({}), version: 2 },
    share({ addresses: { internalIp: 'evil.test' } }),
    share({ addresses: { localDomain: 'a/b' } }),
    share({ omitted: -1 }),
  ])
    await expect(member.shared.receive(wrong, pairing)).rejects.toThrow('Check the shared app list.');
});

it('leaves out what does not fit into one request, and says how much that is', async () => {
  apps.getInstalledApps.mockResolvedValue(Array.from({ length: 400 }, (_, index) => installed(`app-${index}`)));
  await admin.shared.share();
  expect(Buffer.byteLength(JSON.stringify(sent()[0]))).toBeLessThan(100_000);
  const { installed: kept, omitted } = await member.shared.read(adminId);
  expect(kept.length).toBeGreaterThan(100);
  expect(kept.length + (omitted ?? 0)).toBe(400);
});

it('says since when the other server is away, in both directions, without offering anything', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const now = Date.now();
  await admin.shared.share();
  expect(await admin.service.read(memberId, 'apps')).toMatchObject({ actions: expect.arrayContaining(['start']) });
  vi.setSystemTime(now + 12 * minute);
  expect(await member.service.read(adminId, 'apps')).toMatchObject({ installed: [{}], offline: { since: now } });
  peer = async () => Promise.reject(away());
  expect(await admin.service.read(memberId, 'apps')).toMatchObject({ installed: [{}], actions: [], offline: { since: now } });

  member = server(roots[1] as string);
  expect(await member.service.read(adminId, 'apps')).not.toHaveProperty('offline');
  vi.setSystemTime(now + 30 * minute);
  expect(await member.service.read(adminId, 'apps')).toMatchObject({ offline: {} });
  expect(await member.service.read(adminId, 'apps')).not.toHaveProperty('offline.since');
  const restarted = server(roots[0] as string);
  expect(await restarted.service.read(memberId, 'apps')).toEqual({ installed: [], addresses: {}, actions: [], offline: {} });
  peer = async () => Promise.reject(new ClusterNotCarriedOutException('Pair the servers again.', 'signature'));
  await expect(restarted.service.read(memberId, 'apps')).rejects.toThrow('Pair the servers again.');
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
  expect(await paired.paired(undefined)).toEqual({
    version: 1,
    servers: { [adminId]: { dashboardUrl: 'https://hades.fixture-tailnet.ts.net/', apps: { 'photos:store': photos } } },
  });
  access.status.mockResolvedValue(status('attic', 'other-tailnet'));
  expect(await paired.paired(undefined)).toEqual({ version: 1, servers: {} });
});
