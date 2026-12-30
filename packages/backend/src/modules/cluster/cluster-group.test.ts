import { UpdateBackupFailed } from '../host-updates/host-updates.service';
import { CommandDecisions, decisionDigest } from '../assistant/assistant-peer-command';
import { pairingId } from './cluster-certificate';
import { agentTools } from '../agent-access/agent-tools';
import { type AppTools, appTools, isRead } from '../assistant/assistant-apps';
import { AutomaticUpdatesService } from '../host-updates/automatic-updates.service';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { fromAny } from '@total-typescript/shoehorn';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mock } from 'vitest-mock-extended';
import type { ConfigurationService } from '@/core/config/configuration.service';
import type { LoggerService } from '@/core/logger/logger.service';
import { AgentApi } from '../agent-access/agent-api';
import { McpService } from '../agent-access/mcp.service';
import { AssistantPeer, pairedTool, type PeerPlan, type PeerResult, servers } from '../assistant/assistant-peer';
import { AssistantRunner } from '../assistant/assistant-runner';
import { automatic } from '../assistant/assistant-policy';
import { Secrets } from '../assistant/assistant-secrets';
import { DesktopPreferencesService, DEFAULT_DESKTOP_PREFERENCES } from '../desktop-preferences/desktop-preferences.service';
import type { UserRepository } from '../user/user.repository';
import { joinCluster, deliverPacket } from './cluster.fixture';
import { ClusterStateService } from './cluster-state.service';
import { ClusterGroupService } from './cluster-group.service';
import { ClusterSyncService } from './cluster-sync.service';
import { ClusterService } from './cluster.service';
import { clusterRequest, post, ClusterNotCarriedOutException } from './cluster-transport';

vi.unmock('node:fs');
vi.mock('./cluster-transport', async (original) => ({
  ...(await original<typeof import('./cluster-transport')>()),
  clusterRequest: vi.fn(),
  post: vi.fn(),
}));
let root: string;
const log = vi.fn();
const logger = fromAny<LoggerService, unknown>({ info: log, warn: log });
const users = fromAny<UserRepository, unknown>({ getFirstOperator: async () => ({ id: 1 }), getUserDtoById: async () => ({ operator: true }) });
const run = vi.fn();
const conversation = randomUUID();
let cut: 'before' | 'after' | undefined;
let old: string | undefined;
const away = new Set<string>();

async function server(name: string) {
  const internalIp = name === 'amber' ? '192.168.1.30' : name === 'blue' ? '192.168.1.31' : '192.168.1.32';
  const url = `http://${internalIp}:8080`;
  const config = fromAny<ConfigurationService, unknown>({
    get: (key: string) =>
      key === 'directories'
        ? { dataDir: path.join(root, name) }
        : key === 'userSettings'
          ? { internalIp, port: 8080, localDomain: 'orbis.lan' }
          : false,
  });
  const state = new ClusterStateService(config);
  const { id } = await state.read();
  await state.transaction((s) => {
    s.serverName = name;
  });
  const prefs = new DesktopPreferencesService(config);
  const apps = fromAny<ConstructorParameters<typeof AutomaticUpdatesService>[4], unknown>({
    getApps: async () => [{ appName: 'private-inventory', appStoreSlug: 'store' }],
  });
  const updates = new AutomaticUpdatesService(config, mock(), mock(), mock(), apps, mock(), mock(), logger, mock());
  const themes = { choice: async () => ({ theme: null, scheme: null, mode: null }) };
  const sync = new ClusterSyncService(state, mock(), prefs, updates, users, config, logger, fromAny(themes));
  const group = new ClusterGroupService(state, users, sync, config, logger);
  const deps: unknown[] = Array.from({ length: 21 });
  deps[0] = state;
  const apply = vi.fn(async (planId: string) => ({ jobId: planId, name }));
  const cancel = vi.fn(async (jobId: string) => ({ jobId, name }));
  deps[10] = { plan: async () => ({ name }), apply, cancel };
  deps[20] = group;
  const api = new ClusterService(...(deps as ConstructorParameters<typeof ClusterService>));
  const mcp = new McpService(mock(), fromAny({ getTranslation: async () => ({}) }), logger);
  const operations = mock<AppTools>();
  const runner = new AssistantRunner(mcp, logger, mock(), () => operations);
  const assistant = new AssistantPeer(state, users, mock(), mock(), mcp, () => operations, runner, logger, 3000);
  state.assistant = (from, pairing, body) => assistant.receive(from, pairing, body);
  return { id, name, url, state, api, prefs, group, updates, operations, apply, cancel };
}
let a: Awaited<ReturnType<typeof server>>;
let b: typeof a;
let c: typeof a;
beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'paired-group-'));
  [a, b, c] = await Promise.all([server('amber'), server('blue'), server('cyan')]);
  await a.state.create('Home', a.name);
  for (const peer of [b, c]) {
    const secret = randomUUID().replaceAll('-', '').repeat(2);
    await joinCluster(peer.state, { id: a.id, name: a.name, secret });
    await a.state.transaction((s) => {
      s.peers.push({ id: peer.id, name: peer.name, secret, url: peer.url, insecureLan: false });
    });
  }
  vi.mocked(clusterRequest).mockImplementation(async (url, _path, raw, headers) => {
    const target = [a, b, c].find((s) => s.url === url);
    const body = JSON.parse(JSON.stringify(raw));
    if (!target || away.has(target.id)) throw new ClusterNotCarriedOutException('offline', 'unreachable');
    if (target.id === old && body.action === 'group') throw new ClusterNotCarriedOutException('Unsupported cluster request.', 'refused');
    if (body.op === 'execute' && cut === 'before') throw new Error('connection lost');
    const answer = await deliverPacket(target.state, headers, (identity, body) => target.api.peer(identity, body));
    if (body.op === 'execute' && cut === 'after') throw new Error('connection lost');
    return answer;
  });
  await a.group.tick();
});
afterEach(async () => {
  for (const node of [a, b, c]) node.updates.onModuleDestroy();
  vi.restoreAllMocks();
  vi.clearAllMocks();
  away.clear();
  cut = old = undefined;
  await fs.rm(root, { recursive: true, force: true });
});
const equal = () => a.group.change(1, { arrangement: 'equal', mainId: a.id });
const command = (from: typeof a, to: typeof a) => from.api.command(to.id, 'plan-orbis');

it('lets the paired server apply its own backup policy and only forwards an explicit override', async () => {
  const planId = randomUUID();
  b.apply.mockRejectedValueOnce(new UpdateBackupFailed('Connect the backup disk.'));
  await expect(a.api.command(b.id, 'apply-orbis', { planId })).rejects.toMatchObject({ status: 422, message: 'Connect the backup disk.' });
  await a.api.command(b.id, 'apply-orbis', { planId, withoutBackup: true });
  await a.api.command(b.id, 'cancel-orbis', { jobId: planId });
  expect(b.apply.mock.calls).toEqual([
    [planId, false, false, false],
    [planId, false, false, true],
  ]);
  expect(b.cancel).toHaveBeenCalledExactlyOnceWith(planId);
  expect(a.apply).not.toHaveBeenCalled();
});

it('uses direct links, settles concurrent changes, catches up, switches main and recovers from loss', async () => {
  await expect(command(b, c)).rejects.toThrow();
  await expect(command(a, c)).resolves.toEqual({ name: c.name });
  expect((await b.state.read()).peers).toHaveLength(2);
  await equal();
  await Promise.all([b.group.tick(), c.group.tick(), a.group.tick()]);
  await expect(command(b, c)).resolves.toEqual({ name: c.name });
  await expect(command(c, a)).resolves.toEqual({ name: a.name });
  away.add(c.id);
  const preset = a.id > b.id ? 'forest' : 'blush';
  await Promise.all([
    a.prefs.write(1, { ...DEFAULT_DESKTOP_PREFERENCES, preset: 'forest', serverName: 'private' }),
    b.prefs.write(1, { ...DEFAULT_DESKTOP_PREFERENCES, preset: 'blush' }),
  ]);
  await Promise.all([a.group.tick(), b.group.tick()]);
  for (const peer of [a, b]) expect((await peer.prefs.readSelected(1)).preset).toBe(preset);
  expect((await c.prefs.readSelected(1)).preset).not.toBe(preset);
  away.clear();
  await c.group.tick();
  expect((await c.prefs.readSelected(1)).preset).toBe(preset);
  expect(JSON.stringify((await c.state.read()).replica)).not.toContain('private');
  const replica = (await c.state.read()).replica;
  await c.group.tick();
  expect((await c.state.read()).replica).toEqual(replica);
  await b.group.change(1, { arrangement: 'main', mainId: c.id });
  await c.group.tick();
  await expect(command(a, b)).rejects.toThrow();
  await expect(command(c, a)).resolves.toEqual({ name: a.name });
  await expect(b.group.change(1, { arrangement: 'main', mainId: b.id })).rejects.toThrow('Change this on cyan');
  await c.group.change(1, { arrangement: 'equal' });
  away.add(c.id);
  await expect(b.group.change(1, { arrangement: 'main', mainId: b.id })).rejects.toThrow('two main servers');
  await expect(b.group.change(2, { arrangement: 'main', mainId: b.id, replaceLostMain: c.id })).rejects.toThrow('owner');
  await b.group.change(1, { arrangement: 'main', mainId: b.id, replaceLostMain: c.id });
  await expect(command(b, a)).resolves.toEqual({ name: a.name });
  away.clear();
  await c.group.tick();
  expect((await c.state.describe()).mainId).toBe(b.id);
  await c.state.leave();
  expect((await c.prefs.readSelected(1)).preset).toBe(preset);
  expect((await c.state.read()).peers).toEqual([]);
});

it('tells every server it can reach when it unpairs, and never waits for the others', async () => {
  const others = async (node: typeof a) => (await node.state.read()).peers.map(({ id }) => id);
  await expect(a.state.nameServer('Atlas')).rejects.toThrow('paired already');
  await c.state.unpair();
  for (const node of [a, b]) expect(await others(node)).not.toContain(c.id);
  expect(await c.state.describe()).toMatchObject({ role: 'standalone', servers: [{ local: true }] });
  await expect(c.state.nameServer('Atlas')).resolves.toEqual({ name: 'Atlas' });
  await a.group.tick();
  expect(await others(b)).toEqual([a.id]);
  away.add(b.id);
  await a.state.unpair();
  expect((await a.state.describe()).role).toBe('standalone');
  away.clear();
  await b.state.unpair();
  expect((await b.state.describe()).role).toBe('standalone');
});

it('sends its members away when the main server unpairs', async () => {
  await a.state.unpair();
  for (const node of [a, b, c]) expect((await node.state.describe()).servers).toHaveLength(1);
});

it('unpairs while it stops for a reset or an uninstall from outside, and for nothing else', async () => {
  const stop = async (action: string) => {
    await fs.writeFile(path.join(root, 'cyan', 'state', 'power.json'), JSON.stringify({ action, at: Date.now() / 1000 }));
    await c.state.onModuleDestroy();
  };
  const others = async () => (await a.state.read()).peers.map(({ id }) => id);
  await stop('unpair');
  expect(await others()).toEqual([b.id]);
  expect((await c.state.read()).role).toBe('standalone');
  await fs.writeFile(path.join(root, 'blue', 'state', 'power.json'), JSON.stringify({ action: 'stop-orbis', at: Date.now() / 1000 }));
  await b.state.onModuleDestroy();
  expect(await others()).toEqual([b.id]);
});

it('wakes a suspended server through its Sentinel, and only for who is in charge', async () => {
  vi.mocked(post).mockResolvedValue({ state: 'waking' });
  await a.state.wake(b.id);
  expect(vi.mocked(post).mock.calls.map(([origin, endpoint, body]) => [origin, endpoint, body])).toEqual([[b.url, '/recovery/api/wake', {}]]);
  await expect(b.state.wake(a.id)).rejects.toThrow('admin server');
  await expect(a.state.wake(randomUUID())).rejects.toThrow('not found');
  expect(post).toHaveBeenCalledOnce();
});

it('refuses older Orbis and offline transfers before a change, and teaches an offline member the arrangement', async () => {
  old = c.id;
  await expect(equal()).rejects.toThrow('cyan');
  for (const node of [a, b, c]) expect((await node.state.describe()).arrangement).toBe('main');
  old = undefined;
  away.add(c.id);
  await expect(a.group.change(1, { mainId: c.id, arrangement: 'main' })).rejects.toThrow('online');
  await equal();
  expect((await c.state.describe()).arrangement).toBe('main');
  away.clear();
  await c.group.tick();
  expect((await c.state.describe()).arrangement).toBe('equal');
});

async function send<T>(body: Record<string, unknown>) {
  const peer = (await a.state.read()).peers[0];
  if (!peer) throw new Error();
  return a.state.exchange<T>(peer, { action: 'assistant', ...body });
}
const plan = (input: object = { maxBackups: 5 }) =>
  send<PeerPlan>({ op: 'plan', id: randomUUID(), conversation, actor: 7, tool: 'change_settings', input });
const review = async () => {
  const result = await plan();
  if (!('card' in result)) throw new Error(JSON.stringify(result));
  return { op: 'execute', confirmed: true, id: result.card.id, revision: result.card.approval?.revision };
};
function settings() {
  let count = 1;
  vi.spyOn(AgentApi.prototype, 'call').mockImplementation(async (method, path, body) => {
    if (path === '/api/app-context') return { userSettings: { maxBackups: count } };
    if (method === 'PATCH' && path === '/api/user-settings') {
      run(body);
      count = (body as { maxBackups: number }).maxBackups;
      return {};
    }
    throw new Error('unexpected request');
  });
  return () => count++;
}
async function status(id: string, state: string) {
  await vi.waitFor(async () => expect(await send<PeerResult>({ op: 'status', id })).toMatchObject({ state }));
}

it('requires the receiving owner, enforces all four modes, rejects forwarding and rechecks the destination plan', async () => {
  const change = settings();
  expect(await servers(a.state)).toMatchObject([{ assistantFrom: 'ask', online: true }, { assistantFrom: 'ask' }]);
  expect((await servers(b.state))[0]?.assistantFrom).toBe('nobody');
  await expect(b.group.access(2, a.id, 'all')).rejects.toThrow('owner');
  for (const access of ['nobody', 'ask', 'all'] as const) {
    await b.group.access(1, a.id, access);
    for (const mode of ['ask', 'auto', 'full', 'unattended'] as const) {
      const result = await plan();
      if (access === 'nobody') {
        expect(result).toHaveProperty('error');
        continue;
      }
      if (!('card' in result)) throw new Error('Missing plan');
      expect(
        automatic(
          mode,
          result.card,
          {
            tool: 'change_settings',
            input: {},
            era: '',
            plan: { targets: [], effects: [] },
            remote: { id: b.id, access: result.access, pairing: '', requiresConfirmation: result.requiresConfirmation },
          },
          [],
        ),
      ).toBe(mode === 'unattended' && access === 'all');
    }
  }
  expect(await plan({ server: c.id })).toHaveProperty('error');
  const pending = await review();
  await b.group.access(1, a.id, 'ask');
  expect(await send({ ...pending, confirmed: false })).toHaveProperty('error');
  change();
  await send(pending);
  await status(pending.id, 'failed');
  expect(run).not.toHaveBeenCalled();
});

it.each(['before', 'after'] as const)('reconciles by id after the wire breaks %s execution without repeating it', async (when) => {
  settings();
  const request = await review();
  cut = when;
  await expect(send(request)).rejects.toThrow('connection lost');
  await status(request.id, when === 'before' ? 'failed' : 'done');
  cut = undefined;
  await send(request);
  expect(run).toHaveBeenCalledTimes(when === 'before' ? 0 : 1);
  expect(await send({ op: 'status', id: randomUUID() })).toMatchObject({ state: 'unsure' });
});

it('sends only referenced secrets and masks them on the receiving server', () => {
  const secrets = new Secrets();
  const token = secrets.put('login', 'test-private-value');
  secrets.put('other', 'never-forward');
  const body = secrets.forPeer('write_app_file', { text: token });
  expect(body).toEqual([{ name: 'login', value: 'test-private-value' }]);
  const remote = new Secrets();
  remote.importValues(body);
  expect(remote.mask('test-private-value', true)).toBe('[hidden]');
});

it('shares update defaults and schedules without sending the installed inventory', async () => {
  await equal();
  await a.group.tick();
  await b.updates.update({
    orbis: { enabled: true, mode: 'scheduled' },
    apps: { enabled: true },
    schedule: { time: '04:21' },
    orbisSchedule: { time: '05:33' },
  });
  await b.group.tick();
  const next = await c.updates.equalSnapshot();
  expect(next).toMatchObject({ 'app-updates': { enabled: true }, 'orbis-updates': { enabled: true }, schedules: { time: '04:21', orbis: '05:33' } });
  expect(JSON.stringify(vi.mocked(clusterRequest).mock.calls)).not.toContain('private-inventory');
});

it('lets one equal server keep its own look, and gives it that of the others once it shares again', async () => {
  await equal();
  await Promise.all([a.group.tick(), b.group.tick(), c.group.tick()]);
  await expect(b.group.separate(2, ['customisation'])).rejects.toThrow('owner');
  await expect(b.group.separate(1, ['passwords'])).rejects.toThrow();
  await b.group.separate(1, ['customisation']);
  expect((await b.state.describe()).separate).toEqual(['customisation']);
  const round = async () => {
    for (const node of [a, b, c]) await node.group.tick();
  };
  const presets = () => Promise.all([a, b, c].map(async (node) => (await node.prefs.readSelected(1)).preset));
  await b.prefs.write(1, { ...DEFAULT_DESKTOP_PREFERENCES, preset: 'blush' });
  await round();
  await a.prefs.write(1, { ...DEFAULT_DESKTOP_PREFERENCES, preset: 'forest' });
  await b.updates.update({
    orbis: { enabled: true, mode: 'scheduled' },
    apps: { enabled: true },
    schedule: { time: '04:21' },
    orbisSchedule: { time: '05:33' },
  });
  await round();
  expect(await presets()).toEqual(['forest', 'blush', 'forest']);
  expect(await c.updates.equalSnapshot()).toMatchObject({ 'app-updates': { enabled: true } });
  await b.group.separate(1, []);
  await round();
  expect(await presets()).toEqual(['forest', 'forest', 'forest']);
});

it('honours Stop before dispatch and refuses a delayed execute', async () => {
  settings();
  const request = await review();
  expect(await send({ op: 'stop', id: request.id })).toMatchObject({ state: 'declined' });
  await send(request);
  expect(run).not.toHaveBeenCalled();
});

it('keeps a failed handoff unchanged and recovers its decision if only the reply is lost', async () => {
  await equal();
  const wire = vi.mocked(clusterRequest);
  const route = wire.getMockImplementation();
  if (!route) throw new Error('Missing transport.');
  let delivered = false;
  wire.mockImplementation(async (...arguments_) => {
    if ('op' in arguments_[2] && arguments_[2].op === 'decide') {
      if (delivered) await route(...arguments_);
      throw new Error('disconnected');
    }
    return route(...arguments_);
  });
  const transfer = () => b.group.change(1, { arrangement: 'main', mainId: b.id });
  await expect(transfer()).rejects.toThrow();
  for (const server of [a, b, c]) expect((await server.state.describe()).mainId).toBe(a.id);
  delivered = true;
  await transfer();
  for (const server of [a, b, c]) expect((await server.state.describe()).mainId).toBe(b.id);
});

it('never lets a managed server make itself the main one', async () => {
  const before = { arrangement: 'main', mainId: a.id, counter: 0, author: a.id };
  const group = { arrangement: 'main', mainId: b.id, counter: 1, author: b.id };
  const { peers } = await b.state.read();
  for (const peer of peers)
    for (const op of ['decide', 'commit', 'hello']) await b.state.exchange(peer, { action: 'group', op, before, group }).catch(() => undefined);
  await b.state.transaction((state) => {
    state.group = { ...group, arrangement: 'main' };
    state.role = 'admin';
    delete state.admin;
  });
  await Promise.all([a.group.tick(), c.group.tick()]);
  for (const server of [a, c]) expect((await server.state.describe()).mainId).toBe(a.id);
  await expect(command(b, c)).rejects.toThrow();
});

it('requires confirmation on the receiving server for updates that add access', async () => {
  await b.group.access(1, a.id, 'all');
  const confirmation = 'a'.repeat(64);
  const items = ['Path without Orbis sign-in — /photos', 'Extra port without Orbis sign-in — 9000:9000', 'Shared files — albums'];
  const compose = (extra: string[] = []) => JSON.stringify({ services: { web: { devices: ['/dev/video0'], volumes: ['/same:/same', ...extra] } } });
  vi.spyOn(AgentApi.prototype, 'call').mockImplementation(async (_method, path) =>
    path.endsWith('/compose-diff')
      ? { current: compose(), new: compose(['/pictures:/pictures:ro']), accessReview: { confirmation, items } }
      : {
          app: { id: 1, createdAt: 1, version: 1, status: 'running' },
          info: { urn: 'photos:store', name: 'Photos', version: '1.0', catalog_format: 'umbrel' },
          metadata: { latestVersion: 2, latestDockerVersion: '2.0' },
        },
  );
  const input = { app: 'photos:store', back_up: false, accessConfirmation: confirmation };
  const plan = await send<PeerPlan>({ op: 'plan', id: randomUUID(), conversation, actor: 7, tool: 'update_app', input });
  if (!('card' in plan)) throw new Error(JSON.stringify(plan));
  const { card } = plan;
  const changes = card.approval?.changes;
  expect.soft(changes).toContainEqual({ label: 'Backup first', before: null, after: 'No' });
  for (const item of items) expect.soft(JSON.stringify(changes)).toContain(item);
  expect.soft(changes).toContainEqual({ label: 'Folders', before: 'None', after: '/pictures:/pictures:ro' });
  expect.soft(JSON.stringify(changes)).not.toContain('/same');
  expect.soft(plan).toMatchObject({ requiresConfirmation: true });
  expect(await send({ op: 'execute', id: card.id, revision: card.approval?.revision, confirmed: false })).toHaveProperty('error');
});

const photos = { app: 'photos:store' };
const container = { id: 'a'.repeat(64) };
const reads = {
  get_server: { show: ['load', 'usage', 'hardware', 'processes', 'sensors', 'drives', 'containers', 'software'] },
  disk_use: {},
  disk_overview: {},
  diagnose_app: photos,
  list_apps: {},
  get_app: photos,
  get_app_logs: photos,
  search_apps: {},
  list_app_stores: {},
  get_task: { task: randomUUID() },
  list_tasks: {},
  list_app_backups: photos,
  get_app_overrides: photos,
  get_updates: {},
  list_system_updates: {},
  list_docker_apps: {},
  get_docker_app_logs: container,
  list_links: {},
  get_settings: {},
  get_app_automatic_updates: photos,
  list_widgets: {},
  get_widget_guide: {},
  get_widget: { id: 'clock' },
  check_widget: { files: { 'widget.json': '{}', 'template.html': '' } },
  list_themes: {},
  get_theme_guide: {},
  get_theme: { id: 'night' },
  check_theme: { files: {} },
  get_look: {},
  get_server_settings: {},
  get_desktop_preferences: {},
  get_widget_layout: {},
  get_home: {},
  get_desktop: {},
  get_memory_lane: {},
  browse_memory_lane: {},
  search_memory_lane: { name: 'report' },
  search_orbis: { text: 'photos' },
  list_orbis_actions: {},
  run_orbis_action: { action: 'system_backups' },
  review_docker_app_removal: container,
  review_system_updates: { packages: ['example'] },
  review_server_restart: {},
  review_orbis_update: { tag: 'v1' },
};
const localOnly = {
  open_app: 'Opens a window in the current browser.',
  setup_guide: 'Static instructions bundled with the assistant need no server data.',
};

it('covers every local read and review, including conditional reads, with explicit exceptions', () => {
  const local = Object.entries(agentTools)
    .filter(([name, tool]) => !tool.outside && (tool.access === 'view' || tool.prepares === true || name === 'run_orbis_action'))
    .map(([name]) => name);
  expect(local.sort()).toEqual([...Object.keys(reads), 'open_app', 'clone_theme', 'search_wallpapers'].sort());
  for (const name of [...Object.keys(localOnly), 'clone_theme', 'search_wallpapers']) expect(pairedTool(name)).toBeUndefined();
  for (const name of ['change_colours', 'save_desktop_preferences']) expect(pairedTool(name), name).toBeDefined();
  const appReads = Object.keys(appTools).filter((name) => isRead(name, {}));
  expect(appReads.sort()).toEqual([
    'app_places',
    'app_request',
    'list_app_files',
    'list_server_files',
    'offer_download',
    'read_app_file',
    'read_file',
  ]);
  for (const name of [...appReads, 'current_work', 'list_servers', 'run_on_server', 'read_view']) expect(pairedTool(name), name).toBeDefined();
});

it('routes every read through the receiving server’s local tool and hides private output before replying', async () => {
  for (const [tool, input] of Object.entries(reads)) {
    const definition = agentTools[tool];
    if (!definition) throw Error(tool);
    const run = vi.spyOn(definition, 'run').mockResolvedValue({ tool, password: 'peer-private-marker' });
    const result = await send<PeerPlan>({ op: 'plan', id: randomUUID(), conversation, actor: 7, tool, input });
    expect(result, tool).toMatchObject({ read: expect.stringContaining(tool) });
    expect(run, tool).toHaveBeenCalledExactlyOnceWith(input, expect.objectContaining({ inside: true }));
    expect(JSON.stringify(result)).not.toContain('peer-private-marker');
    run.mockRestore();
  }
  for (const [tool, input] of Object.entries({
    app_places: photos,
    app_request: { ...photos, path: '/' },
  })) {
    b.operations.run.mockResolvedValueOnce(fromAny({ tool, password: 'peer-private-marker' }));
    const result = await send<PeerPlan>({ op: 'plan', id: randomUUID(), conversation, actor: 7, tool, input });
    expect(result, tool).toMatchObject({ read: expect.stringContaining(tool) });
    expect(JSON.stringify(result)).not.toContain('peer-private-marker');
  }
  for (const tool of ['list_app_files', 'read_app_file', 'list_server_files', 'read_file', 'offer_download', 'save_file']) {
    const result = await send<PeerPlan>({ op: 'plan', id: randomUUID(), conversation, actor: 7, tool, input: photos });
    expect(result, tool).toMatchObject({ error: expect.stringContaining('paired file transfers') });
  }
  for (const tool of ['list_servers', 'current_work']) {
    const result = await send<PeerPlan>({ op: 'plan', id: randomUUID(), conversation, actor: 7, tool, input: {} });
    expect(result, tool).toMatchObject({ read: expect.any(String) });
  }
});

it('does not allow a named read to forward to another server, borrow a dashboard or make changes', async () => {
  const call = vi.spyOn(AgentApi.prototype, 'call');
  for (const action of [
    'paired_status',
    'paired_access',
    'pairing_requests',
    'assistant_status',
    'ai_connections',
    'assistant_enabled',
    'change_channel',
    'tool.control_app',
  ]) {
    const result = await send({ op: 'plan', id: randomUUID(), conversation, actor: 7, tool: 'run_orbis_action', input: { action } });
    expect(result, action).toHaveProperty('error');
  }
  expect(call).not.toHaveBeenCalled();
});

it('allows only the intended paired server to claim the exact pending command once', async () => {
  const decisions = new CommandDecisions();
  const id = randomUUID();
  const digest = decisionDigest('approved command', true, [{ name: 'stdin', value: 'approved value' }]);
  const peer = (await a.state.read()).peers.find((item) => item.id === b.id);
  if (!peer) throw Error();
  const pairing = pairingId(b.id, a.id, peer.secret);
  a.state.assistant = async (_from, pairing, body) => decisions.take(String(body.id), pairing, body.digest);
  const claim = (server: typeof a, proof = digest) => server.state.send(a.id, { action: 'assistant', op: 'decision', id, digest: proof });
  await decisions.dispatch(id, pairing, digest, Date.now() + 5000, new AbortController().signal, async () => {
    expect(await claim(c)).toHaveProperty('error');
    expect(await claim(b, decisionDigest('approved command', true, [{ name: 'stdin', value: 'changed' }]))).toHaveProperty('error');
    expect(await claim(b)).toEqual({ approved: digest });
    expect(await claim(b)).toHaveProperty('error');
  });
});
