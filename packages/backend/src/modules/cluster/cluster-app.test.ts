import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { ConflictException, ServiceUnavailableException } from '@nestjs/common';
import type { TaskRecord } from '@runtipi/common/schemas/task-history';
import type { AppUrn } from '@runtipi/common/types';
import { fromAny } from '@total-typescript/shoehorn';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mock } from 'vitest-mock-extended';
import { TranslatableError } from '@/common/error/translatable-error';
import type { ConfigurationService } from '@/core/config/configuration.service';
import type { LoggerService } from '@/core/logger/logger.service';
import type { SSEService } from '@/core/sse/sse.service';
import type { AppLifecycleService } from '../app-lifecycle/app-lifecycle.service';
import type { AppsRepository } from '../apps/apps.repository';
import type { AppsService } from '../apps/apps.service';
import type { DockerService } from '../docker/docker.service';
import type { PlatformAccessService } from '../platform-access/platform-access.service';
import { TasksService } from '../tasks/tasks.service';
import { ClusterAppCommandsService } from './cluster-app-commands.service';
import { ClusterAppTasksService } from './cluster-app-tasks.service';
import type { ClusterInstallService } from './cluster-install.service';
import { joinCluster, deliverPacket } from './cluster.fixture';
import { pairingId } from './cluster-certificate';
import { ClusterSharedAppsService } from './cluster-shared-apps.service';
import { ClusterStateService } from './cluster-state.service';
import { ClusterService } from './cluster.service';
import { ClusterNotCarriedOutException, clusterRequest } from './cluster-transport';

vi.mock('./cluster-transport', async (original) => ({ ...(await original<typeof import('./cluster-transport')>()), clusterRequest: vi.fn() }));

const urn = 'photos:store' as AppUrn;
const installation = { id: 1, createdAt: 5 };
const secret = '1'.repeat(64);
const logger = mock<LoggerService>();
type Body = Record<string, unknown>;
type Wire = (body: Body, headers: Body) => Promise<unknown>;

let roots: string[];
let admin: ClusterStateService;
let member: ClusterStateService;
let memberId: string;
let adminConfig: ConfigurationService;
let memberConfig: ConfigurationService;
let adminTasks: TasksService;
let memberTasks: TasksService;
let tracker: ClusterAppTasksService;
let service: ClusterService;
let peer: ClusterService;
let wire: Wire;
const lifecycle = mock<AppLifecycleService>();
const apps = mock<AppsRepository>();
const installs = mock<ClusterInstallService>();
const inventory = mock<AppsService>();
const docker = mock<DockerService>();
const unfinished = new Set<string>();

const configuration = (dataDir: string) =>
  fromAny<ConfigurationService, unknown>({
    get: (key: string) => (key === 'directories' ? { dataDir } : { internalIp: '192.168.40.11', localDomain: 'fixture.local' }),
  });
const cluster = (state: ClusterStateService, commands?: ClusterAppCommandsService, tasks?: ClusterAppTasksService) => {
  const shared = new ClusterSharedAppsService(state, inventory, memberConfig, mock<PlatformAccessService>(), mock<SSEService>(), logger);
  const dependencies: unknown[] = Array.from({ length: 19 });
  dependencies[0] = state;
  dependencies[1] = lifecycle;
  dependencies[13] = installs;
  dependencies[16] = commands;
  dependencies[17] = tasks;
  dependencies[18] = shared;
  return new ClusterService(...(dependencies as ConstructorParameters<typeof ClusterService>));
};
const startMember = async () => {
  member = new ClusterStateService(memberConfig);
  memberTasks = new TasksService(memberConfig, logger);
  await memberTasks.onModuleInit();
  peer = cluster(member, new ClusterAppCommandsService(memberConfig, lifecycle, apps, memberTasks, installs, docker, logger, member));
};
const startAdmin = async () => {
  tracker?.onModuleDestroy();
  admin = new ClusterStateService(adminConfig);
  adminTasks = new TasksService(adminConfig, logger);
  await adminTasks.onModuleInit();
  tracker = new ClusterAppTasksService(admin, adminTasks, logger);
  service = cluster(admin, undefined, tracker);
};
const run = (action = 'start', extra: Body = {}) =>
  service.command(memberId, 'app', { name: 'Photos', command: { action, urn, installation, ...extra } }) as Promise<{
    accepted: boolean;
    message?: string;
  }>;
const shown = async () => (await adminTasks.read()).tasks;
const only = async () => {
  const tasks = await shown();
  expect(tasks).toHaveLength(1);
  return tasks[0] as TaskRecord;
};
/** The same as time passing until every paired server is asked again. */
const ask = async () => {
  const { lines } = fromAny<{ lines: Map<string, { asking: boolean; timer?: NodeJS.Timeout }> }, unknown>(tracker);
  for (const line of lines.values()) {
    clearTimeout(line.timer);
    line.timer = undefined;
  }
  await vi.waitFor(() => expect([...lines.values()].some(({ asking }) => asking)).toBe(false), { timeout: 10_000 });
  await tracker.poll();
};
const ledger = () => path.join(roots[1] as string, 'state', 'cluster-app-requests.json');
const writeLedger = async (since: number) => {
  await fs.mkdir(path.dirname(ledger()), { recursive: true });
  await fs.writeFile(ledger(), JSON.stringify({ version: 1, since, requests: [] }), { mode: 0o600 });
};
/** The same servers paired again, with a new secret. */
const pairAgain = async () => {
  const again = '2'.repeat(64);
  await admin.transaction((state) => {
    for (const entry of state.peers) entry.secret = again;
  });
  await member.leave();
  await joinCluster(member, { id: (await admin.read()).id, name: 'Hades', secret: again });
};
const event = (requestId: string, command = 'start' as TaskRecord['action']) => ({ requestId, appUrn: urn, command });
const deliver: Wire = async (body, headers) => JSON.parse(JSON.stringify(await peer.peer(headers, JSON.parse(JSON.stringify(body)))));
const lost = () => new ServiceUnavailableException('Cannot reach the paired server.');
const away = () => new ClusterNotCarriedOutException('Cannot reach the paired server.', 'unreachable');

beforeEach(async () => {
  vi.resetAllMocks();
  unfinished.clear();
  roots = await Promise.all(['admin', 'member'].map((name) => fs.mkdtemp(path.join(os.tmpdir(), `orbis-cluster-${name}-`))));
  adminConfig = configuration(roots[0] as string);
  memberConfig = configuration(roots[1] as string);
  await writeLedger(0);
  await startMember();
  await startAdmin();
  memberId = (await member.read()).id;
  await admin.create('Home', 'Hades');
  await admin.transaction((state) => {
    state.peers.push({ id: memberId, name: 'Attic', secret, url: 'https://192.168.1.2', insecureLan: false });
  });
  await joinCluster(member, { id: (await admin.read()).id, name: 'Hades', secret });
  apps.getAppByUrn.mockResolvedValue(fromAny({ ...installation, status: 'stopped' }));
  lifecycle.isUnfinished.mockImplementation(async (id) => unfinished.has(id));
  const accept = (command: TaskRecord['action']) => async (params: { requestId?: string }) => {
    const id = params.requestId as string;
    unfinished.add(id);
    await memberTasks.enqueue(event(id, command));
    return { requestId: id };
  };
  lifecycle.startApp.mockImplementation(accept('start'));
  lifecycle.stopApp.mockImplementation(accept('stop'));
  lifecycle.restartApp.mockImplementation(accept('restart'));
  lifecycle.updateApp.mockImplementation(accept('update'));
  lifecycle.uninstallApp.mockImplementation(accept('uninstall'));
  installs.install.mockImplementation(async (_payload, origin) => ({ ...(await accept('install')(origin ?? {})), urn, accepted: true }));
  inventory.getInstalledInventory.mockResolvedValue({ installed: [], omitted: 0 });
  wire = deliver;
  vi.mocked(clusterRequest).mockImplementation((_origin, _endpoint, body, headers) => wire(body as Body, headers as Body) as Promise<never>);
});
afterEach(async () => {
  tracker.onModuleDestroy();
  await Promise.all(roots.map((root) => fs.rm(root, { recursive: true, force: true })));
});

describe('an app command for a paired server', () => {
  it('goes through the lifecycle there and shows its progress and result here', async () => {
    expect(await run('update')).toMatchObject({ accepted: true });
    const task = await only();
    expect(task).toMatchObject({
      action: 'update',
      status: 'queued',
      displayName: 'Photos',
      server: { id: memberId, name: 'Attic', pairing: expect.any(String) },
    });
    expect(lifecycle.updateApp).toHaveBeenCalledExactlyOnceWith({
      appUrn: urn,
      performBackup: true,
      requestId: task.id,
      pairing: task.server?.pairing,
      installation,
    });

    await memberTasks.start(event(task.id, 'update'));
    await memberTasks.progress(event(task.id, 'update'), 'pulling_images');
    await ask();
    expect(await only()).toMatchObject({ status: 'running', phase: 'pulling_images', finishedAt: null });

    await memberTasks.finish(event(task.id, 'update'), true);
    await ask();
    expect(await only()).toMatchObject({ status: 'succeeded', finishedAt: expect.any(String) });
    vi.mocked(clusterRequest).mockClear();
    await ask();
    expect(clusterRequest).not.toHaveBeenCalled();
  });

  it('shows the real reason of a failure once the paired server is done with it', async () => {
    await run();
    const { id } = await only();
    await memberTasks.start(event(id));
    await memberTasks.finish(event(id), false, { error: 'Port 8080 is already in use.' });
    await ask();
    expect(await only()).toMatchObject({ status: 'running', finishedAt: null });
    unfinished.delete(id);
    await ask();
    expect(await only()).toMatchObject({ status: 'failed', error: 'Port 8080 is already in use.' });
  });

  it('hides secrets in what a paired server gives as the reason', async () => {
    wire = async (body) => ({
      id: (body.payload as Body).id,
      known: true,
      settled: true,
      status: 'failed',
      reason: 'Login failed: password=hunter2-hunter2',
    });
    const answer = await run();
    expect(answer).toEqual({ accepted: false, message: 'Login failed: password=[hidden]' });
    expect(await only()).toMatchObject({ status: 'failed', error: 'Login failed: password=[hidden]' });
  });

  it.each([
    [new TranslatableError('APP_ERROR_APP_NOT_FOUND', { id: urn }), 'App photos:store not found'],
    [new ConflictException('A backup of this server is running.'), 'A backup of this server is running.'],
  ])('passes on why the paired server refused: %s', async (error, message) => {
    lifecycle.startApp.mockRejectedValue(error);
    expect(await run()).toEqual({ accepted: false, message });
    expect(await only()).toMatchObject({ status: 'failed', error: message, finishedAt: expect.any(String) });
  });

  it('is refused while another operation changes the app', async () => {
    apps.getAppByUrn.mockResolvedValue(fromAny({ ...installation, status: 'backing_up' }));
    expect(await run()).toMatchObject({ accepted: false, message: expect.stringContaining('backing up') });
    expect(lifecycle.startApp).not.toHaveBeenCalled();
  });

  it('starts nothing twice when it is sent twice at once', async () => {
    const results = await Promise.allSettled([run(), run()]);
    expect(results.filter(({ status }) => status === 'fulfilled')).toHaveLength(1);
    await expect(run('stop')).rejects.toThrow('has not finished the last action on Photos');
    expect(lifecycle.startApp).toHaveBeenCalledOnce();
    expect(lifecycle.stopApp).not.toHaveBeenCalled();
  });
});

describe('a paired server that does not answer', () => {
  it('fails at once when it is offline, and nothing is sent later', async () => {
    wire = async () => Promise.reject(away());
    expect(await run()).toMatchObject({ accepted: false, message: expect.stringContaining('Attic cannot be reached, so nothing was changed.') });
    expect(await only()).toMatchObject({ status: 'failed' });
    wire = deliver;
    await ask();
    expect(lifecycle.startApp).not.toHaveBeenCalled();
  });

  it('asks for the result instead of sending the command again when the answer is lost', async () => {
    wire = async (body, headers) => {
      await deliver(body, headers);
      throw lost();
    };
    expect(await run()).toMatchObject({ accepted: true });
    expect(await only()).toMatchObject({ status: 'queued' });
    const { id } = await only();
    wire = deliver;
    await memberTasks.start(event(id));
    await ask();
    expect(await only()).toMatchObject({ status: 'running' });
    await memberTasks.finish(event(id), true);
    await ask();
    expect(await only()).toMatchObject({ status: 'succeeded' });
    expect(lifecycle.startApp).toHaveBeenCalledOnce();
  });

  it('never carries out a command that arrives after it was reported as lost', async () => {
    let late: Parameters<Wire> | undefined;
    wire = async (...request) => {
      late = request;
      throw lost();
    };
    await run();
    wire = deliver;
    await ask();
    expect(await only()).toMatchObject({ status: 'failed', error: expect.stringContaining('did not reach Attic, so nothing was changed') });
    expect(await deliver(...(late as Parameters<Wire>))).toMatchObject({ known: false });
    expect(lifecycle.startApp).not.toHaveBeenCalled();
  });

  it('never claims a result while the connection is lost halfway', async () => {
    await run();
    const { id } = await only();
    await memberTasks.finish(event(id), true);
    wire = async () => Promise.reject(away());
    await ask();
    await ask();
    expect(await only()).toMatchObject({ status: 'unconfirmed', finishedAt: null, error: expect.stringContaining('connection to Attic was lost') });
    wire = deliver;
    await ask();
    const task = await only();
    expect(task).toMatchObject({ status: 'succeeded' });
    expect(task).not.toHaveProperty('error');
  });

  it('follows a choice on the member without blocking Stop', async () => {
    await run('update');
    const { id } = await only();
    const update = event(id, 'update');
    await memberTasks.start(update);
    await memberTasks.interrupt(update, { error: 'Port 8123 is in use.' });
    unfinished.delete(id);
    lifecycle.unfinishedUpdate.mockResolvedValue({ requestId: id, keep: true, back: null });
    await ask();
    expect(await only()).toMatchObject({ status: 'interrupted', finishedAt: null, error: expect.stringContaining('Open the app on Attic') });
    await run('stop');
    expect(lifecycle.stopApp).toHaveBeenCalledOnce();
    await memberTasks.finish(update, true);
    await ask();
    expect((await adminTasks.read()).tasks.find((task) => task.id === id)).toMatchObject({ status: 'succeeded', finishedAt: expect.any(String) });
  });

  it('reports an operation that a restart there interrupted', async () => {
    await run('restart');
    const { id } = await only();
    await memberTasks.start(event(id, 'restart'));
    await startMember();
    await ask();
    expect(await only()).toMatchObject({ status: 'running' });
    unfinished.delete(id);
    await ask();
    expect(await only()).toMatchObject({ status: 'interrupted', error: expect.stringContaining('restarted while this was running') });
  });

  it('keeps following after this server restarted, also when it stopped before the command left', async () => {
    await run();
    const { id } = await only();
    await adminTasks.enqueue({
      ...event(randomUUID(), 'stop'),
      appUrn: `${memberId}/other:store` as AppUrn,
      server: { id: memberId, name: 'Attic', pairing: (await only()).server?.pairing as string },
    });
    await startAdmin();
    expect((await shown()).map(({ status }) => status)).toEqual(['queued', 'queued']);
    await memberTasks.finish(event(id), true);
    await ask();
    expect((await shown()).find((task) => task.id === id)).toMatchObject({ status: 'succeeded' });
    expect((await shown()).find((task) => task.id !== id)).toMatchObject({ status: 'failed', error: expect.stringContaining('did not reach') });
  });

  it('stops asking a server that is no longer paired', async () => {
    await run();
    await admin.transaction((state) => {
      state.peers = [];
    });
    await ask();
    expect(await only()).toMatchObject({ status: 'interrupted', error: expect.stringContaining('pairing with Attic has ended') });
  });

  it('says that an older Orbis has to be updated first', async () => {
    peer = cluster(member);
    fromAny<{ appCommands: unknown }, unknown>(peer).appCommands = undefined;
    wire = async () => Promise.reject(new ClusterNotCarriedOutException('Paired server: …', 'refused', 'Unsupported cluster command.'));
    expect(await run()).toMatchObject({ accepted: false, message: expect.stringContaining('Update Orbis on Attic first') });
  });
});

describe('a server that is paired again', () => {
  const at = () => Date.now();

  it('ends what was asked for under the pairing before', async () => {
    await run();
    const { id } = await only();
    await pairAgain();
    vi.mocked(clusterRequest).mockClear();
    await ask();
    expect(await only()).toMatchObject({ id, status: 'interrupted', error: expect.stringContaining('pairing with Attic has ended') });
    expect(clusterRequest).not.toHaveBeenCalled();
  });

  it('begins nothing any more that was still waiting there from the pairing before', async () => {
    await run();
    const { pairing } = lifecycle.startApp.mock.lastCall?.[0] ?? {};
    expect(pairing).toBe((await only()).server?.pairing);
    const refusal = () => lifecycle.checkPairings.mock.lastCall?.[0](pairing as string);
    expect(await refusal()).toBeUndefined();
    await fs.writeFile(ledger(), 'damaged');
    await member.leave();
    expect(await refusal()).toContain('no longer paired in the same way');
    await joinCluster(member, { id: (await admin.read()).id, name: 'Hades', secret });
    expect(await refusal()).toBeUndefined();
    await pairAgain();
    await startMember();
    expect(await refusal()).toContain('nothing was changed');
    await fs.writeFile(path.join(roots[1] as string, 'state', 'cluster.json'), 'damaged');
    await startMember();
    expect(await refusal()).toContain('could not read whether it is still paired');
  });

  it.each([
    ['install-app', { urn, form: {} }],
    ['update-apps', {}],
  ])('marks what an older admin server asks for with its pairing as well: %s', async (command, payload) => {
    lifecycle.getAppsWithAvailableUpdates.mockResolvedValue(fromAny([{ info: { urn } }]));
    await admin.send(memberId, { action: 'command', command, payload });
    const pairing = pairingId((await admin.read()).id, memberId, secret);
    if (command === 'install-app') expect(installs.install).toHaveBeenCalledExactlyOnceWith(payload, { pairing });
    else expect(lifecycle.updateApp).toHaveBeenCalledExactlyOnceWith({ appUrn: urn, performBackup: true, pairing });
  });

  it('does not answer for requests of the pairing before', async () => {
    await run();
    const { id } = await only();
    await memberTasks.finish(event(id), true);
    await pairAgain();
    const question = { action: 'command', command: 'app-results', payload: { requests: [{ id, at: at() }] } };
    expect(await admin.send(memberId, question)).toEqual({ results: [{ id, known: false, unsure: true }] });
  });
});

describe('what a paired server answers about a request', () => {
  const question = async (id: string, at = Date.now()) =>
    (await admin.send<{ results: unknown[] }>(memberId, { action: 'command', command: 'app-results', payload: { requests: [{ id, at }] } }))
      .results[0];

  it('says nothing about its own tasks', async () => {
    const id = randomUUID();
    await memberTasks.enqueue(event(id));
    await memberTasks.finish(event(id), true);
    unfinished.add(id);
    expect(await question(id)).toEqual({ id, known: false });
  });

  it('is unsure about requests from before its list begins, and stays so', async () => {
    await writeLedger(Date.now());
    const id = randomUUID();
    expect(await question(id)).toEqual({ id, known: false, unsure: true });
    expect(await question(id)).toEqual({ id, known: false, unsure: true });
  });

  it('does not say that nothing was changed when the finished request has expired', async () => {
    await run();
    const { id } = await only();
    await memberTasks.finish(event(id), true);
    unfinished.delete(id);
    await ask();
    expect(await only()).toMatchObject({ status: 'succeeded' });
    const saved = JSON.parse(await fs.readFile(ledger(), 'utf8'));
    saved.requests[0].at -= 40 * 24 * 60 * 60 * 1000;
    await fs.writeFile(ledger(), JSON.stringify(saved));
    await question(randomUUID());
    const { since, requests } = JSON.parse(await fs.readFile(ledger(), 'utf8'));
    expect(since).toBe(saved.requests[0].at);
    expect(requests.map((entry: { id: string }) => entry.id)).not.toContain(id);
    expect(await question(id, since)).toEqual({ id, known: false, unsure: true });
  });

  it('is shown here as an uncertain result', async () => {
    await run();
    await writeLedger(Date.now());
    await ask();
    expect(await only()).toMatchObject({ status: 'interrupted', error: expect.stringContaining('does not know this request any more') });
  });

  it('says so when only the record of the result is gone', async () => {
    await run();
    const { id } = await only();
    unfinished.delete(id);
    await fs.rm(path.join(roots[1] as string, 'state', 'orbis-tasks'), { recursive: true });
    await startMember();
    await ask();
    expect(await only()).toMatchObject({ status: 'interrupted', error: expect.stringContaining('no record of how this ended') });
  });
});

describe('several paired servers', () => {
  it('are asked on their own schedule, so that a silent one does not hold up the others', async () => {
    await run();
    const { id, server } = await only();
    const silent = randomUUID();
    await admin.transaction((state) => {
      state.peers.push({ id: silent, name: 'Cellar', secret: '3'.repeat(64), url: 'https://192.168.1.3', insecureLan: false });
    });
    const cellar = pairingId((await admin.read()).id, silent, '3'.repeat(64));
    await adminTasks.enqueue({
      ...event(randomUUID()),
      appUrn: `${silent}/${urn}` as AppUrn,
      server: { id: silent, name: 'Cellar', pairing: cellar },
    });
    let answer = () => {};
    vi.mocked(clusterRequest).mockImplementation((origin, _endpoint, body, headers) =>
      origin.endsWith('.3')
        ? new Promise<never>((_resolve, reject) => {
            answer = () => reject(lost());
          })
        : (wire(body as Body, headers as Body) as Promise<never>),
    );
    void tracker.poll();
    await memberTasks.finish(event(id), true);
    await vi.waitFor(async () => expect((await shown()).find((task) => task.id === id)).toMatchObject({ server, status: 'succeeded' }), {
      timeout: 15_000,
    });
    answer();
  }, 20_000);
});

describe('a main server that cannot save its tasks', () => {
  it('sends nothing', async () => {
    const directory = path.join(roots[0] as string, 'state', 'orbis-tasks');
    await fs.rm(directory, { recursive: true, force: true });
    await fs.writeFile(directory, 'in the way');
    expect(await run()).toEqual({ accepted: false, message: expect.stringContaining('could not save the task, so nothing was sent') });
    inventory.getInstalledInventory.mockResolvedValue({
      omitted: 0,
      installed: [
        fromAny({ app: { ...installation, status: 'running', version: 1 }, info: { urn, name: 'Photos' }, metadata: { latestVersion: 2 } }),
      ],
    });
    expect(await service.command(memberId, 'update-apps', {})).toEqual({ queued: 0, failed: 1, followed: true });
    expect(lifecycle.startApp).not.toHaveBeenCalled();
    expect(lifecycle.updateApp).not.toHaveBeenCalled();
    expect((await shown()).every(({ status }) => status === 'failed')).toBe(true);
  });
});

describe('uninstalling from a paired server', () => {
  it.each([true, false])('passes on whether the backups go as well: %s', async (removeBackups) => {
    expect(await run('uninstall', { removeBackups })).toMatchObject({ accepted: true });
    const { id } = await only();
    expect(lifecycle.uninstallApp).toHaveBeenCalledExactlyOnceWith({
      appUrn: urn,
      removeBackups,
      requestId: id,
      pairing: expect.any(String),
      installation,
    });
    await memberTasks.finish(event(id, 'uninstall'), true);
    unfinished.delete(id);
    apps.getAppByUrn.mockResolvedValue(undefined);
    await ask();
    expect(await only()).toMatchObject({ action: 'uninstall', status: 'succeeded' });
  });

  it('still works when the files of the app are gone, unlike the other actions', async () => {
    apps.getAppByUrn.mockResolvedValue(fromAny({ ...installation, status: 'missing' }));
    expect(await run('start')).toMatchObject({ accepted: false, message: expect.stringContaining('files of this app are missing') });
    expect(await run('uninstall', { removeBackups: false })).toMatchObject({ accepted: true });
  });
});

describe('the log of an app on a paired server', () => {
  const read = (payload: Body = { urn, lines: 300 }) => service.command(memberId, 'app-logs', payload);

  it('is read there with a limit and arrives as harmless text', async () => {
    docker.getLogsSnapshot.mockResolvedValue({ text: 'one\r\n<img src=x onerror=alert(1)>\n', truncated: true });
    expect(await read()).toEqual({ lines: ['one', '&lt;img src=x onerror=alert(1)&gt;'], truncated: true });
    expect(docker.getLogsSnapshot).toHaveBeenCalledExactlyOnceWith(300, urn);
    expect(await shown()).toEqual([]);
  });

  it.each([
    {},
    { urn },
    { lines: 10 },
    { urn, lines: 0 },
    { urn, lines: 1001 },
    { urn, lines: 1.5 },
    { urn, lines: '10' },
    { urn: '../x:store', lines: 10 },
    { urn, lines: 10, follow: true },
  ])('refuses the malformed request %j on both servers', async (payload) => {
    await expect(read(payload)).rejects.toThrow('Check the requested log.');
    await expect(admin.send(memberId, { action: 'command', command: 'app-logs', payload })).rejects.toThrow('Check the requested log.');
    expect(docker.getLogsSnapshot).not.toHaveBeenCalled();
  });

  it('is only given to the admin server, and never through the reads that every account may do', async () => {
    const body = { action: 'command', command: 'app-logs', payload: { urn, lines: 10 } };
    await expect(peer.peer({}, body)).rejects.toThrow('Invalid cluster signature.');
    await expect(peer.command('other', 'app-logs', body.payload)).rejects.toThrow('Use the admin server');
    await expect(service.command((await admin.read()).id, 'app-logs', body.payload)).rejects.toThrow('Unsupported');
    await expect(service.read(memberId, 'app-logs', body.payload)).rejects.toThrow('Unsupported');
    expect(docker.getLogsSnapshot).not.toHaveBeenCalled();
  });

  it('keeps to its limits on both servers, whatever Docker or the other server answers', async () => {
    const line = (container: string, second: number) =>
      `${container}  | 2026-12-25T10:00:${String(second).padStart(2, '0')}.000000000Z ${container}${second}`;
    docker.getLogsSnapshot.mockResolvedValue({ text: [line('a', 1), line('a', 3), line('b', 2), line('b', 4)].join('\n'), truncated: false });
    expect(await read({ urn, lines: 3 })).toEqual({ lines: [line('b', 2), line('a', 3), line('b', 4)], truncated: false });

    let received = '';
    wire = async (body, headers) => {
      const answer = (await deliver(body, headers)) as { text: string };
      received = answer.text;
      return answer;
    };
    docker.getLogsSnapshot.mockResolvedValue({ text: `${'x'.repeat(1000)}\n`.repeat(500), truncated: false });
    expect(((await read({ urn, lines: 1000 })) as { truncated: boolean }).truncated).toBe(true);
    expect(received.length).toBeLessThanOrEqual(256 * 1024);

    wire = async () => ({ text: `${'y'.repeat(1000)}\n`.repeat(1500), truncated: false });
    const { lines, truncated } = (await read({ urn, lines: 1000 })) as { lines: string[]; truncated: boolean };
    expect(truncated).toBe(true);
    expect(lines.join('\n').length).toBeLessThanOrEqual(256 * 1024);
    wire = async () => ({ text: 'z\n'.repeat(5000), truncated: false });
    expect(((await read({ urn, lines: 1000 })) as { lines: string[] }).lines).toHaveLength(1000);
  });

  it('says why it cannot be read', async () => {
    docker.getLogsSnapshot.mockRejectedValue(new ServiceUnavailableException('private detail'));
    await expect(read()).rejects.toThrow('Docker could not read the log of this app.');
    apps.getAppByUrn.mockResolvedValue(undefined);
    await expect(read()).rejects.toThrow('This app is not installed on this server.');
    wire = async () => ({ text: 5 });
    await expect(read()).rejects.toThrow('The paired server returned an invalid log.');
  });
});

describe('installing on a paired server from the reviewed store', () => {
  const source = { appName: 'photos', storeUrl: 'https://example.com/store', branch: 'main' };
  const install = (reviewed: Body) => service.command(memberId, 'install-app', { name: 'Photos', urn, form: {}, ...reviewed });

  it('lets a server that knows its repository check it', async () => {
    expect(await install({ repository: 'reviewed:main' })).toMatchObject({ accepted: true });
    expect(installs.install).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ repository: 'reviewed:main' }), expect.anything());
    expect(installs.context).not.toHaveBeenCalled();
  });

  it('asks an older server again before it sends, and stops when the store was replaced', async () => {
    installs.context.mockResolvedValue(fromAny({ info: { urn }, source }));
    expect(await install({ source })).toMatchObject({ accepted: true });
    expect(installs.install).toHaveBeenCalledExactlyOnceWith({ urn, form: {} }, expect.anything());
    installs.context.mockResolvedValue(fromAny({ info: { urn }, source: { ...source, storeUrl: 'https://example.com/other' } }));
    await expect(install({ source })).rejects.toThrow('was replaced');
    expect(installs.install).toHaveBeenCalledOnce();
  });
});

describe('installing on a paired server', () => {
  const form = { PASSWORD: 'supplied-secret' };
  const install = () => service.command(memberId, 'install-app', { name: 'Photos', urn, form });
  beforeEach(() => void apps.getAppByUrn.mockResolvedValue(undefined));

  it('is followed to its real end, and keeps the submitted values out of every record', async () => {
    expect(await install()).toMatchObject({ accepted: true, followed: true });
    const { id } = await only();
    expect(installs.install).toHaveBeenCalledExactlyOnceWith({ urn, form }, { requestId: id, pairing: expect.any(String) });
    await memberTasks.start(event(id, 'install'));
    await memberTasks.finish(event(id, 'install'), false, { error: 'The image could not be downloaded.' });
    unfinished.delete(id);
    await ask();
    expect(await only()).toMatchObject({ action: 'install', displayName: 'Photos', status: 'failed', error: 'The image could not be downloaded.' });
    const files = await Promise.all(
      [
        [roots[0], 'orbis-tasks/history.json'],
        [roots[1], 'orbis-tasks/history.json'],
        [roots[1], 'cluster-app-requests.json'],
      ].map(([root, name]) => fs.readFile(path.join(root as string, 'state', name as string), 'utf8')),
    );
    expect(files.join()).not.toContain('supplied-secret');
  });

  it('is followed as well when the app is named by its store', async () => {
    const source = { appName: 'photos', storeUrl: 'https://store.test/apps', branch: 'main' };
    installs.context.mockResolvedValue(fromAny({ info: { urn } }));
    expect(await service.command(memberId, 'install-app', { ...source, form })).toMatchObject({ accepted: true, followed: true, urn });
    expect(installs.context).toHaveBeenCalledExactlyOnceWith(source);
    expect(installs.install).toHaveBeenCalledExactlyOnceWith({ urn, form }, { requestId: (await only()).id, pairing: expect.any(String) });

    installs.context.mockRejectedValue(new ConflictException('The app’s store is not enabled on the selected server.'));
    await expect(service.command(memberId, 'install-app', { ...source, form })).rejects.toThrow('store is not enabled');
    await expect(service.command(memberId, 'install-app', { ...source, urn, form })).rejects.toThrow('Check the app command.');
    expect(await shown()).toHaveLength(1);
  });

  it('says why the paired server refused', async () => {
    installs.install.mockResolvedValue({ accepted: false, message: 'That port is already in use.' });
    expect(await install()).toEqual({ accepted: false, message: 'That port is already in use.' });
    expect(await only()).toMatchObject({ status: 'failed', error: 'That port is already in use.' });
  });

  it('does not repeat a submitted value in the reason of a refusal', async () => {
    installs.install.mockRejectedValue(new Error('Cannot use supplied-secret here'));
    expect(await install()).toEqual({ accepted: false, message: 'Orbis could not start this. Cannot use [hidden] here' });
    expect(await fs.readFile(path.join(roots[1] as string, 'state', 'cluster-app-requests.json'), 'utf8')).not.toContain('supplied-secret');
  });

  it('does not say that it started when the answer is lost', async () => {
    wire = async (body, headers) => {
      const answer = await deliver(body, headers);
      if (body.command === 'app') throw lost();
      return answer;
    };
    expect(await install()).toMatchObject({ accepted: true, message: expect.stringContaining('Attic has not confirmed this yet') });
    await ask();
    expect(await only()).toMatchObject({ status: 'queued' });
    expect(installs.install).toHaveBeenCalledOnce();
  });

  it('says that the server cannot be reached, and leaves no open task', async () => {
    wire = async () => Promise.reject(away());
    await expect(install()).rejects.toThrow('Attic cannot be reached, so nothing was changed.');
    expect(await shown()).toEqual([]);
  });
});

describe('updating all apps of a paired server', () => {
  const entry = (name: string, app = {}) =>
    fromAny<Awaited<ReturnType<AppsService['getInstalledApps']>>[number], unknown>({
      app: { ...installation, status: 'running', version: 1, ignoredVersion: null, ...app },
      info: { urn: `${name}:store`, name },
      metadata: { latestVersion: 2 },
    });
  const updateAll = () => service.command(memberId, 'update-apps', {});
  const settle = () => vi.waitFor(() => expect(fromAny<{ sending: Set<string> }, unknown>(tracker).sending.size).toBe(0), { timeout: 10_000 });
  beforeEach(() => {
    inventory.getInstalledInventory.mockResolvedValue({
      omitted: 0,
      installed: [
        entry('photos'),
        entry('music'),
        entry('current', { version: 2 }),
        entry('ignored', { ignoredVersion: 2 }),
        entry('busy', { status: 'updating' }),
        entry('broken', { version: null }),
      ],
    });
  });

  it('follows every app on its own', async () => {
    lifecycle.updateApp.mockImplementation(async ({ appUrn, requestId }) => {
      if (appUrn !== urn) throw new ConflictException('A backup of this server is running.');
      unfinished.add(requestId as string);
      await memberTasks.enqueue(event(requestId as string, 'update'));
      return { requestId: requestId as string };
    });
    expect(await updateAll()).toEqual({ queued: 2, failed: 0, followed: true });
    await settle();
    expect(lifecycle.updateApp).toHaveBeenCalledWith(expect.objectContaining({ appUrn: urn, installation }));
    const photos = (await shown()).find(({ displayName }) => displayName === 'photos') as TaskRecord;
    expect(photos).toMatchObject({ action: 'update', status: 'queued' });
    expect((await shown()).find(({ displayName }) => displayName === 'music')).toMatchObject({
      status: 'failed',
      error: 'A backup of this server is running.',
    });
    expect(await updateAll()).toMatchObject({ queued: 1 });
    await settle();
    expect(lifecycle.updateApp.mock.calls.filter(([{ appUrn }]) => appUrn === urn)).toHaveLength(1);
  });

  it('sends nothing more after the server was paired again in between', async () => {
    let sent = 0;
    wire = async (body, headers) => {
      const answer = await deliver(body, headers);
      if (body.command === 'app' && sent++ === 0) await pairAgain();
      return answer;
    };
    await updateAll();
    await settle();
    expect(sent).toBe(1);
    expect(lifecycle.updateApp).toHaveBeenCalledOnce();
    expect((await shown()).find(({ displayName }) => displayName === 'music')).toMatchObject({
      status: 'failed',
      error: expect.stringContaining('was removed or paired again in the meantime, so nothing was changed'),
    });
  });

  it('stops asking a server that went away in between', async () => {
    let sent = 0;
    wire = async (body, headers) => {
      if (body.command !== 'app') return deliver(body, headers);
      sent++;
      throw away();
    };
    await updateAll();
    await settle();
    expect(sent).toBe(1);
    expect((await shown()).map(({ status, error }) => [status, error?.includes('cannot be reached')])).toEqual([
      ['failed', true],
      ['failed', true],
    ]);
  });
});

describe('a paired server with an older Orbis', () => {
  it.each([
    ['install-app', { name: 'Photos', urn, form: { port: 80 } }, { urn, form: { port: 80 } }, { accepted: true, requestId: 'there' }],
    ['update-apps', {}, {}, { queued: 1, failed: 0 }],
  ])('still gets %s as before, without a task that nobody can follow', async (command, payload, passed, answer) => {
    const sent: Body[] = [];
    wire = async (body) => {
      sent.push(body);
      return body.action === 'read' ? { installed: [], addresses: {} } : answer;
    };
    expect(await service.command(memberId, command, payload)).toEqual(answer);
    expect(sent.at(-1)).toMatchObject({ command, payload: passed });
    expect(sent).toHaveLength(2);
    expect(await shown()).toEqual([]);
  });
});

describe('what a paired server accepts', () => {
  const send = async (command: string, payload: unknown) => admin.send(memberId, { action: 'command', command, payload });

  it('refuses a replayed request, and does not repeat one that is signed again with the same identifier', async () => {
    let first: Parameters<Wire> | undefined;
    wire = (...request) => {
      first ??= request;
      return deliverPacket(member, request[1] as Parameters<typeof clusterRequest>[3], (identity, body) => peer.peer(identity, body));
    };
    await run();
    await expect(wire(...(first as Parameters<Wire>))).rejects.toThrow('already been used');
    const { id } = await only();
    expect(await send('app', { id, command: { action: 'start', urn, installation } })).toMatchObject({ id, known: true });
    await startMember();
    expect(await send('app', { id, command: { action: 'stop', urn, installation } })).toMatchObject({ id, known: true });
    expect(lifecycle.startApp).toHaveBeenCalledOnce();
    expect(lifecycle.stopApp).not.toHaveBeenCalled();
  });

  it('needs the signature of its own admin server', async () => {
    const id = randomUUID();
    for (const body of [
      { action: 'command', command: 'app', payload: { id, command: { action: 'start', urn, installation } } },
      { action: 'command', command: 'app-results', payload: { requests: [{ id, at: 1 }] } },
    ])
      await expect(peer.peer({}, body)).rejects.toThrow('Invalid cluster signature.');
    await member.leave();
    await expect(send('app', { id, command: { action: 'start', urn, installation } })).rejects.toThrow('Invalid cluster signature.');
    expect(lifecycle.startApp).not.toHaveBeenCalled();
  });

  it.each([
    { command: { action: 'start', urn, installation } },
    { id: 'x', command: { action: 'start', urn, installation } },
    { id: randomUUID(), command: { action: 'start', urn, installation }, extra: true },
    { id: randomUUID(), command: { action: 'start', urn, installation, skipPull: true } },
    { id: randomUUID(), command: { action: 'start', urn: '../../etc:store', installation } },
    { id: randomUUID(), command: { action: 'start', urn: `${'x'.repeat(300)}:store`, installation } },
    { id: randomUUID(), command: { action: 'start' } },
    { id: randomUUID(), command: { action: 'start', urn } },
    { id: randomUUID(), command: { action: 'start', urn, installation: { id: 1 } } },
    { id: randomUUID(), command: { action: 'uninstall', urn, removeBackups: true } },
    { id: randomUUID(), command: { action: 'start', urn, installation, form: {} } },
    { id: randomUUID(), command: { action: 'uninstall', urn, installation } },
    { id: randomUUID(), command: { action: 'uninstall', urn, installation, removeBackups: 'false' } },
    { id: randomUUID(), command: { action: 'start', urn, installation, removeBackups: true } },
    { id: randomUUID(), command: { action: 'install', urn } },
    { id: randomUUID(), command: { action: 'install', urn, form: 'x' } },
    { id: randomUUID(), command: { action: 'install', urn, form: {}, skipRun: true } },
    { id: randomUUID(), command: { action: 'reset', urn, installation } },
    { id: randomUUID(), command: 'start' },
  ])('refuses the malformed command %j', async (payload) => {
    await expect(send('app', payload)).rejects.toThrow(/Check the app command|Unsupported cluster command/);
    expect(lifecycle.startApp).not.toHaveBeenCalled();
    expect(lifecycle.uninstallApp).not.toHaveBeenCalled();
  });

  it.each([
    {},
    { requests: [] },
    { requests: [{ id: 'x', at: 1 }] },
    { requests: [{ id: randomUUID() }] },
    { requests: [{ id: randomUUID(), at: 1, more: 1 }] },
    { requests: Array.from({ length: 51 }, () => ({ id: randomUUID(), at: 1 })) },
    { requests: [{ id: randomUUID(), at: 1 }], more: 1 },
  ])('refuses a malformed question %#', async (payload) => {
    await expect(send('app-results', payload)).rejects.toThrow('Check the requested results.');
  });

  it('changes nothing when the request cannot be written down', async () => {
    await fs.rm(ledger());
    await fs.mkdir(ledger());
    await expect(send('app', { id: randomUUID(), command: { action: 'start', urn, installation } })).rejects.toThrow('could not save the request');
    expect(lifecycle.startApp).not.toHaveBeenCalled();
  });

  it('is not controlled by its own browser through these commands', async () => {
    await expect(peer.command('other', 'app', {})).rejects.toThrow('Use the admin server');
    await expect(service.command(memberId, 'app-results', { requests: [{ id: randomUUID(), at: 1 }] })).rejects.toThrow('Unsupported');
    await expect(service.command((await admin.read()).id, 'app', {})).rejects.toThrow('Unsupported');
  });
});
