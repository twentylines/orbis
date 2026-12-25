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
import type { AppLifecycleService } from '../app-lifecycle/app-lifecycle.service';
import type { AppsRepository } from '../apps/apps.repository';
import type { AppsService } from '../apps/apps.service';
import type { DockerService } from '../docker/docker.service';
import { TasksService } from '../tasks/tasks.service';
import { ClusterAppCommandsService } from './cluster-app-commands.service';
import { ClusterAppTasksService } from './cluster-app-tasks.service';
import type { ClusterInstallService } from './cluster-install.service';
import { joinCluster } from './cluster.fixture';
import { ClusterStateService } from './cluster-state.service';
import { ClusterService } from './cluster.service';
import { ClusterNotCarriedOutException, clusterRequest } from './cluster-transport';

vi.mock('./cluster-transport', async (original) => ({ ...(await original<typeof import('./cluster-transport')>()), clusterRequest: vi.fn() }));

const urn = 'photos:store' as AppUrn;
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
  fromAny<ConfigurationService, unknown>({ get: (key: string) => (key === 'directories' ? { dataDir } : { localDomain: 'fixture.local' }) });
const cluster = (state: ClusterStateService, commands?: ClusterAppCommandsService, tasks?: ClusterAppTasksService) => {
  const dependencies: unknown[] = Array.from({ length: 20 });
  dependencies[0] = state;
  dependencies[1] = memberConfig;
  dependencies[3] = lifecycle;
  dependencies[2] = inventory;
  dependencies[18] = commands;
  dependencies[19] = tasks;
  return new ClusterService(...(dependencies as ConstructorParameters<typeof ClusterService>));
};
const startMember = async () => {
  member = new ClusterStateService(memberConfig);
  memberTasks = new TasksService(memberConfig, logger);
  await memberTasks.onModuleInit();
  peer = cluster(member, new ClusterAppCommandsService(memberConfig, lifecycle, apps, memberTasks, installs, docker, logger));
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
  service.command(memberId, 'app', { name: 'Photos', command: { action, urn, ...extra } }) as Promise<{ accepted: boolean; message?: string }>;
const shown = async () => (await adminTasks.read()).tasks;
const only = async () => {
  const tasks = await shown();
  expect(tasks).toHaveLength(1);
  return tasks[0] as TaskRecord;
};
/** The same as time passing until the paired server is asked again. */
const ask = async () => {
  fromAny<{ lines: Map<string, { next: number }> }, unknown>(tracker).lines.forEach((line) => {
    line.next = 0;
  });
  await tracker.poll();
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
  await startMember();
  await startAdmin();
  memberId = (await member.read()).id;
  await admin.create('Home', 'Hades');
  await admin.transaction((state) => {
    state.peers.push({ id: memberId, name: 'Attic', secret, url: 'https://192.168.1.2', insecureLan: false });
  });
  await joinCluster(member, { id: (await admin.read()).id, name: 'Hades', secret });
  apps.getAppByUrn.mockResolvedValue(fromAny({ id: 1, status: 'stopped' }));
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
  installs.install.mockImplementation(async (_payload, id) => ({ ...(await accept('install')({ requestId: id })), urn, accepted: true }));
  inventory.getInstalledApps.mockResolvedValue([]);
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
    expect(task).toMatchObject({ action: 'update', status: 'queued', displayName: 'Photos', server: { id: memberId, name: 'Attic' } });
    expect(lifecycle.updateApp).toHaveBeenCalledExactlyOnceWith({ appUrn: urn, performBackup: true, requestId: task.id });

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
    apps.getAppByUrn.mockResolvedValue(fromAny({ id: 1, status: 'backing_up' }));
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
      server: { id: memberId, name: 'Attic' },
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
    expect(await only()).toMatchObject({ status: 'interrupted', error: expect.stringContaining('no longer paired') });
  });

  it('says that an older Orbis has to be updated first', async () => {
    peer = cluster(member);
    fromAny<{ appCommands: unknown }, unknown>(peer).appCommands = undefined;
    wire = async () => Promise.reject(new ClusterNotCarriedOutException('Paired server: …', 'refused', 'Unsupported cluster command.'));
    expect(await run()).toMatchObject({ accepted: false, message: expect.stringContaining('Update Orbis on Attic first') });
  });
});

describe('uninstalling from a paired server', () => {
  it.each([true, false])('passes on whether the backups go as well: %s', async (removeBackups) => {
    expect(await run('uninstall', { removeBackups })).toMatchObject({ accepted: true });
    const { id } = await only();
    expect(lifecycle.uninstallApp).toHaveBeenCalledExactlyOnceWith({ appUrn: urn, removeBackups, requestId: id });
    await memberTasks.finish(event(id, 'uninstall'), true);
    unfinished.delete(id);
    apps.getAppByUrn.mockResolvedValue(undefined);
    await ask();
    expect(await only()).toMatchObject({ action: 'uninstall', status: 'succeeded' });
  });

  it('still works when the files of the app are gone, unlike the other actions', async () => {
    apps.getAppByUrn.mockResolvedValue(fromAny({ id: 1, status: 'missing' }));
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

  it('says why it cannot be read', async () => {
    docker.getLogsSnapshot.mockRejectedValue(new ServiceUnavailableException('private detail'));
    await expect(read()).rejects.toThrow('Docker could not read the log of this app.');
    apps.getAppByUrn.mockResolvedValue(undefined);
    await expect(read()).rejects.toThrow('This app is not installed on this server.');
    wire = async () => ({ text: 5 });
    await expect(read()).rejects.toThrow('The paired server returned an invalid log.');
  });
});

describe('installing on a paired server', () => {
  const form = { PASSWORD: 'supplied-secret' };
  const install = () => service.command(memberId, 'install-app', { name: 'Photos', urn, form });
  beforeEach(() => void apps.getAppByUrn.mockResolvedValue(undefined));

  it('is followed to its real end, and keeps the submitted values out of every record', async () => {
    expect(await install()).toMatchObject({ accepted: true, followed: true });
    const { id } = await only();
    expect(installs.install).toHaveBeenCalledExactlyOnceWith({ urn, form }, id);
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
      app: { status: 'running', version: 1, ignoredVersion: null, ...app },
      info: { urn: `${name}:store`, name },
      metadata: { latestVersion: 2 },
    });
  const updateAll = () => service.command(memberId, 'update-apps', {});
  const settle = () => vi.waitFor(() => expect(fromAny<{ sending: Set<string> }, unknown>(tracker).sending.size).toBe(0), { timeout: 10_000 });
  beforeEach(() => {
    inventory.getInstalledApps.mockResolvedValue([
      entry('photos'),
      entry('music'),
      entry('current', { version: 2 }),
      entry('ignored', { ignoredVersion: 2 }),
      entry('busy', { status: 'updating' }),
      entry('broken', { version: null }),
    ]);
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
      return deliver(...request);
    };
    await run();
    await expect(deliver(...(first as Parameters<Wire>))).rejects.toThrow('already been used');
    const { id } = await only();
    expect(await send('app', { id, command: { action: 'start', urn } })).toMatchObject({ id, known: true });
    await startMember();
    expect(await send('app', { id, command: { action: 'stop', urn } })).toMatchObject({ id, known: true });
    expect(lifecycle.startApp).toHaveBeenCalledOnce();
    expect(lifecycle.stopApp).not.toHaveBeenCalled();
  });

  it('needs the signature of its own admin server', async () => {
    const id = randomUUID();
    for (const body of [
      { action: 'command', command: 'app', payload: { id, command: { action: 'start', urn } } },
      { action: 'command', command: 'app-results', payload: { ids: [id] } },
    ])
      await expect(peer.peer({}, body)).rejects.toThrow('Invalid cluster signature.');
    await member.leave();
    await expect(send('app', { id, command: { action: 'start', urn } })).rejects.toThrow('Invalid cluster signature.');
    expect(lifecycle.startApp).not.toHaveBeenCalled();
  });

  it.each([
    { command: { action: 'start', urn } },
    { id: 'x', command: { action: 'start', urn } },
    { id: randomUUID(), command: { action: 'start', urn }, extra: true },
    { id: randomUUID(), command: { action: 'start', urn, skipPull: true } },
    { id: randomUUID(), command: { action: 'start', urn: '../../etc:store' } },
    { id: randomUUID(), command: { action: 'start', urn: `${'x'.repeat(300)}:store` } },
    { id: randomUUID(), command: { action: 'start' } },
    { id: randomUUID(), command: { action: 'start', urn, form: {} } },
    { id: randomUUID(), command: { action: 'uninstall', urn } },
    { id: randomUUID(), command: { action: 'uninstall', urn, removeBackups: 'false' } },
    { id: randomUUID(), command: { action: 'start', urn, removeBackups: true } },
    { id: randomUUID(), command: { action: 'install', urn } },
    { id: randomUUID(), command: { action: 'install', urn, form: 'x' } },
    { id: randomUUID(), command: { action: 'install', urn, form: {}, skipRun: true } },
    { id: randomUUID(), command: { action: 'reset', urn } },
    { id: randomUUID(), command: 'start' },
  ])('refuses the malformed command %j', async (payload) => {
    await expect(send('app', payload)).rejects.toThrow(/Check the app command|Unsupported cluster command/);
    expect(lifecycle.startApp).not.toHaveBeenCalled();
    expect(lifecycle.uninstallApp).not.toHaveBeenCalled();
  });

  it.each([{}, { ids: [] }, { ids: ['x'] }, { ids: Array.from({ length: 51 }, () => randomUUID()) }, { ids: [randomUUID()], more: 1 }])(
    'refuses a malformed question %#',
    async (payload) => {
      await expect(send('app-results', payload)).rejects.toThrow('Check the requested results.');
    },
  );

  it('changes nothing when the request cannot be written down', async () => {
    await fs.mkdir(path.join(roots[1] as string, 'state', 'cluster-app-requests.json'));
    await expect(send('app', { id: randomUUID(), command: { action: 'start', urn } })).rejects.toThrow('could not save the request');
    expect(lifecycle.startApp).not.toHaveBeenCalled();
  });

  it('is not controlled by its own browser through these commands', async () => {
    await expect(peer.command('other', 'app', {})).rejects.toThrow('Use the admin server');
    await expect(service.command(memberId, 'app-results', { ids: [randomUUID()] })).rejects.toThrow('Unsupported');
    await expect(service.command((await admin.read()).id, 'app', {})).rejects.toThrow('Unsupported');
  });
});
