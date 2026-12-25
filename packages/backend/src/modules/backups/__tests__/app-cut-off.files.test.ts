import { createHash, randomUUID } from 'node:crypto';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ModuleRef } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mock } from 'vitest-mock-extended';
import { ArchiveService } from '@/core/archive/archive.service';
import { ConfigurationService } from '@/core/config/configuration.service';
import { FilesystemService } from '@/core/filesystem/filesystem.service';
import { LoggerService } from '@/core/logger/logger.service';
import { SSEService } from '@/core/sse/sse.service';
import { AppLifecycleCommandFactory } from '@/modules/app-lifecycle/app-lifecycle-command.factory';
import { AppLifecycleService } from '@/modules/app-lifecycle/app-lifecycle.service';
import { captureStoppedAppBackup } from '@/modules/app-lifecycle/commands/capture-stopped-app-backup';
import { StartAppCommand, StopAppCommand } from '@/modules/app-lifecycle/commands/power-app-commands';
import { requestInputHash } from '@/modules/app-lifecycle/commands/update-app-command';
import { AppStateHandler } from '@/modules/app-lifecycle/handlers/app-state.handler';
import { AppJobService, type JobEvent } from '@/modules/app-lifecycle/services/app-job.service';
import { AppJobStore } from '@/modules/app-lifecycle/services/app-job.store';
import { StatusManagerService } from '@/modules/app-lifecycle/services/status-manager.service';
import { AppFilesManager } from '@/modules/apps/app-files-manager';
import { AppsRepository } from '@/modules/apps/apps.repository';
import { AppsService } from '@/modules/apps/apps.service';
import { BackupManager } from '@/modules/backups/backup.manager';
import { AppUpdateStage } from '@/modules/docker/app-update-stage';
import { DockerService } from '@/modules/docker/docker.service';
import { DOCKERODE } from '@/modules/docker/docker.module';
import { AppEventsQueue, appEventSchema } from '@/modules/queue/entities/app-events';
import { TasksService } from '@/modules/tasks/tasks.service';
import { createMockApp } from '@/tests/helpers/app-mocks';
import { AsyncMutex } from '@/utils/mutex/async-mutex';
import { APP_ASYNC_MUTEX } from '@/utils/mutex/mutex.module';

type Version = 'old' | 'new';
type Phase = 'staged' | 'target-ready' | 'switching' | 'prepared' | 'activation-attempted' | 'committing' | 'rolling-back';
const urn = 'demo:store' as JobEvent['appUrn'];
const image = { old: `sha256:${'1'.repeat(64)}`, new: `sha256:${'2'.repeat(64)}` };
const id = { old: 'a'.repeat(64), new: 'c'.repeat(64) };

let root: string;
const limits = { maxBackups: 1 };
let app: ReturnType<typeof createMockApp>;
let ledger: { baselined: boolean; migrationIds: string[] };
let containers: { version: Version; running: boolean; healthy: boolean; stage: string }[];
let world: Awaited<ReturnType<typeof boot>>;
let start: ReturnType<typeof vi.spyOn>;
const at = (...names: string[]) => path.join(root, ...names);
const live = () => at('apps/store/demo');
const data = () => at('app-data/store/demo');
const pins = () => at('state/time-machine/image-pins');
const read = (...names: string[]) => fs.readFile(at(...names), 'utf8');
const version = async () => JSON.parse(await read('apps/store/demo/config.json')).tipi_version as number;
const isGuarded = () => fs.readdir(pins()).then((names) => names.some((name) => name.endsWith('.update.json')));
const leftovers = async () =>
  [...(await fs.readdir(at('apps/store'))), ...(await fs.readdir(pins()).catch(() => []))].filter((name) => name.includes('update'));
const input = (requestId: string) => ({ directory: pins(), appUrn: urn, metadata: live(), env: path.join(data(), 'app.env'), requestId });

async function writeApp(directory: string, tipi: number, migrationIds: string[] = []) {
  await fs.mkdir(directory, { recursive: true });
  const info = {
    id: 'demo',
    name: 'Demo',
    available: true,
    short_desc: 'Demo',
    author: 'Tester',
    source: 'https://example.test',
    categories: ['utilities'],
  };
  await fs.writeFile(path.join(directory, 'config.json'), JSON.stringify({ ...info, form_fields: [], tipi_version: tipi, migrationIds }));
  await fs.writeFile(path.join(directory, 'docker-compose.yml'), 'services: {}');
}

const inspect = (one: (typeof containers)[number]) => ({
  Id: id[one.version],
  Image: image[one.version],
  Config: {
    Labels: {
      'com.docker.compose.project': 'demo_store',
      'com.docker.compose.service': 'web',
      'runtipi.managed': 'true',
      'runtipi.appurn': urn,
      ...(one.stage && { 'io.orbis.app-update.stage': one.stage }),
    },
  },
  State: {
    Running: one.running,
    Paused: false,
    Restarting: false,
    Dead: false,
    Pid: one.running ? 42 : 0,
    ...(one.version === 'new' && { Health: { Status: one.healthy ? 'healthy' : 'unhealthy' } }),
  },
});
const engine = {
  listContainers: async () =>
    containers.map((one) => ({ Id: id[one.version], State: one.running ? 'running' : 'exited', Labels: inspect(one).Config.Labels })),
  listVolumes: vi.fn(async () => ({ Volumes: [] as unknown[] })),
  getContainer: (wanted: string) => ({
    inspect: async () => inspect(containers.find((one) => id[one.version] === wanted) as never),
    stop: async () => {
      for (const one of containers) if (id[one.version] === wanted) one.running = false;
    },
  }),
  modem: {
    dial: (options: { path: string }, reply: (error: unknown, value?: unknown) => void) => {
      if (options.path === '/containers/json?')
        return reply(
          null,
          containers.map((one) => ({ Id: id[one.version] })),
        );
      const one = containers.find((value) => options.path === `/containers/${id[value.version]}/json`);
      return one ? reply(null, inspect(one)) : reply({ statusCode: 404 });
    },
  },
};

/** A new process on the files that the one before left. */
async function boot() {
  const logger = mock<LoggerService>();
  const config = mock<ConfigurationService>();
  config.get.calledWith('directories').mockReturnValue({ dataDir: root } as never);
  config.get.calledWith('userSettings').mockReturnValue(limits as never);
  const repository = mock<AppsRepository>();
  repository.getApps.mockImplementation(async () => [app]);
  repository.getAppByUrn.mockImplementation(async () => app);
  repository.getMigrationLedger.mockImplementation(async () => ledger);
  repository.updateAppById.mockImplementation(async (_id, change) => {
    app = { ...app, ...change };
    return app;
  });
  repository.replaceMigrationLedger.mockImplementation(async (_id, next, change) => {
    ledger = next;
    app = { ...app, ...change };
    return app;
  });
  const filesystem = new FilesystemService(logger);
  vi.spyOn(filesystem, 'getSafeFilePath').mockImplementation((value) => path.resolve(value));
  vi.spyOn(filesystem, 'createTempDirectory').mockImplementation((prefix) => fs.mkdtemp(at(path.basename(prefix))));
  const files = mock<AppFilesManager>();
  files.getAppPaths.mockImplementation(() => ({ appDataDir: data(), appInstalledDir: live() }) as never);
  const config_ = (directory: string) => fs.readFile(path.join(directory, 'config.json'), 'utf8').then(JSON.parse);
  files.getInstalledAppInfo.mockImplementation(async (_urn, directory) => config_(directory ?? live()).catch(() => null));
  files.getAppMigrationIds.mockImplementation(async () => (await config_(live())).migrationIds);
  const docker = new DockerService(logger, config, files, mock<AppsService>());
  vi.spyOn(docker, 'composeApp').mockImplementation(async (_urn, command) => {
    if (command === 'start') for (const one of containers) one.running = true;
    return { success: true, stdout: '', stderr: '' };
  });
  vi.spyOn(docker, 'prepareResumedAppUpdate').mockRejectedValue(new Error('The saved images are gone'));
  const tasks = new TasksService(config, logger);
  const jobs = new AppJobService(config, repository, tasks);
  const backups = new BackupManager(new ArchiveService(logger), logger, config, filesystem, files, repository);
  const queue = mock<AppEventsQueue>();
  queue.unfinishedRequests.mockResolvedValue(new Set());
  const status = new StatusManagerService(repository, mock<SSEService>(), logger);
  const module = await Test.createTestingModule({
    providers: [
      AppLifecycleService,
      AppLifecycleCommandFactory,
      { provide: AppStateHandler, useValue: new AppStateHandler(repository, queue, status) },
      { provide: AppJobService, useValue: jobs },
      { provide: ConfigurationService, useValue: config },
      { provide: TasksService, useValue: tasks },
      { provide: AppsRepository, useValue: repository },
      { provide: AppFilesManager, useValue: files },
      { provide: BackupManager, useValue: backups },
      { provide: LoggerService, useValue: logger },
      { provide: DockerService, useValue: docker },
      { provide: DOCKERODE, useValue: engine },
      { provide: AppEventsQueue, useValue: queue },
      { provide: APP_ASYNC_MUTEX, useValue: new AsyncMutex() },
    ],
  })
    .useMocker(() => mock())
    .compile();
  const service = module.get(AppLifecycleService);
  return {
    module: module.get(ModuleRef),
    service,
    tasks,
    jobs,
    backups,
    docker,
    queue,
    repository,
    settle: () => Reflect.get(service, 'settleApps').call(service) as Promise<boolean>,
  };
}

const event = (command: 'backup' | 'update'): JobEvent =>
  appEventSchema.assert({
    command,
    appUrn: urn,
    form: { VALUE: 'kept' },
    requestId: randomUUID(),
    jobVersion: 1,
    ...(command === 'update' ? { performBackup: false } : {}),
  }) as JobEvent;

async function begin(job: JobEvent) {
  await world.jobs.admit(job, app);
  app = { ...app, status: job.command === 'backup' ? 'backing_up' : 'updating' };
  await world.jobs.begin(job, false);
  await world.tasks.start(job);
}

type Cut = { migrates?: boolean; stopped?: boolean; backup?: boolean; moves?: number };
/** Does an update up to there, and then the power goes out. */
async function cutAt(phase: Phase, { migrates, stopped, backup, moves }: Cut = {}) {
  if (stopped) {
    app = { ...app, status: 'stopped' };
    for (const one of containers) one.running = false;
  }
  const job = event('update');
  await begin(job);
  const stage = await AppUpdateStage.create(input(job.requestId));
  try {
    if (phase === 'staged') return job;
    const migrationIds = migrates ? ['001-new'] : [];
    await writeApp(stage.targetDirectory, 2, migrationIds);
    await stage.stageTarget('services: {}', 'VERSION=new');
    await stage.recordPulledImages({ activationSha256: 'f'.repeat(64), imageIds: { web: image.new } });
    for (const one of containers) one.running = false;
    if (backup) await captureStoppedAppBackup(world.module, urn, { stage });
    await stage.recordContext({
      appId: app.id,
      appCreatedAt: app.createdAt,
      fromVersion: 1,
      toVersion: 2,
      requestInputSha256: requestInputHash(job.form),
      authoritySha256: 'e'.repeat(64),
      previousLedger: ledger,
      targetMigrationIds: migrationIds,
      updateStatus: stopped ? 'stopped' : 'running',
      originalContainers: [{ id: id.old, imageId: image.old, service: 'web', running: !stopped, paused: false, restarting: false }],
    });
    if (phase === 'target-ready') return job;
    if (migrates) await Reflect.get(stage, 'save').call(stage, { migrationPreparation: { phase: 'ready', operationSha256: 'd'.repeat(64) } });
    if (phase === 'switching') {
      const rename = fs.rename.bind(fs);
      let left = moves ?? 0;
      vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
        if ([String(from), String(to)].some((one) => [live(), input('').env].includes(one)) && left-- <= 0) throw new Error('Power cut');
        return rename(from, to);
      });
      await expect(stage.publishTarget()).rejects.toThrow();
      vi.mocked(fs.rename).mockRestore();
      return job;
    }
    await stage.publishTarget();
    if (phase === 'prepared') return job;
    if (phase === 'rolling-back') {
      const rename = fs.rename.bind(fs);
      vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
        if (String(to) === live()) throw new Error('Power cut');
        return rename(from, to);
      });
      await expect(stage.restoreMetadata()).rejects.toThrow();
      vi.mocked(fs.rename).mockRestore();
      return job;
    }
    if (!stopped) await stage.activationAttempted();
    if (phase === 'committing')
      await expect(
        stage.commit(async () => {
          throw new Error('Power cut');
        }),
      ).rejects.toThrow();
    containers = [{ version: 'new', running: !stopped, healthy: true, stage: stage.id }];
    return job;
  } finally {
    await stage.close();
    world = await boot();
  }
}

const deliverAgain = async (job: JobEvent) => {
  const reply = vi.fn(async (_result: unknown) => undefined);
  await world.service.invokeCommand(job, reply, { redelivered: true });
  return reply.mock.lastCall?.[0];
};
const task = async (job: JobEvent) => (await world.tasks.read()).tasks.find((one) => one.id === job.requestId);
const record = (job: JobEvent) => new AppJobStore(root).read(job.requestId);
const choose = async (job: JobEvent | null, choice: 'back' | 'keep') => {
  await world.service.finishUpdate(urn, choice, job?.requestId ?? null);
  await vi.waitFor(() => expect(Reflect.get(world.service, 'publishing').size).toBe(0), 20_000);
};

async function expectFree(status: 'running' | 'stopped' = 'running') {
  expect(app.status).toBe(status);
  expect(await world.jobs.hasUnsettledJob(urn)).toBe(false);
  expect(await leftovers()).toEqual([]);
  expect(await world.service.unfinishedUpdate(urn)).toBeNull();
}
async function expectBefore(job: JobEvent, status?: 'running' | 'stopped') {
  await expectFree(status);
  expect([await version(), app.version]).toEqual([1, 1]);
  expect(await read('app-data/store/demo/app.env')).toBe('VERSION=old');
  expect((await record(job))?.state).toBe('failed');
  expect(await task(job)).toMatchObject({ status: 'failed', error: expect.stringContaining('on the version from before') });
}

beforeEach(async () => {
  limits.maxBackups = 1;
  root = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'cut-'));
  app = createMockApp({ id: 7, createdAt: 123, appName: 'demo', appStoreSlug: 'store', version: 1, status: 'running', config: { VALUE: 'kept' } });
  ledger = { baselined: true, migrationIds: [] };
  containers = [{ version: 'old', running: true, healthy: true, stage: '' }];
  await writeApp(live(), 1);
  await fs.mkdir(data(), { recursive: true });
  await fs.writeFile(path.join(data(), 'app.env'), 'VERSION=old', { mode: 0o600 });
  await fs.writeFile(path.join(data(), 'record'), 'before');
  world = await boot();
  start = vi.spyOn(StartAppCommand.prototype, 'execute').mockImplementation(async () => {
    containers = [{ version: (await version()) === 1 ? 'old' : 'new', running: true, healthy: true, stage: '' }];
    return { success: true, message: 'started' };
  });
});
afterEach(async () => {
  vi.restoreAllMocks();
  await fs.rm(root, { recursive: true, force: true });
});

describe('an update that was cut off', () => {
  it.each([
    ['staged', {}],
    ['target-ready', {}],
    ['switching', { moves: 0 }],
    ['switching', { moves: 1 }],
    ['switching', { moves: 2 }],
    ['prepared', {}],
    ['rolling-back', {}],
  ] as [Phase, Cut][])('goes back by itself when it was cut at %s %j', async (phase, cut) => {
    const job = await cutAt(phase, cut);
    expect(await deliverAgain(job)).toMatchObject({ success: false, statePreserved: true, updateStatus: 'running' });
    await expectBefore(job);
    expect(containers).toMatchObject([{ version: 'old', running: true }]);
    expect(start).not.toHaveBeenCalled();
    expect(await deliverAgain(job)).toMatchObject({ success: false });
    await expectBefore(job);
  });

  it.each(['target-ready', 'prepared'] as const)('keeps a stopped app stopped when it goes back from %s', async (phase) => {
    const job = await cutAt(phase, { stopped: true });
    await deliverAgain(job);
    await expectBefore(job, 'stopped');
  });

  it.each(['before the backup has its name', 'after it', 'while old ones are removed'])(
    'keeps one backup of its own after a cut %s',
    async (when) => {
      limits.maxBackups = 2;
      await world.backups.backupApp(urn);
      const older = (await world.backups.listBackupsByAppId(urn)).map(({ id }) => id);
      const job = event('update');
      await begin(job);
      const stage = await AppUpdateStage.create(input(job.requestId));
      try {
        const cut = () => Promise.reject(new Error('Power cut'));
        const rename = fs.rename.bind(fs);
        if (when.startsWith('before'))
          vi.spyOn(fsSync.promises, 'rename').mockImplementation((from, to) => (String(from).endsWith('.partial') ? cut() : rename(from, to)));
        else vi.spyOn(world.backups, when.startsWith('after') ? 'cleanupOldBackups' : 'deleteBackup').mockImplementation(cut);
        if (when.startsWith('while')) limits.maxBackups = 1;
        await expect(captureStoppedAppBackup(world.module, urn, { stage })).rejects.toThrow('Power cut');
        vi.restoreAllMocks();
        world = await boot();
        const made = (await world.backups.listBackupsByAppId(urn)).map(({ id }) => id).filter((name) => !older.includes(name));
        for (let again = 0; again < 2; again++) await captureStoppedAppBackup(world.module, urn, { stage });
        const left = (await world.backups.listBackupsByAppId(urn)).map(({ id }) => id);
        expect(left).toHaveLength(limits.maxBackups);
        expect(left).toContain(await stage.readBackup());
        if (limits.maxBackups === 2) expect(left).toContain(older[0]);
        if (made.length) expect(made).toEqual([await stage.readBackup()]);
      } finally {
        await stage.close();
      }
    },
  );

  it('is settled even if the queue lost it', async () => {
    const job = await cutAt('prepared');
    expect(await world.settle()).toBe(true);
    await expectBefore(job);
    expect(await world.settle()).toBe(false);
  });

  it('is left to its worker while the queue still has it', async () => {
    const job = await cutAt('prepared');
    world.queue.unfinishedRequests.mockResolvedValue(new Set([job.requestId]));
    expect(await world.settle()).toBe(false);
    expect((await record(job))?.state).toBe('running');
    expect(await version()).toBe(2);
  });

  it('goes back if the target never started', async () => {
    const job = await cutAt('activation-attempted');
    containers = [{ version: 'old', running: false, healthy: true, stage: '' }];
    await deliverAgain(job);
    await expectBefore(job);
  });

  it.each(['activation-attempted', 'committing'] as const)('stays on the new version if that runs well after a cut at %s', async (phase) => {
    const job = await cutAt(phase);
    expect(await deliverAgain(job)).toMatchObject({ success: true, updateStatus: 'running' });
    await expectFree();
    expect([await version(), app.version]).toEqual([2, 2]);
    expect(await read('app-data/store/demo/app.env')).toBe('VERSION=new');
    expect((await task(job))?.status).toBe('succeeded');
    expect((await record(job))?.state).toBe('succeeded');
  });

  it('waits for a new version that becomes healthy later', async () => {
    const job = await cutAt('activation-attempted');
    for (const one of containers) one.healthy = false;
    await deliverAgain(job);
    expect((await task(job))?.status).toBe('interrupted');
    expect(app.status).toBe('running');
    expect(await world.settle()).toBe(true);
    for (const one of containers) one.healthy = true;
    await world.settle();
    await expectFree();
    expect((await task(job))?.status).toBe('succeeded');
  });

  it('is not repeated if it had finished and only its outcome was lost', async () => {
    const job = event('update');
    await begin(job);
    await writeApp(live(), 2);
    app = { ...app, version: 2 };
    world = await boot();
    await deliverAgain(job);
    await expectFree();
    expect((await task(job))?.status).toBe('succeeded');
  });

  it('is settled after a cut in the middle of settling it', async () => {
    const job = await cutAt('prepared');
    const failing = vi.spyOn(world.docker, 'discardFailedAppUpdate').mockRejectedValue(new Error('Power cut'));
    await deliverAgain(job);
    expect(failing).toHaveBeenCalled();
    expect(await version()).toBe(1);
    world = await boot();
    await world.settle();
    await expectBefore(job);
  });
});

describe('the reason why the new version did not start', () => {
  const REASON = 'Port 8123 is already in use. The new version did not start properly.';
  const refuse = () =>
    vi.spyOn(world.docker, 'prepareResumedAppUpdate').mockResolvedValue({
      isCurrent: async () => true,
      activate: async () => Promise.reject(new Error('Port 8123 is already in use.')),
      release: async () => undefined,
    } as never);

  it('stays visible while the user has to choose, also after a restart', async () => {
    const job = await cutAt('activation-attempted');
    for (const one of containers) one.healthy = false;
    refuse();
    await deliverAgain(job);
    for (const restart of [false, true]) {
      if (restart) world = await boot();
      await world.settle();
      expect(await task(job)).toMatchObject({ status: 'interrupted', error: `${REASON} Choose how to go on.` });
      expect((await world.service.unfinishedUpdate(urn))?.error).toBe(REASON);
    }
  });

  it.each(['prepared', 'activation-attempted'] as const)('is told once the app went back from %s', async (phase) => {
    const job = await cutAt(phase, { backup: true });
    for (const one of containers) one.running = false;
    refuse();
    await deliverAgain(job);
    await expectBefore(job);
    expect((await task(job))?.error).toMatch(new RegExp(`^${REASON}`));
  });
});

describe('an update whose new version does not run', () => {
  const crashed = async (cut: Cut = { backup: true }) => {
    const job = await cutAt('activation-attempted', cut);
    for (const one of containers) Object.assign(one, { running: false, healthy: false });
    await fs.writeFile(path.join(data(), 'record'), 'written by the new version');
    return job;
  };

  it.each([false, true])('goes back with the data from before (converted: %s)', async (migrates) => {
    const job = await crashed({ backup: true, migrates });
    expect(await deliverAgain(job)).toMatchObject({ success: false, statePreserved: true, updateStatus: 'running' });
    await expectBefore(job);
    expect((await task(job))?.error).toMatch(/^The update was cut off.*saved as a backup/);
    expect(await read('app-data/store/demo/record')).toBe('before');
    expect(ledger.migrationIds).toEqual([]);
    expect(await world.backups.listBackupsByAppId(urn)).toHaveLength(2);
  });

  it.each(['no backup', 'volumes', 'only unhealthy', 'stopped by the user'])('is left to the user with %s', async (why) => {
    const job = await crashed({ backup: why !== 'no backup' });
    if (why === 'volumes') engine.listVolumes.mockResolvedValue({ Volumes: [{}] });
    if (why === 'only unhealthy') for (const one of containers) Object.assign(one, { running: true, healthy: false });
    if (why === 'stopped by the user') await world.jobs.rememberStopped(urn);
    await deliverAgain(job).finally(() => engine.listVolumes.mockResolvedValue({ Volumes: [] }));
    expect(await task(job)).toMatchObject({ status: 'interrupted', error: expect.stringContaining('Choose how to go on') });
    expect(await version()).toBe(2);
    expect(await read('app-data/store/demo/record')).toBe('written by the new version');
  });

  it('is not taken back later, when the app may have been in use', async () => {
    const job = await crashed();
    await world.settle();
    expect((await task(job))?.status).toBe('interrupted');
    expect(await version()).toBe(2);
  });

  it.each(['backupApp', 'restoreApp'] as const)('asks and says why if %s fails, without trying again by itself', async (step) => {
    const job = await crashed();
    const failing = vi.spyOn(world.backups, step).mockRejectedValue(new Error('No space left on the disk'));
    await deliverAgain(job);
    await world.settle();
    expect(failing).toHaveBeenCalledOnce();
    expect(await task(job)).toMatchObject({ status: 'interrupted', error: expect.stringContaining('No space left on the disk') });
    expect(await version()).toBe(2);
    failing.mockRestore();
    await choose(job, 'back');
    await expectBefore(job);
  });

  it.each(['backupApp', 'restoreApp', 'discard'] as const)('goes back after a cut at %s', async (step) => {
    const job = await crashed();
    const cut = () => new Promise<never>(() => undefined);
    const spy =
      step === 'discard'
        ? vi.spyOn(world.docker, 'discardFailedAppUpdate').mockImplementation(cut)
        : vi.spyOn(world.backups, step).mockImplementation(cut);
    void deliverAgain(job);
    await vi.waitFor(() => expect(spy).toHaveBeenCalled(), 20_000);
    world = await boot();
    await deliverAgain(job);
    await expectBefore(job);
    expect(await read('app-data/store/demo/record')).toBe('before');
  });
});

describe('an update that Orbis cannot decide', () => {
  const undecided = async (cut: Cut = {}) => {
    const job = await cutAt('activation-attempted', cut);
    for (const one of containers) one.healthy = false;
    await fs.writeFile(path.join(data(), 'record'), 'written by the new version');
    await deliverAgain(job);
    expect((await task(job))?.status).toBe('interrupted');
    return job;
  };

  it('offers both ways, and goes back with the data from before', async () => {
    const job = await undecided({ backup: true });
    expect(await world.service.unfinishedUpdate(urn)).toEqual({
      requestId: job.requestId,
      error: 'The update was cut off, and Orbis could not continue it.',
      back: { withData: true, keepsVolumes: false },
    });
    await choose(job, 'back');
    await expectBefore(job);
    expect(await read('app-data/store/demo/record')).toBe('before');
    expect(start).toHaveBeenCalledOnce();
    // The state that the new version left can still be restored.
    const saved = await world.backups.listBackupsByAppId(urn);
    expect(saved).toHaveLength(2);
  });

  it('says so as well if the queue lost it', async () => {
    const job = await cutAt('activation-attempted');
    for (const one of containers) one.healthy = false;
    await world.settle();
    expect(await task(job)).toMatchObject({ status: 'interrupted', error: expect.stringContaining('Choose how to go on') });
    expect((await world.service.unfinishedUpdate(urn))?.error).toBeUndefined();
  });

  it('starts the app again if the backup cannot be restored', async () => {
    const job = await undecided({ backup: true });
    vi.spyOn(world.backups, 'restoreApp').mockRejectedValue(new Error('The archive is damaged'));
    await choose(job, 'back');
    expect((await world.service.unfinishedUpdate(urn))?.error).toMatch(/left as it was: The archive is damaged/);
    expect([await version(), app.status]).toEqual([2, 'running']);
    expect(await read('app-data/store/demo/record')).toBe('written by the new version');
    expect(containers).toMatchObject([{ running: true }]);
  });

  it('keeps what is there', async () => {
    const job = await undecided({ backup: true });
    await choose(job, 'keep');
    await expectFree();
    expect([await version(), app.version]).toEqual([2, 2]);
    expect(await read('app-data/store/demo/record')).toBe('written by the new version');
    expect((await task(job))?.status).toBe('succeeded');
  });

  it('tells that only the files go back without a backup', async () => {
    const job = await undecided();
    engine.listVolumes.mockResolvedValueOnce({ Volumes: [{}] });
    expect((await world.service.unfinishedUpdate(urn))?.back).toEqual({ withData: false, keepsVolumes: true });
    await choose(job, 'back');
    await expectBefore(job);
    expect(await read('app-data/store/demo/record')).toBe('written by the new version');
  });

  it('does not offer to go back when the data was converted and there is no backup', async () => {
    const job = await undecided({ migrates: true });
    expect((await world.service.unfinishedUpdate(urn))?.back).toBeNull();
    await choose(job, 'back');
    expect(await task(job)).toMatchObject({ status: 'interrupted', error: expect.stringContaining('no backup') });
    expect(containers).toMatchObject([{ version: 'new', running: true }]);
    await choose(job, 'keep');
    await expectFree();
    expect(ledger.migrationIds).toEqual(['001-new']);
  });

  it('goes back from converted data with the backup, and its history as well', async () => {
    const job = await undecided({ migrates: true, backup: true });
    await choose(job, 'back');
    await expectBefore(job);
    expect(ledger.migrationIds).toEqual([]);
    expect(await read('app-data/store/demo/record')).toBe('before');
  });

  it('changes nothing if the present state cannot be saved', async () => {
    const job = await undecided({ backup: true });
    vi.spyOn(world.backups, 'backupApp').mockRejectedValue(new Error('No space left on the disk'));
    await choose(job, 'back');
    expect(await task(job)).toMatchObject({ status: 'interrupted', error: expect.stringContaining('No space left on the disk') });
    expect(await version()).toBe(2);
    expect(await read('app-data/store/demo/record')).toBe('written by the new version');
    expect(app.status).toBe('running');
    expect((await world.service.unfinishedUpdate(urn))?.back?.withData).toBe(true);
  });

  it.each(['backupApp', 'restoreApp', 'discard', 'keep'] as const)('can choose again after a cut at %s', async (step) => {
    const job = await undecided({ backup: true });
    const cut = () => Promise.reject(new Error('Power cut'));
    if (step === 'discard' || step === 'keep') vi.spyOn(world.docker, 'discardFailedAppUpdate').mockImplementation(cut);
    else vi.spyOn(world.backups, step).mockImplementation(cut);
    await choose(job, step === 'keep' ? 'keep' : 'back');
    world = await boot();
    await world.settle();
    if (step === 'discard') return expectBefore(job);
    if (await isGuarded()) await choose(job, 'back');
    await expectBefore(job);
    expect(await read('app-data/store/demo/record')).toBe('before');
  });

  it.each(['journal', 'guard', 'record'] as const)('still gives a way out with an unreadable %s', async (part) => {
    const job = await undecided({ backup: true });
    const names = await fs.readdir(pins());
    if (part === 'journal') await fs.writeFile(path.join(pins(), names.find((name) => /^update-/.test(name)) as string, 'journal.json'), '{');
    if (part === 'guard') await fs.writeFile(path.join(pins(), names.find((name) => name.endsWith('.update.json')) as string), '{');
    const pointer = `app-${createHash('sha256').update(urn).digest('hex')}.json`;
    if (part === 'record') await fs.writeFile(at('state/orbis-app-jobs', pointer), '{');
    world = await boot();
    await world.settle();
    const offered = await world.service.unfinishedUpdate(urn);
    expect(offered?.back?.withData).toBe(true);
    await choose(offered?.requestId ? job : null, 'back');
    await expectFree();
    expect([await version(), await read('app-data/store/demo/record')]).toEqual([1, 'before']);
  });

  it('refuses a choice for something that was settled meanwhile', async () => {
    const job = await undecided({ backup: true });
    await choose(job, 'keep');
    await expect(world.service.finishUpdate(urn, 'back', job.requestId)).rejects.toThrow('settled in the meantime');
    expect(await version()).toBe(2);
  });

  it('can be stopped, and stays stopped after the choice', async () => {
    const job = await undecided();
    const stop = vi.spyOn(StopAppCommand.prototype, 'execute');
    const reply = vi.fn(async (_result: unknown) => undefined);
    await world.service.invokeCommand({ command: 'stop', appUrn: urn, requestId: randomUUID(), form: {} }, reply);
    expect(reply.mock.lastCall?.[0]).toMatchObject({ success: true });
    expect(stop).not.toHaveBeenCalled();
    expect(containers).toMatchObject([{ running: false }]);
    app = { ...app, status: 'stopped' };
    await choose(job, 'keep');
    await expectFree('stopped');
    expect(start).not.toHaveBeenCalled();
  });

  it('leaves other actions waiting, and says so', async () => {
    await undecided();
    await expect(world.service.startApp({ appUrn: urn })).rejects.toThrow('Open the app to see how it goes on');
  });
});

describe('a backup that was cut off', () => {
  it.each(['running', 'stopped'] as const)('leaves a %s app as it was', async (status) => {
    app = { ...app, status };
    const job = event('backup');
    await begin(job);
    for (const one of containers) one.running = false;
    world = await boot();
    expect(await deliverAgain(job)).toMatchObject({ success: false, statePreserved: true });
    await expectFree(status);
    expect(containers).toMatchObject([{ running: status === 'running' }]);
    expect(await task(job)).toMatchObject({ status: 'failed', error: expect.stringMatching(/cut off.*The app and its data were not changed/) });
    await expect(world.jobs.admit(event('backup'), app)).resolves.toBeUndefined();
  });

  it('frees the app even if it does not start, and says why', async () => {
    const job = event('backup');
    await begin(job);
    for (const one of containers) one.running = false;
    world = await boot();
    vi.mocked(world.docker.composeApp).mockRejectedValue(new Error('no such container'));
    start.mockResolvedValue({ success: false, message: 'Port 80 is in use.' });
    await world.settle();
    await expectFree('stopped');
    expect((await task(job))?.error).toContain('Port 80 is in use.');
  });
});

it('leaves an unfinished first install to its own recovery', async () => {
  const stage = await AppUpdateStage.create(input(randomUUID())).catch(() => null);
  const job = await task({ requestId: 'none' } as JobEvent);
  expect(job).toBeUndefined();
  await stage?.close();
  vi.spyOn(AppUpdateStage, 'peek').mockResolvedValue({ freshPreparation: {} } as never);
  expect(await world.settle()).toBe(false);
  expect(await isGuarded()).toBe(true);
});
