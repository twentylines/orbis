import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR } from '@/common/constants';
import { LoggerService } from '@/core/logger/logger.service';
import { AppEventsQueue } from '@/modules/queue/entities/app-events';
import { TasksService } from '@/modules/tasks/tasks.service';
import { AsyncMutex } from '@/utils/mutex/async-mutex';
import { APP_ASYNC_MUTEX } from '@/utils/mutex/mutex.module';
import { NotFoundException } from '@nestjs/common';
import { Test, type TestingModule } from '@nestjs/testing';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mock } from 'vitest-mock-extended';
import { AppLifecycleService } from './app-lifecycle.service';
import { AppStateHandler } from './handlers/app-state.handler';

const file = path.join(DATA_DIR, 'state', 'restored-apps.json');
const write = async (value: object) => {
  await fs.promises.writeFile(`${file}.new`, JSON.stringify(value));
  await fs.promises.rename(`${file}.new`, file);
};
const read = async () => JSON.parse(await fs.promises.readFile(file, 'utf8').catch(() => 'null'));
let module: TestingModule;
let service: AppLifecycleService;
let start = mock<AppStateHandler>();
let queue = mock<AppEventsQueue>();
let outcomes: Map<string, string>;
let unfinished: Set<string>;

beforeEach(async () => {
  vi.useFakeTimers();
  start = mock<AppStateHandler>();
  queue = mock<AppEventsQueue>();
  outcomes = new Map();
  unfinished = new Set();
  const tasks = mock<TasksService>();
  tasks.read.mockImplementation(async () => ({ tasks: [...outcomes].map(([id, status]) => ({ id, status })) }) as never);
  queue.unfinishedRequests.mockImplementation(async () => new Set(unfinished));
  start.start.mockImplementation(async (_urn, params) => {
    outcomes.set(params?.requestId ?? '', 'succeeded');
    return { requestId: params?.requestId ?? '', finished: Promise.resolve() };
  });
  module = await Test.createTestingModule({ providers: [AppLifecycleService] })
    .useMocker((token) => {
      if (token === AppEventsQueue) return queue;
      if (token === TasksService) return tasks;
      if (token === AppStateHandler) return start;
      if (token === LoggerService) return mock<LoggerService>();
      if (token === APP_ASYNC_MUTEX) return new AsyncMutex();
      return mock();
    })
    .compile();
  service = module.get(AppLifecycleService);
});

afterEach(async () => {
  await module.close();
  vi.useRealTimers();
});

// The service reads real files, so how far its timers must move is not known beforehand.
const settle = async (work: Promise<void>) => {
  let done = false;
  const finished = work.finally(() => {
    done = true;
  });
  finished.catch(() => undefined);
  while (!done) await vi.advanceTimersByTimeAsync(1000);
  await finished;
};

const started = () => start.start.mock.calls.map(([urn]) => urn);

it('starts nothing and keeps the list for as long as the restore is not final', async () => {
  await write({ ready: false, apps: ['one:store'] });
  await service.resumeUnfinished();
  expect(queue.unfinishedRequests).not.toHaveBeenCalled();
  expect(queue.start).not.toHaveBeenCalled();
  const running = service.startRestoredApps();
  await vi.advanceTimersByTimeAsync(24 * 60 * 60_000);
  expect(started()).toEqual([]);
  expect(await read()).toEqual({ ready: false, apps: ['one:store'] });
  await write({ ready: true, apps: ['one:store'] });
  await settle(running);
  expect(started()).toEqual(['one:store']);
  expect(await read()).toBeNull();
});

it('takes each app out of the list only when the outcome of its start is known', async () => {
  const slow = Promise.withResolvers<void>();
  start.start.mockImplementation(async (urn, params) => {
    const id = params?.requestId ?? '';
    const first = urn.startsWith('one:');
    const finish = () => void outcomes.set(id, first ? 'failed' : 'succeeded');
    if (first) finish();
    return { requestId: id, finished: first ? Promise.resolve() : slow.promise.then(finish) };
  });
  await write({ ready: true, apps: ['one:store', 'two:store'] });
  const running = service.startRestoredApps();
  await vi.waitFor(async () => expect(await read()).toEqual({ ready: true, apps: ['two:store'], requests: { 'two:store': expect.any(String) } }));
  slow.resolve();
  await running;
  expect(await read()).toBeNull();
});

it('continues with the same requests after another restart, without a second start', async () => {
  await write({
    ready: true,
    apps: ['done:store', 'busy:store', 'lost:store'],
    requests: { 'done:store': 'a', 'busy:store': 'b', 'lost:store': 'c' },
  });
  outcomes = new Map([
    ['a', 'succeeded'],
    ['b', 'queued'],
    ['c', 'interrupted'],
  ]);
  unfinished = new Set(['b']);
  const running = service.startRestoredApps();
  await vi.waitFor(async () => expect((await read()).apps).toEqual(['busy:store']));
  expect(start.start.mock.calls).toEqual([['lost:store', { requestId: 'c' }]]);
  outcomes.set('b', 'succeeded');
  unfinished.clear();
  await settle(running);
  expect(await read()).toBeNull();
});

it('tries again when a start could not be admitted, and forgets an app that no longer exists', async () => {
  start.start.mockRejectedValueOnce(new Error('Database unavailable'));
  await write({ ready: true, apps: ['one:store'] });
  const running = service.startRestoredApps();
  await vi.advanceTimersByTimeAsync(0);
  expect((await read()).apps).toEqual(['one:store']);
  await settle(running);
  expect(started()).toEqual(['one:store', 'one:store']);
  start.start.mockRejectedValueOnce(new NotFoundException());
  await write({ ready: true, apps: ['gone:store'] });
  await service.startRestoredApps();
  expect(module.get(TasksService).finish).toHaveBeenCalledWith(
    expect.objectContaining({ appUrn: 'gone:store' }),
    false,
    expect.objectContaining({ error: expect.stringContaining('gone:store') }),
  );
  expect(await read()).toBeNull();
});
