import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { type INestApplication, type NestMiddleware } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { ConfigurationService } from '@/core/config/configuration.service';
import { LoggerService } from '@/core/logger/logger.service';
import type { AppUrn } from '@runtipi/common/types';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mock } from 'vitest-mock-extended';
import * as directorySync from '@/common/sync-directory';
import { AuthGuard } from '../auth/auth.guard';
import { TasksService } from './tasks.service';
import { taskAttentionKey, type TaskRecord } from '@runtipi/common/schemas/task-history';
import { TasksController } from './tasks.controller';

function taskAlert(task: TaskRecord | undefined) {
  if (!task) throw new Error('Expected a recorded task');
  const key = taskAttentionKey(task);
  if (!key) throw new Error('Expected a task alert');
  return key;
}

describe('persistent lifecycle history', () => {
  let directory: string;
  let app: INestApplication;
  let service: TasksService;
  let config: ConfigurationService;
  const logger = mock<LoggerService>();
  const event = () => ({
    requestId: randomUUID(),
    command: 'backup' as const,
    appUrn: 'demo:official' as AppUrn,
    form: { password: 'excluded-secret' },
  });
  const historyFile = () => path.join(directory, 'state', 'orbis-tasks', 'history.json');

  beforeEach(async () => {
    directory = await fs.mkdtemp(path.join(os.tmpdir(), 'orbis-tasks-'));
    const configuration = mock<ConfigurationService>();
    configuration.get.calledWith('directories').mockReturnValue({ dataDir: directory } as never);
    config = configuration;
    const module = await Test.createTestingModule({
      controllers: [TasksController],
      providers: [TasksService, AuthGuard, { provide: ConfigurationService, useValue: config }, { provide: LoggerService, useValue: logger }],
    }).compile();
    app = module.createNestApplication();
    app.use(((req, _res, next) => {
      if (req.headers.authorization === 'Bearer test') req.user = { id: 1 };
      if (req.headers.authorization === 'Bearer other') req.user = { id: 2 };
      if (req.headers.authorization === 'Bearer operator') req.user = { id: 3, operator: true };
      if (req.headers['x-task-session'] === 'true') req.authMethod = 'session';
      next();
    }) as NestMiddleware['use']);
    await app.listen(0, '127.0.0.1');
    service = module.get(TasksService);
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await app.close();
    await fs.rm(directory, { recursive: true, force: true });
  });

  it('requires authentication and persists concurrent operations without configuration or error payloads', async () => {
    expect((await request(app.getHttpServer()).get('/tasks')).status).toBe(401);
    const first = event();
    const second = event();
    await Promise.all([service.enqueue(first), service.enqueue(second)]);
    await service.start(first);
    await service.finish(first, true);
    await service.unconfirmed(first);
    const response = await request(app.getHttpServer()).get('/tasks').set('Authorization', 'Bearer test');
    expect(response.status).toBe(200);
    expect(response.headers['cache-control']).toBe('private, no-store');
    expect(response.body.tasks).toHaveLength(2);
    expect(response.body.tasks.find((task: { id: string }) => task.id === first.requestId).status).toBe('succeeded');
    expect(await fs.readFile(historyFile(), 'utf8')).not.toContain('excluded-secret');
    expect((await fs.stat(historyFile())).mode & 0o777).toBe(0o600);
  });

  it('marks unresolved work interrupted after restart and allows a redelivered command to settle', async () => {
    const pending = event();
    await service.start(pending);
    const reloaded = new TasksService(config, logger);
    expect((await reloaded.read()).tasks[0]?.status).toBe('interrupted');
    await reloaded.start(pending);
    await reloaded.finish(pending, false);
    expect((await reloaded.read()).tasks[0]?.status).toBe('failed');
  });

  it('keeps why a task failed through a restart until the same task runs again', async () => {
    const failed = event();
    await service.start(failed);
    await service.finish(failed, false, { error: 'Error: Port 8096 is already in use.', log: 'web  | listening' });
    const reloaded = new TasksService(config, logger);
    expect((await reloaded.read()).tasks[0]).toMatchObject({ error: 'Port 8096 is already in use.', log: 'web  | listening' });
    await reloaded.start(failed);
    expect((await reloaded.read()).tasks[0]).not.toHaveProperty('error');
    await reloaded.finish(failed, true);
    expect((await reloaded.read()).tasks[0]).not.toHaveProperty('log');
  });

  it('shows the reason and the log to operators only', async () => {
    const failed = event();
    await service.start(failed);
    await service.finish(failed, false, { error: 'Port 8096 is already in use.', log: 'web  | listening' });
    const read = async (who: string) => (await request(app.getHttpServer()).get('/tasks').set('Authorization', `Bearer ${who}`)).body;
    expect((await read('operator')).tasks[0]).toMatchObject({ error: 'Port 8096 is already in use.', log: 'web  | listening' });
    const seen = await read('other');
    expect(seen).toMatchObject({ storage: 'persistent', tasks: [{ id: failed.requestId, status: 'failed' }] });
    expect(JSON.stringify(seen)).not.toMatch(/8096|listening/);
  });

  it('reads records from before reasons were stored', async () => {
    const at = new Date().toISOString();
    const old = {
      id: randomUUID(),
      appUrn: 'demo:official',
      action: 'install',
      status: 'failed',
      createdAt: at,
      updatedAt: at,
      startedAt: at,
      finishedAt: at,
    };
    await fs.mkdir(path.dirname(historyFile()), { recursive: true });
    await fs.writeFile(historyFile(), JSON.stringify([old]));
    const reloaded = new TasksService(config, logger);
    expect(await reloaded.read()).toMatchObject({ storage: 'persistent', tasks: [old] });
  });

  it('gives up the oldest logs before the history becomes too large to be read again', async () => {
    const events = Array.from({ length: 120 }, event);
    for (const failed of events) {
      await service.enqueue(failed);
      await service.finish(failed, false, { error: 'ß'.repeat(900), log: '\\"ß'.repeat(1000) });
    }
    const { size } = await fs.stat(historyFile());
    expect(size).toBeLessThan(400 * 1024);
    const { tasks, storage } = await new TasksService(config, logger).read();
    expect(storage).toBe('persistent');
    expect(tasks).toHaveLength(120);
    expect(tasks.every(({ error }) => error?.length === 600)).toBe(true);
    expect(tasks.filter(({ log }) => log).length).toBeGreaterThan(0);
    expect(tasks.at(-1)?.log).toBeUndefined();
  });

  it('keeps what never began after a restart, unless the queue lost it', async () => {
    const [waiting, unanswered, lost, begun] = [event(), event(), event(), event()];
    for (const task of [waiting, unanswered, lost, begun]) await service.enqueue(task);
    await service.unconfirmed(unanswered);
    await service.start(begun);
    const reloaded = new TasksService(config, logger);
    const status = async (task: { requestId: string }) => (await reloaded.read()).tasks.find(({ id }) => id === task.requestId)?.status;
    expect([await status(waiting), await status(unanswered), await status(lost), await status(begun)]).toEqual([
      'queued',
      'unconfirmed',
      'queued',
      'interrupted',
    ]);
    const added = event();
    await reloaded.enqueue(added);
    const settled = await reloaded.settleInherited(new Set([waiting.requestId, unanswered.requestId]));
    expect(settled.map(({ id }) => id)).toEqual([lost.requestId]);
    expect([await status(waiting), await status(unanswered), await status(lost), await status(added)]).toEqual([
      'queued',
      'unconfirmed',
      'interrupted',
      'queued',
    ]);
  });

  it('persists real progress before notifying clients and retains it as interrupted after restart', async () => {
    const pending = { ...event(), command: 'update' as const };
    await service.start(pending);
    const observed: Promise<string>[] = [];
    const subscription = service.changesForClient().subscribe(() => observed.push(fs.readFile(historyFile(), 'utf8')));
    await service.progress(pending, 'pulling_images');
    subscription.unsubscribe();
    const stored = observed[0];
    if (!stored) throw new Error('Task change notification was not delivered');
    const written = JSON.parse(await stored);
    expect(written).toMatchObject([{ id: pending.requestId, status: 'running', phase: 'pulling_images' }]);
    expect(written[0]).not.toHaveProperty('form');
    const response = await request(app.getHttpServer()).get('/tasks').set('Authorization', 'Bearer test');
    expect(response.body.tasks[0]).toMatchObject({ id: pending.requestId, phase: 'pulling_images', status: 'running' });
    const reloaded = new TasksService(config, logger);
    expect((await reloaded.read()).tasks[0]).toMatchObject({ id: pending.requestId, phase: 'pulling_images', status: 'interrupted' });
  });

  it('says how much is downloaded while it downloads, without writing it down', async () => {
    const pending = { ...event(), command: 'install' as const };
    const percent = async () => (await service.read()).tasks[0]?.percent;
    await service.start(pending);
    service.downloaded(pending.requestId, 10);
    expect(await percent()).toBeUndefined();
    await service.progress(pending, 'pulling_images');
    const before = await fs.readFile(historyFile(), 'utf8');
    const told = vi.fn();
    const subscription = service.changesForClient().subscribe(told);
    service.downloaded(pending.requestId, 40);
    subscription.unsubscribe();
    expect(told).toHaveBeenCalledOnce();
    const response = await request(app.getHttpServer()).get('/tasks').set('Authorization', 'Bearer test');
    expect(response.body.tasks[0]).toMatchObject({ phase: 'pulling_images', percent: 40 });
    expect(await fs.readFile(historyFile(), 'utf8')).toBe(before);
    await service.progress(pending, 'starting');
    expect(await percent()).toBeUndefined();
    await service.progress(pending, 'pulling_images');
    expect(await percent()).toBeUndefined();
  });

  it('restores confirmed progress after a requester timeout without changing the start or attention revision', async () => {
    const pending = { ...event(), command: 'update' as const };
    await service.start(pending);
    await service.progress(pending, 'pulling_images');
    const startedAt = (await service.read()).tasks[0]?.startedAt;
    await service.unconfirmed(pending);
    const attentionRevision = (await service.read()).tasks[0]?.attentionRevision;
    const observations: Promise<string>[] = [];
    const subscription = service.changesForClient().subscribe(() => observations.push(fs.readFile(historyFile(), 'utf8')));
    await service.progress(pending, 'stopping');
    subscription.unsubscribe();
    expect(observations).toHaveLength(1);
    const observed = observations[0];
    if (!observed) throw new Error('Confirmed worker progress was not published');
    expect(JSON.parse(await observed)).toMatchObject([
      { id: pending.requestId, status: 'running', phase: 'stopping', startedAt, attentionRevision, finishedAt: null },
    ]);
    await service.finish(pending, true);
    await service.progress(pending, 'starting');
    expect((await service.read()).tasks[0]).toMatchObject({ status: 'succeeded', phase: 'stopping', startedAt });
  });

  it('does not infer worker liveness from queued, crossed, terminal or restarted records', async () => {
    const pending = event();
    await service.enqueue(pending);
    await service.unconfirmed(pending);
    await service.progress(pending, 'preparing');
    expect((await service.read()).tasks[0]).toMatchObject({ status: 'unconfirmed', startedAt: null });
    expect((await service.read()).tasks[0]).not.toHaveProperty('phase');
    await service.start(pending);
    await service.unconfirmed(pending);
    const before = await fs.readFile(historyFile(), 'utf8');
    await service.progress({ ...pending, appUrn: 'other:official' as AppUrn }, 'stopping');
    await service.progress({ ...pending, command: 'restore' }, 'stopping');
    expect(await fs.readFile(historyFile(), 'utf8')).toBe(before);
    const reloaded = new TasksService(config, logger);
    await reloaded.progress(pending, 'starting');
    expect((await reloaded.read()).tasks[0]?.status).toBe('interrupted');
    await reloaded.finish(pending, false);
    await reloaded.progress(pending, 'starting');
    expect((await reloaded.read()).tasks[0]?.status).toBe('failed');
  });

  it('ignores late, unknown, invalid and crossed progress instead of creating or reopening work', async () => {
    const pending = event();
    await service.start(pending);
    await service.progress(pending, 'backing_up');
    const notify = vi.fn();
    const subscription = service.changesForClient().subscribe(notify);
    await service.progress({ ...pending, requestId: randomUUID() }, 'preparing');
    await service.progress({ ...pending, appUrn: 'other:official' as AppUrn }, 'stopping');
    await service.progress({ ...pending, command: 'restore' }, 'stopping');
    await service.progress(pending, 'user-supplied-secret' as never);
    expect(notify).not.toHaveBeenCalled();
    await service.finish(pending, true);
    await service.progress(pending, 'starting');
    expect(notify).toHaveBeenCalledTimes(1);
    expect((await service.read()).tasks).toMatchObject([{ id: pending.requestId, status: 'succeeded', phase: 'backing_up' }]);
    subscription.unsubscribe();
  });

  it('preserves a detected app name for task history after its container is removed', async () => {
    const pending = { ...event(), command: 'uninstall' as const, displayName: 'Photos and documents' };
    await service.enqueue(pending);
    await service.finish(pending, true);
    const reloaded = new TasksService(config, logger);
    expect((await reloaded.read()).tasks[0]?.displayName).toBe('Photos and documents');
  });

  it('preserves corrupt history and shows storage unavailability while new operations continue in memory', async () => {
    await fs.mkdir(path.dirname(historyFile()), { recursive: true });
    await fs.writeFile(historyFile(), 'invalid-history');
    const reloaded = new TasksService(config, logger);
    const pending = event();
    await reloaded.start(pending);
    await reloaded.finish(pending, true);
    expect(await reloaded.read()).toMatchObject({ storage: 'unavailable', tasks: [{ status: 'succeeded' }] });
    expect(await fs.readFile(historyFile(), 'utf8')).toBe('invalid-history');
  });

  it('bounds retained history and removes outcomes older than thirty days', async () => {
    const now = Date.now();
    const records = Array.from({ length: 300 }, (_, index) => {
      const at = new Date(now - index * 60000).toISOString();
      return {
        id: randomUUID(),
        appUrn: 'demo:official',
        action: 'backup',
        status: 'succeeded',
        createdAt: at,
        updatedAt: index === 299 ? new Date(now - 31 * 86400000).toISOString() : at,
        startedAt: at,
        finishedAt: at,
      };
    });
    await fs.mkdir(path.dirname(historyFile()), { recursive: true });
    await fs.writeFile(historyFile(), JSON.stringify(records));
    const reloaded = new TasksService(config, logger);
    expect((await reloaded.read()).tasks).toHaveLength(299);
    await reloaded.enqueue(event());
    await reloaded.enqueue(event());
    const history = await reloaded.read();
    expect(history.tasks).toHaveLength(300);
    expect(history.tasks.some((task) => task.id === records[298]?.id)).toBe(false);
  });

  it('drops finished tasks but never an unfinished one, and takes on nothing more for other servers when it is full', async () => {
    const record = (index: number, status: string) => {
      const at = new Date(Date.now() - index * 60000).toISOString();
      const finished = status === 'succeeded' ? { startedAt: at, finishedAt: at } : { startedAt: null, finishedAt: null };
      return { id: randomUUID(), appUrn: 'demo:official', action: 'backup', status, createdAt: at, updatedAt: at, ...finished };
    };
    const waiting = record(400, 'queued');
    const write = async (records: object[]) => {
      await fs.mkdir(path.dirname(historyFile()), { recursive: true });
      await fs.writeFile(historyFile(), JSON.stringify(records));
      return new TasksService(config, logger);
    };
    const reloaded = await write([...Array.from({ length: 299 }, (_, index) => record(index, 'succeeded')), waiting]);
    const added = event();
    expect(await reloaded.save(added)).toBe(true);
    const { tasks } = await reloaded.read();
    expect(tasks).toHaveLength(300);
    expect(tasks.map(({ id }) => id)).toEqual(expect.arrayContaining([waiting.id, added.requestId]));

    const full = await write(Array.from({ length: 300 }, (_, index) => record(index, 'queued')));
    const refused = event();
    expect(await full.save(refused)).toBe(false);
    expect((await full.read()).tasks.some(({ id }) => id === refused.requestId)).toBe(false);
    const own = event();
    await full.start(own);
    expect((await full.read()).tasks).toHaveLength(301);
    const restarted = await new TasksService(config, logger).read();
    expect(restarted.storage).toBe('persistent');
    expect(restarted.tasks).toHaveLength(300);
    expect(restarted.tasks.filter(({ status }) => status === 'queued')).toHaveLength(300);
  });

  it('does not bring a finished task back that was dropped in the meantime', async () => {
    const service = new TasksService(config, logger);
    const gone = event();
    await service.setCancellable(gone, false);
    await service.cancelling(gone);
    await service.unconfirmed(gone);
    expect((await service.read()).tasks).toEqual([]);
  });

  it('only says that a task is saved once it would survive a power loss', async () => {
    const service = new TasksService(config, logger);
    const synced = vi.spyOn(directorySync, 'syncDirectory');
    expect(await service.save(event())).toBe(true);
    expect(synced.mock.calls.map(([name]) => name)).toEqual(expect.arrayContaining([path.dirname(historyFile()), directory]));
    synced.mockRejectedValue(new Error('I/O error'));
    expect(await service.save(event())).toBe(false);
    synced.mockRestore();
  });

  it('authenticates personal attention and retains the existing session Origin guard', async () => {
    expect((await request(app.getHttpServer()).get('/tasks/attention')).status).toBe(401);
    expect((await request(app.getHttpServer()).post('/tasks/attention').send({ version: 1, keys: [] })).status).toBe(401);
    expect(
      (
        await request(app.getHttpServer())
          .post('/tasks/attention')
          .set('Authorization', 'Bearer test')
          .set('x-task-session', 'true')
          .set('Host', 'server.test')
          .set('Origin', 'http://other.test')
          .send({ version: 1, keys: [] })
      ).status,
    ).toBe(403);
    const accepted = await request(app.getHttpServer())
      .post('/tasks/attention')
      .set('Authorization', 'Bearer test')
      .set('x-task-session', 'true')
      .set('Host', 'server.test')
      .set('Origin', 'http://server.test')
      .send({ version: 1, keys: [] });
    expect(accepted.status).toBe(201);
    expect(accepted.headers['cache-control']).toBe('private, no-store');
  });

  it('atomically merges only observed current alerts, persists through reload and isolates accounts and hosts', async () => {
    const first = event();
    const second = event();
    await service.finish(first, false);
    await service.finish(second, false);
    const keys = (await service.read()).tasks.map(taskAttentionKey) as string[];
    await Promise.all(keys.map((key) => service.acknowledgeAttention(1, { version: 1, keys: [key] })));
    const file = path.join(directory, 'state/orbis-tasks/attention/1.json');
    const reloaded = new TasksService(config, logger);
    expect(new Set((await reloaded.readAttention(1)).keys)).toEqual(new Set(keys));
    expect((await reloaded.readAttention(2)).keys).toEqual([]);
    const other = mock<ConfigurationService>();
    other.get.calledWith('directories').mockReturnValue({ dataDir: path.join(directory, 'other-host') } as never);
    expect((await new TasksService(other, logger).readAttention(1)).keys).toEqual([]);
    expect((await fs.stat(file)).mode & 0o777).toBe(0o600);
    expect(Object.keys(JSON.parse(await fs.readFile(file, 'utf8')))).toEqual(['version', 'keys']);
    const unknown = `${randomUUID()}:failed:1`;
    await expect(service.acknowledgeAttention(1, { version: 1, keys: [unknown] })).rejects.toThrow('Tasks changed');
    await expect(service.acknowledgeAttention(1, { version: 1, keys, userId: 2 })).rejects.toThrow('observed');
    expect((await request(app.getHttpServer()).get('/tasks/attention').set('Authorization', 'Bearer other')).body.keys).toEqual([]);
  });

  it('keeps repeated same-state updates read but surfaces a later failure and rejects stale acknowledgement', async () => {
    const pending = event();
    await service.finish(pending, false);
    const first = taskAlert((await service.read()).tasks[0]);
    await service.acknowledgeAttention(1, { version: 1, keys: [first] });
    await service.finish(pending, false);
    expect(taskAlert((await service.read()).tasks[0])).toBe(first);
    await service.start(pending);
    await service.finish(pending, false);
    const next = taskAlert((await service.read()).tasks[0]);
    expect(next).not.toBe(first);
    expect((await service.readAttention(1)).keys).not.toContain(next);
    await expect(service.acknowledgeAttention(1, { version: 1, keys: [first] })).rejects.toThrow('Tasks changed');
    await service.acknowledgeAttention(1, { version: 1, keys: [next] });
    expect((await service.readAttention(1)).keys).toEqual([first, next]);
    const another = event();
    await service.start(another);
    await service.unconfirmed(another);
    const unconfirmed = taskAlert((await service.read()).tasks.find((task) => task.id === another.requestId));
    await service.unconfirmed(another);
    expect(taskAlert((await service.read()).tasks.find((task) => task.id === another.requestId))).toBe(unconfirmed);
  });

  it('does not erase old backfilled acknowledgements at the former 302 key boundary or on empty client observations', async () => {
    const now = new Date().toISOString();
    const records = Array.from({ length: 300 }, () => ({
      id: randomUUID(),
      appUrn: 'demo:official',
      action: 'backup',
      status: 'failed',
      createdAt: now,
      updatedAt: now,
      startedAt: now,
      finishedAt: now,
      attentionRevision: 1,
    }));
    await fs.mkdir(path.dirname(historyFile()), { recursive: true });
    await fs.writeFile(historyFile(), JSON.stringify(records));
    const reloaded = new TasksService(config, logger);
    const first = (await reloaded.read()).tasks.map(taskAttentionKey) as string[];
    await reloaded.acknowledgeAttention(1, { version: 1, keys: first });
    const additional: string[] = [];
    for (const record of records.slice(0, 4)) {
      const retry = { requestId: record.id, appUrn: record.appUrn as AppUrn, command: 'backup' as const };
      await reloaded.start(retry);
      await reloaded.finish(retry, false);
      additional.push(taskAlert((await reloaded.read()).tasks.find((task) => task.id === record.id)));
    }
    await reloaded.acknowledgeAttention(1, { version: 1, keys: additional });
    await reloaded.acknowledgeAttention(1, { version: 1, keys: [] });
    const after = (await new TasksService(config, logger).readAttention(1)).keys;
    expect(after).toHaveLength(304);
    expect(first.every((key) => after.includes(key))).toBe(true);
    expect((await reloaded.read()).tasks).toHaveLength(300);
  });

  it('preserves the existing ledger on real file corruption, unsafe modes and a failed atomic replacement', async () => {
    const pending = event();
    await service.finish(pending, false);
    const first = taskAlert((await service.read()).tasks[0]);
    await service.acknowledgeAttention(1, { version: 1, keys: [first] });
    const file = path.join(directory, 'state/orbis-tasks/attention/1.json');
    const original = await fs.readFile(file, 'utf8');
    await service.start(pending);
    await service.finish(pending, false);
    const next = taskAlert((await service.read()).tasks[0]);
    const replace = vi.spyOn(fs, 'rename').mockRejectedValueOnce(new Error('No storage space'));
    await expect(service.acknowledgeAttention(1, { version: 1, keys: [next] })).rejects.toThrow('could not be saved');
    replace.mockRestore();
    expect(await fs.readFile(file, 'utf8')).toBe(original);
    await fs.chmod(file, 0o644);
    await expect(service.readAttention(1)).rejects.toThrow('preserved');
    await fs.chmod(file, 0o600);
    await fs.writeFile(file, 'invalid');
    await expect(service.acknowledgeAttention(1, { version: 1, keys: [next] })).rejects.toThrow('preserved');
    expect(await fs.readFile(file, 'utf8')).toBe('invalid');
  });

  it('fails closed without erasing existing acknowledgement versions when its bound is full', async () => {
    const now = new Date().toISOString();
    const id = randomUUID();
    await fs.mkdir(path.dirname(historyFile()), { recursive: true });
    await fs.writeFile(
      historyFile(),
      JSON.stringify([
        {
          id,
          appUrn: 'demo:official',
          action: 'backup',
          status: 'failed',
          createdAt: now,
          updatedAt: now,
          startedAt: null,
          finishedAt: now,
          attentionRevision: 4097,
        },
      ]),
    );
    const reloaded = new TasksService(config, logger);
    const next = taskAlert((await reloaded.read()).tasks[0]);
    const file = path.join(directory, 'state/orbis-tasks/attention/1.json');
    await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    const original = JSON.stringify({ version: 1, keys: Array.from({ length: 4096 }, (_, index) => `${id}:failed:${index + 1}`) });
    await fs.writeFile(file, original, { mode: 0o600 });
    await expect(reloaded.acknowledgeAttention(1, { version: 1, keys: [next] })).rejects.toThrow('storage is full');
    expect(await fs.readFile(file, 'utf8')).toBe(original);
  });

  it('keeps empty acknowledgements as a no-op and preserves absent IDs through missing history and later backfill', async () => {
    expect((await service.read()).tasks).toEqual([]);
    const oldId = randomUUID();
    const oldKey = `${oldId}:failed:1`;
    const file = path.join(directory, 'state/orbis-tasks/attention/1.json');
    await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    const original = JSON.stringify({ version: 1, keys: [oldKey] });
    await fs.writeFile(file, original, { mode: 0o600 });
    for (const mode of ['empty', 'missing']) {
      if (mode === 'empty') await fs.writeFile(historyFile(), '[]', { mode: 0o600 });
      else await fs.rm(historyFile());
      const response = await request(app.getHttpServer())
        .post('/tasks/attention')
        .set('Authorization', 'Bearer test')
        .set('x-task-session', 'true')
        .set('Host', 'server.test')
        .set('Origin', 'http://server.test')
        .send({ version: 1, keys: [] });
      expect(response.status).toBe(201);
      expect(response.body.keys).toEqual([oldKey]);
      expect(await fs.readFile(file, 'utf8')).toBe(original);
      if (mode === 'missing') await expect(fs.stat(historyFile())).rejects.toMatchObject({ code: 'ENOENT' });
    }
    const pending = event();
    await service.finish(pending, false);
    const current = (await service.read()).tasks;
    await service.acknowledgeAttention(1, { version: 1, keys: [taskAlert(current[0])] });
    expect((await service.readAttention(1)).keys).toContain(oldKey);
    const now = new Date().toISOString();
    await fs.writeFile(
      historyFile(),
      JSON.stringify([
        ...current,
        {
          id: oldId,
          appUrn: 'demo:official',
          action: 'backup',
          status: 'failed',
          createdAt: now,
          updatedAt: now,
          startedAt: null,
          finishedAt: now,
          attentionRevision: 1,
        },
      ]),
    );
    const reloaded = new TasksService(config, logger);
    const backfilled = (await reloaded.read()).tasks.find((task) => task.id === oldId);
    expect((await reloaded.readAttention(1)).keys).toContain(taskAlert(backfilled));
  });
});
