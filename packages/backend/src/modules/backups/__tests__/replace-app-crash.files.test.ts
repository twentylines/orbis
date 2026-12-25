import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { ArchiveService } from '@/core/archive/archive.service';
import type { ConfigurationService } from '@/core/config/configuration.service';
import { FilesystemService } from '@/core/filesystem/filesystem.service';
import { LoggerService } from '@/core/logger/logger.service';
import type { SSEService } from '@/core/sse/sse.service';
import { AppLifecycleCommandFactory } from '@/modules/app-lifecycle/app-lifecycle-command.factory';
import { AppLifecycleService } from '@/modules/app-lifecycle/app-lifecycle.service';
import { AppLifecycleCommand } from '@/modules/app-lifecycle/commands/command';
import type { InstallAppHandler } from '@/modules/app-lifecycle/handlers/install-app.handler';
import type { AppJobService } from '@/modules/app-lifecycle/services/app-job.service';
import { StatusManagerService } from '@/modules/app-lifecycle/services/status-manager.service';
import { AppFilesManager } from '@/modules/apps/app-files-manager';
import { AppHelpers } from '@/modules/apps/app.helpers';
import { AppsRepository } from '@/modules/apps/apps.repository';
import { BackupManager } from '@/modules/backups/backup.manager';
import { DockerService } from '@/modules/docker/docker.service';
import { EnvUtils } from '@/modules/env/env.utils';
import { MarketplaceService } from '@/modules/marketplace/marketplace.service';
import { type AppEvent, appEventResultSchema, appEventSchema, AppEventsQueue } from '@/modules/queue/entities/app-events';
import type { ConsumerHandler, PgQueueConnection } from '@/modules/queue/pg-queue';
import { Queue } from '@/modules/queue/queue.entity';
import { TasksService } from '@/modules/tasks/tasks.service';
import { createMockApp } from '@/tests/helpers/app-mocks';
import { AsyncMutex } from '@/utils/mutex/async-mutex';
import type { ModuleRef } from '@nestjs/core';
import type { AppUrn } from '@runtipi/common/types';
import type Dockerode from 'dockerode';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mock } from 'vitest-mock-extended';

type Fault = { step: number; how: 'killed' | 'refused' | 'answer lost' };
/** One Orbis. Whatever it still tries after it was killed never happens. */
type Life = { fault?: Fault; steps: string[]; dead: boolean; died: ReturnType<typeof Promise.withResolvers<void>> };

const urn = 'demo:store' as AppUrn;
const changing = ['rename', 'rm', 'mkdir', 'writeFile', 'unlink', 'rmdir', 'link', 'cp'] as const;
const life = new AsyncLocalStorage<Life>();
const never = new Promise<never>(() => undefined);

async function step<T>(name: string, work: () => T | Promise<T>): Promise<T> {
  const current = life.getStore();
  if (!current) return work();
  if (current.dead) return never;
  const due = current.steps.push(name) === current.fault?.step ? current.fault.how : undefined;
  if (due === 'refused') throw new Error(`Injected failure of ${name}`);
  const result = await work();
  if (current.dead) return never;
  if (due === 'answer lost') throw new Error(`Injected failure of ${name}`);
  if (due === 'killed') {
    current.dead = true;
    current.died.resolve();
    return never;
  }
  return result;
}

let root: string;
let temporary: string | undefined;
let app: ReturnType<typeof createMockApp>;
let job: { event: AppEvent; attempts: number; checkpoint?: unknown; result?: { success: boolean; message: string } };
let containers: Map<string, string>;
let volumes: Map<string, string>;

const file = (...names: string[]) => path.join(root, ...names);
const directories = () => ({
  data: file('app-data', 'store', 'demo'),
  app: file('data', 'apps', 'store', 'demo'),
  user: file('data', 'user-config', 'store', 'demo'),
});
const write = async (name: string, content: string) => {
  await fs.promises.mkdir(path.dirname(name), { recursive: true });
  await fs.promises.writeFile(name, content);
};
const fill = async (target: ReturnType<typeof directories>, content: string, version: number) => {
  for (const directory of Object.values(target)) await write(path.join(directory, 'record'), content);
  const config = {
    id: 'demo',
    name: 'Demo',
    available: true,
    tipi_version: version,
    short_desc: 'Demo',
    author: 'Orbis',
    source: 'https://example.com',
  };
  await write(path.join(target.app, 'config.json'), JSON.stringify(config));
};

beforeEach(async () => {
  temporary = process.env.TMPDIR;
  root = await fs.promises.realpath(await fs.promises.mkdtemp(path.join(tmpdir(), 'orbis-replace-crash-')));
  process.env.TMPDIR = file('tmp');
  await fs.promises.mkdir(file('tmp'));
  for (const name of changing) {
    const real = fs.promises[name].bind(fs.promises) as (...args: unknown[]) => Promise<never>;
    vi.spyOn(fs.promises, name).mockImplementation((...args: unknown[]) =>
      String(args[0]).startsWith(root) ? step(`${name} ${args.slice(0, 2).join(' ')}`, () => real(...args)) : real(...args),
    );
  }
  vi.spyOn(FilesystemService.prototype, 'getSafeFilePath').mockImplementation((name) => {
    if (!path.resolve(name).startsWith(root + path.sep)) throw new Error('Outside of the fixture');
    return path.resolve(name);
  });
  vi.spyOn(AppLifecycleCommand.prototype as unknown as { ensureAppDir: () => Promise<void> }, 'ensureAppDir').mockResolvedValue();
});

afterEach(async () => {
  vi.restoreAllMocks();
  if (temporary === undefined) delete process.env.TMPDIR;
  else process.env.TMPDIR = temporary;
  await fs.promises.rm(root, { recursive: true, force: true });
});

async function prepare(command: 'restore' | 'reset', wasRunning: boolean) {
  await fs.promises.rm(file('data'), { recursive: true, force: true });
  await fs.promises.rm(file('app-data'), { recursive: true, force: true });
  await fill(directories(), 'old', 8);
  const backup = file('data', 'backups', 'store', 'demo', 'saved.tar.gz');
  await fs.promises.mkdir(path.dirname(backup), { recursive: true });
  await fs.promises.copyFile(file('saved.tar.gz'), backup);
  app = createMockApp({
    id: 7,
    appName: 'demo',
    appStoreSlug: 'store',
    version: 8,
    status: command === 'reset' ? 'resetting' : 'restoring',
    config: {},
  });
  containers = new Map(['web', 'db'].map((name) => [name, wasRunning ? 'running' : 'exited']));
  volumes = new Map(['files', 'records'].map((name) => [name, 'old']));
  const common = { appUrn: urn, requestId: randomUUID(), form: {}, wasRunning };
  job = { event: command === 'restore' ? { ...common, command, filename: 'saved.tar.gz' } : { ...common, command }, attempts: 0 };
}

async function pack() {
  const content = file('content');
  await fill({ data: path.join(content, 'app-data'), app: path.join(content, 'app'), user: path.join(content, 'user-config') }, 'new', 7);
  await write(
    path.join(content, 'orbis-app-migrations.json'),
    JSON.stringify({ version: 1, appUrn: urn, ledger: { baselined: false, migrationIds: [] } }),
  );
  await new ArchiveService(mock<LoggerService>()).createTarGz(content, file('saved.tar.gz'));
}

const composeApp = async (_urn: string, command: string) => {
  const action = command.split(' ')[0];
  if (action === 'up') {
    for (const name of ['files', 'records']) if (!volumes.has(name)) await step(`create volume ${name}`, () => volumes.set(name, 'new'));
    for (const name of ['db', 'web']) await step(`start ${name}`, () => containers.set(name, 'running'));
  } else {
    for (const name of [...containers.keys()]) await step(`stop ${name}`, () => containers.set(name, 'exited'));
    if (action === 'down') for (const name of [...containers.keys()]) await step(`remove ${name}`, () => containers.delete(name));
    if (command.includes('--volumes')) for (const name of [...volumes.keys()]) await step(`remove volume ${name}`, () => volumes.delete(name));
  }
  return { success: true, stdout: '', stderr: '' };
};

const docker = {
  listContainers: async ({ filters }: { filters: { label: string[] } }) =>
    filters.label[0]?.endsWith('=demo_store') ? [...containers].map(([Id, State]) => ({ Id, State })) : [],
  getContainer: (id: string) => ({
    inspect: async () => ({ State: { Running: containers.get(id) === 'running', Paused: false, Restarting: false } }),
    stop: () => step(`stop ${id}`, () => containers.set(id, 'exited')),
  }),
} as unknown as Dockerode;

/** Starts Orbis on what is there and lets it work until it is idle or killed. */
async function live(fault?: Fault) {
  const current: Life = { fault, steps: [], dead: false, died: Promise.withResolvers<void>() };
  await life.run(current, async () => {
    const logger = mock<LoggerService>();
    const settings = { dataDir: file('data'), appDataDir: file('app-data') };
    const config = {
      get: (name: string) => (name === 'directories' ? settings : { maxBackups: 0 }),
      getConfig: () => ({ directories: settings }),
    } as unknown as ConfigurationService;
    const filesystem = new FilesystemService(logger);
    const files = new AppFilesManager(config, filesystem, logger);
    const repository = mock<AppsRepository>();
    const update = (data: Partial<typeof app>) => step('update app row', () => Object.assign(app, data));
    repository.getAppByUrn.mockImplementation(async () => ({ ...app }));
    repository.updateAppById.mockImplementation((_id, data) => update(data as Partial<typeof app>) as never);
    repository.getMigrationLedger.mockResolvedValue({ baselined: false, migrationIds: [] });
    repository.replaceMigrationLedger.mockImplementation((_id, _ledger, data) => update(data as Partial<typeof app>) as never);
    repository.getRuntipiRecoveries.mockResolvedValue([]);
    const backups = new BackupManager(new ArchiveService(logger), logger, config, filesystem, files, repository);
    const tasks = new TasksService(config, logger);
    const statuses = new StatusManagerService(repository, mock<SSEService>(), logger);
    const dockerService = mock<DockerService>();
    dockerService.requireAppImagePinUpdate.mockResolvedValue(null);
    dockerService.readAppImageUpdateGuard.mockResolvedValue(null);
    dockerService.composeApp.mockImplementation(composeApp as never);
    const marketplace = mock<MarketplaceService>();
    marketplace.copyDataDir.mockImplementation(() => fs.promises.writeFile(path.join(directories().data, 'record'), 'new'));
    const services = new Map<unknown, unknown>([
      [LoggerService, logger],
      [DockerService, dockerService],
      [BackupManager, backups],
      [AppFilesManager, files],
      [AppHelpers, mock<AppHelpers>()],
      [EnvUtils, new EnvUtils()],
      [MarketplaceService, marketplace],
      [AppsRepository, repository],
      [StatusManagerService, statuses],
      [TasksService, tasks],
    ]);
    const moduleRef = { get: (token: unknown) => services.get(token) } as ModuleRef;

    let work: Promise<unknown> | undefined;
    const broker = {
      unfinishedRequests: async () => new Set(job.result ? [] : [job.event.requestId]),
      createConsumer: (_options: unknown, handler: ConsumerHandler) => ({
        close: async () => undefined,
        start: () => {
          if (job.result) return;
          expect(job.attempts).toBeLessThan(3);
          const delivery = {
            body: job.event,
            redelivered: job.attempts > 0,
            checkpoint: job.checkpoint,
            begin: async () => void (await step('begin', () => job.attempts++)),
            saveCheckpoint: async (value: unknown) => void (await step(`checkpoint ${value}`, () => Object.assign(job, { checkpoint: value }))),
          };
          const reply = async (result: unknown) => void (await step('reply', () => Object.assign(job, { result })));
          work = (async () => handler(delivery, reply))().catch(() => undefined);
        },
      }),
    } as unknown as PgQueueConnection;
    const queue = new Queue(broker, 'app-events-queue', 1, appEventSchema, appEventResultSchema, logger) as unknown as AppEventsQueue;
    const installs = mock<InstallAppHandler>();
    const jobs = mock<AppJobService>();
    jobs.hasUnsettledJob.mockResolvedValue(false);
    jobs.cutOff.mockResolvedValue(null);
    const service = new AppLifecycleService(
      logger,
      queue,
      new AppLifecycleCommandFactory(moduleRef, docker),
      repository,
      mock(),
      new AsyncMutex(),
      mock(),
      installs,
      mock(),
      mock(),
      mock(),
      tasks,
      backups,
      docker,
      jobs,
    );
    const working = backups
      .onModuleInit()
      .then(() => tasks.onModuleInit())
      .then(() => service.resumeUnfinished())
      .then(() => work);
    await Promise.race([working, current.died.promise]);
  });
  return current;
}

const contents = (directory: string) => fs.promises.readFile(path.join(directory, 'record'), 'utf8').catch(() => null);

async function observe(command: 'restore' | 'reset') {
  const { data, app: installed, user } = directories();
  const kept = [...volumes.values()];
  // A reset only replaces the data of the app, and a restore none of its volumes.
  const replaced = command === 'restore' ? await Promise.all([data, installed, user].map(contents)) : [await contents(data), ...kept];
  if (command === 'restore') expect(kept).toEqual(['old', 'old']);
  const history = JSON.parse(await fs.promises.readFile(file('data', 'state', 'orbis-tasks', 'history.json'), 'utf8')) as {
    id: string;
    action: string;
    status: string;
  }[];
  return {
    data: new Set(replaced).size === 1 ? replaced[0] : 'mixed',
    running: containers.size === 2 && [...containers.values()].every((state) => state === 'running'),
    partly: [...containers.values()].includes('running'),
    status: app.status,
    version: app.version,
    task: history.find(({ id }) => id === job.event.requestId)?.status,
    starts: history.filter(({ action }) => action === 'start').map(({ status }) => status),
    unsettled: history.filter(({ status }) => ['queued', 'running', 'unconfirmed'].includes(status)),
  };
}

async function expectClean() {
  expect(await fs.promises.readdir(file('data', 'state', 'app-restores')).catch(() => [])).toEqual([]);
  for (const directory of Object.values(directories()))
    expect((await fs.promises.readdir(path.dirname(directory))).filter((name) => name !== 'demo')).toEqual([]);
}

/** What can be interrupted, without what has no effect of its own. */
async function points(command: 'restore' | 'reset', wasRunning: boolean) {
  await pack();
  await prepare(command, wasRunning);
  const { steps } = await live();
  return steps.flatMap((name, index) =>
    (name.startsWith('rm') && name.includes('.tmp')) || /^(mkdir|writeFile) .*orbis-tasks/.test(name)
      ? []
      : [{ name: name.replaceAll(root, ''), step: index + 1, last: steps.length }],
  );
}

const cases = (['restore', 'reset'] as const).flatMap((command) => [true, false].map((wasRunning) => [command, wasRunning] as const));

it.each(cases)(
  'a %s (app running before: %s) that is killed after any step, once or twice, ends old or new as a whole',
  async (command, wasRunning) => {
    const outcomes = new Set<unknown>();
    for (const { name, step: killed, last } of await points(command, wasRunning)) {
      await prepare(command, wasRunning);
      const lives = [await live({ step: killed, how: 'killed' })];
      if (wasRunning && killed % 2) lives.push(await live({ step: 1 + ((killed * 7) % 23), how: 'killed' }));
      await live();
      const end = await observe(command);
      const context = `${name}, step ${killed} of ${last}, killed ${lives.length} times`;
      expect(lives[0]?.dead, context).toBe(true);
      expect({ context, ...end }).toMatchObject({
        context,
        data: end.task === 'succeeded' ? 'new' : 'old',
        task: expect.stringMatching(/^(succeeded|failed)$/),
        running: wasRunning,
        status: wasRunning ? 'running' : 'stopped',
        version: command === 'restore' && end.data === 'new' ? 7 : 8,
        unsettled: [],
      });
      expect(job.result?.success, context).toBe(end.data === 'new');
      await expectClean();
      const idle = await live();
      expect(idle.steps.filter((done) => /^(stop|start|remove|update|create|checkpoint)/.test(done))).toEqual([]);
      outcomes.add(end.data);
    }
    expect(outcomes).toEqual(new Set(['old', 'new']));
  },
  60_000,
);

it.each(['restore', 'reset'] as const)(
  'a %s in which any single step fails never claims more than it did',
  async (command) => {
    for (const { name, step: failed } of await points(command, true))
      for (const how of ['refused', 'answer lost'] as const) {
        await prepare(command, true);
        await live({ step: failed, how });
        await live();
        const end = await observe(command);
        const context = `${name} ${how}`;
        expect({ context, unsettled: end.unsettled }).toEqual({ context, unsettled: [] });
        if (name !== 'update app row') expect({ context, status: end.status }).toEqual({ context, status: end.partly ? 'running' : 'stopped' });
        if (end.task === 'succeeded') expect({ context, data: end.data }).toEqual({ context, data: 'new' });
        // Only the history itself could not be written.
        else if (end.task === 'interrupted') expect(context).toContain('orbis-tasks');
        else if (end.data !== 'old') expect({ context, ...end }).toMatchObject({ context, task: 'failed', running: false });
        if (!end.running) expect({ context, failed: [end.task, ...end.starts].includes('failed') }).toEqual({ context, failed: true });
        await expectClean();
      }
  },
  60_000,
);
