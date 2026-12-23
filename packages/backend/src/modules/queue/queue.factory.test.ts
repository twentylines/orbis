import * as maintenance from '@/common/backup-maintenance';
import { type } from 'arktype';
import { PgQueueConnection as Connection, QueueError, type ConsumerHandler } from './pg-queue';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mock } from 'vitest-mock-extended';
import type { ConfigurationService } from '@/core/config/configuration.service';
import type { LoggerService } from '@/core/logger/logger.service';
import { QueueFactory } from './queue.factory';

const rabbit = vi.hoisted(() => ({
  createConsumer: vi.fn((_options: unknown, _callback: ConsumerHandler) => ({ close: vi.fn().mockResolvedValue(undefined), start: vi.fn() })),
  request: vi.fn(),
  close: vi.fn().mockResolvedValue(undefined),
  on: vi.fn((event: string, callback: (error?: Error) => void) => {
    if (event === 'connection') {
      callback();
    }
  }),
  ready: true,
}));

vi.mock('./pg-queue', () => ({
  PgQueueConnection: vi.fn(function PgQueueConnection() {
    return rabbit;
  }),
  QueueError: class QueueError extends Error {
    code: string;
    constructor(code: string, message: string) {
      super(message);
      this.code = code;
    }
  },
  QueueConnectionError: class QueueConnectionError extends Error {
    code = 'CONNECTION_ERROR';
  },
}));

describe('QueueFactory', () => {
  const configurationService = mock<ConfigurationService>();
  const loggerService = mock<LoggerService>();

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.useRealTimers();
  });

  beforeEach(() => {
    vi.clearAllMocks();
    rabbit.request.mockReset();
    rabbit.ready = true;

    configurationService.get.calledWith('database').mockReturnValue({
      host: 'localhost',
      port: 5432,
      username: 'tipi',
      password: 'secret',
      database: 'tipi',
    });
  });

  it('admits reordered JSONB objects during maintenance drain and still refuses new publications', async () => {
    const factory = new QueueFactory(loggerService, configurationService);
    const queue = await factory.createQueue({ queueName: 'drain-continuation', eventSchema: type({ event: 'string', 'form?': 'unknown' }) });
    const sent = Promise.withResolvers<{ body: unknown; headers?: Record<string, unknown> }>();
    const response = Promise.withResolvers<{ body: unknown }>();
    rabbit.request.mockImplementation((_queue, body, { headers }) => {
      sent.resolve({ body, headers });
      return response.promise;
    });
    const callback = vi.fn();
    queue.onEvent(async (_event, reply) => {
      callback();
      await reply({ success: true, message: 'done' });
    });
    const consumer = rabbit.createConsumer.mock.calls.at(-1)?.[1];
    if (!consumer) throw new Error('Missing consumer');
    const publishing = queue.publish({ event: 'before-drain', form: { nested: [{ longKey: 2, x: 1 }], a: true } });
    const request = await sent.promise;
    const abort = new AbortController();
    const waiting = maintenance.acquireBackupMaintenance(abort.signal);
    let release: (() => void) | undefined;
    const delivery = Promise.resolve(
      consumer(
        { ...request, body: { form: { a: true, nested: [{ x: 1, longKey: 2 }] }, event: 'before-drain' }, redelivered: false },
        async (value) => {
          response.resolve({ body: value });
        },
      ),
    );
    try {
      await vi.waitFor(() => expect(callback).toHaveBeenCalledOnce());
      expect(await publishing).toEqual({ success: true, message: 'done' });
      await delivery;
      release = await waiting;
      expect(maintenance.backupMaintenanceLeaseHeld()).toBe(true);
      expect((await queue.publish({ event: 'after-drain' })).success).toBe(false);
      expect(rabbit.request).toHaveBeenCalledOnce();
    } finally {
      abort.abort();
      await Promise.allSettled([publishing, delivery]);
      (release ?? (await waiting.catch(() => undefined)))?.();
      await factory.onModuleDestroy();
    }
  });

  it('does not lend a local RPC admission to a changed payload or a replayed delivery', async () => {
    const factory = new QueueFactory(loggerService, configurationService);
    const queue = await factory.createQueue({ queueName: 'drain-bound-payload', eventSchema: type({ event: 'string' }) });
    const sent = Promise.withResolvers<{ body: unknown; headers?: Record<string, unknown> }>();
    const response = Promise.withResolvers<{ body: unknown }>();
    const finishOriginal = Promise.withResolvers<void>();
    rabbit.request.mockImplementation((_queue, body, { headers }) => {
      sent.resolve({ body, headers });
      return response.promise;
    });
    const callback = vi.fn();
    queue.onEvent(async (event, reply) => {
      callback(event.event);
      if (event.event === 'original' && callback.mock.calls.length === 1) await finishOriginal.promise;
      await reply({ success: true, message: 'done' });
    });
    const consumer = rabbit.createConsumer.mock.calls.at(-1)?.[1];
    if (!consumer) throw new Error('Missing consumer');
    const publishing = queue.publish({ event: 'original' });
    const request = await sent.promise;
    const abort = new AbortController();
    const waiting = maintenance.acquireBackupMaintenance(abort.signal);
    const reply = async (body: unknown) => {
      response.resolve({ body });
    };
    const changed = Promise.resolve(consumer({ ...request, body: { event: 'changed' }, redelivered: false } as never, reply));
    const original = Promise.resolve(consumer({ ...request, redelivered: false } as never, reply));
    let release: (() => void) | undefined;
    let replay: Promise<unknown> | undefined;
    try {
      await vi.waitFor(() => expect(callback).toHaveBeenCalledExactlyOnceWith('original'));
      replay = Promise.resolve(consumer({ ...request, redelivered: true } as never, reply));
      await Promise.resolve();
      expect(callback).toHaveBeenCalledOnce();
      finishOriginal.resolve();
      await publishing;
      await original;
      release = await waiting;
      expect(callback).toHaveBeenCalledOnce();
      release();
      await Promise.all([changed, replay]);
      expect(callback.mock.calls.map((call) => call[0]).sort()).toEqual(['changed', 'original', 'original']);
    } finally {
      finishOriginal.resolve();
      abort.abort();
      (release ?? (await waiting.catch(() => undefined)))?.();
      await Promise.allSettled([publishing, original, changed, ...(replay ? [replay] : [])]);
      await factory.onModuleDestroy();
    }
  });

  it('waits for an active worker before closing resources exactly once', async () => {
    const factory = new QueueFactory(loggerService, configurationService);
    const queue = await factory.createQueue({ queueName: 'active', eventSchema: type({ event: 'string' }) });
    const worker = Promise.withResolvers<void>();
    const callback = vi.fn(async () => worker.promise);
    queue.onEvent(callback);
    const consumer = rabbit.createConsumer.mock.results[0]?.value;
    const handler = rabbit.createConsumer.mock.calls[0]?.[1];
    if (!consumer || !handler) throw new Error('Missing fixture');
    const running = handler({ body: { event: 'active' } } as Parameters<ConsumerHandler>[0], vi.fn());
    await vi.waitFor(() => expect(callback).toHaveBeenCalledOnce());
    const shutdown = factory.onModuleDestroy();
    expect(factory.onModuleDestroy()).toBe(shutdown);
    expect(await queue.publish({ event: 'later' })).toMatchObject({ success: false, message: expect.stringContaining('shutting down') });
    expect(consumer.close).not.toHaveBeenCalled();
    worker.resolve();
    await running;
    await shutdown;
    expect(consumer.close).toHaveBeenCalledOnce();
    expect(rabbit.close).toHaveBeenCalledOnce();
    expect(consumer.close.mock.invocationCallOrder[0]).toBeLessThan(rabbit.close.mock.invocationCallOrder[0] as number);
    expect(await handler({ body: { event: 'late' } } as Parameters<ConsumerHandler>[0], vi.fn())).toBe('defer');
    expect(callback).toHaveBeenCalledOnce();
    expect(() => queue.onEvent(vi.fn())).toThrow('shutting down');
    await expect(factory.createQueue({ queueName: 'late', eventSchema: type({ event: 'string' }) })).rejects.toThrow('shutting down');
  });

  it('keeps cross-queue RPC available to an admitted worker while rejecting outside dispatch', async () => {
    const factory = new QueueFactory(loggerService, configurationService);
    const source = await factory.createQueue({ queueName: 'source', eventSchema: type({ event: 'string' }) });
    const target = await factory.createQueue({ queueName: 'target', eventSchema: type({ event: 'string' }) });
    const continueWorker = Promise.withResolvers<void>();
    let childResult: unknown;
    source.onEvent(async () => {
      await continueWorker.promise;
      childResult = await target.publish({ event: 'child' });
    });
    const child = vi.fn(async (_data, reply) => reply({ success: true, message: 'child finished' }));
    target.onEvent(child);
    const sourceHandler = rabbit.createConsumer.mock.calls[0]?.[1];
    const targetHandler = rabbit.createConsumer.mock.calls[1]?.[1];
    if (!sourceHandler || !targetHandler) throw new Error('Missing fixture');
    rabbit.request.mockImplementation(async (_queue, body) => {
      let result: unknown;
      await targetHandler({ body } as Parameters<ConsumerHandler>[0], async (value) => {
        result = value;
      });
      return { body: result };
    });
    const running = sourceHandler({ body: { event: 'parent' } } as Parameters<ConsumerHandler>[0], vi.fn());
    await Promise.resolve();
    const stopping = factory.onModuleDestroy();
    expect(await target.publish({ event: 'outside' })).toMatchObject({ success: false });
    continueWorker.resolve();
    await running;
    await stopping;
    expect(childResult).toEqual({ success: true, message: 'child finished' });
    expect(child).toHaveBeenCalledOnce();
    expect(rabbit.request).toHaveBeenCalledOnce();
  });

  it('awaits an admitted RPC and the consumer close promise before closing the connection', async () => {
    const factory = new QueueFactory(loggerService, configurationService);
    const queue = await factory.createQueue({ queueName: 'pending', eventSchema: type({ event: 'string' }) });
    queue.onEvent(vi.fn());
    const consumer = rabbit.createConsumer.mock.results[0]?.value;
    if (!consumer) throw new Error('Missing fixture');
    const response = Promise.withResolvers<{ body: { success: boolean; message: string } }>();
    const consumerClosed = Promise.withResolvers<void>();
    rabbit.request.mockImplementationOnce(() => response.promise);
    consumer.close.mockImplementationOnce(() => consumerClosed.promise);
    const publishing = queue.publish({ event: 'admitted' });
    await vi.waitFor(() => expect(rabbit.request).toHaveBeenCalledOnce());
    const stopping = factory.onModuleDestroy();
    expect(consumer.close).not.toHaveBeenCalled();
    response.resolve({ body: { success: true, message: 'finished' } });
    expect(await publishing).toMatchObject({ success: true });
    await vi.waitFor(() => expect(consumer.close).toHaveBeenCalledOnce());
    expect(rabbit.close).not.toHaveBeenCalled();
    consumerClosed.resolve();
    await stopping;
    expect(rabbit.close).toHaveBeenCalledOnce();
  });

  it('does not report shutdown settled or close the connection when consumer closure fails', async () => {
    const factory = new QueueFactory(loggerService, configurationService);
    const queue = await factory.createQueue({ queueName: 'failure', eventSchema: type({ event: 'string' }) });
    queue.onEvent(vi.fn());
    const consumer = rabbit.createConsumer.mock.results[0]?.value;
    if (!consumer) throw new Error('Missing consumer');
    consumer.close.mockRejectedValueOnce(new Error('fixture consumer close failed'));
    await expect(factory.onModuleDestroy()).rejects.toThrow('consumer close failed');
    expect(rabbit.close).not.toHaveBeenCalled();
    expect(await queue.publish({ event: 'later' })).toMatchObject({ success: false });
  });

  it('cancels pending initialization and rejects queue creation without later resurrection', async () => {
    rabbit.ready = false;
    const factory = new QueueFactory(loggerService, configurationService);
    const pending = factory.createQueue({ queueName: 'pending', eventSchema: type({ event: 'string' }) });
    const rejection = expect(pending).rejects.toThrow();
    await factory.onModuleDestroy();
    await rejection;
    rabbit.ready = true;
    const connected = rabbit.on.mock.calls.find(([event]) => event === 'connection')?.[1];
    if (!connected) throw new Error('Missing connection listener');
    connected();
    expect(factory.isReady()).toBe(false);
    await expect(factory.initializeConnection()).rejects.toThrow('shutting down');
    expect(Connection).toHaveBeenCalledOnce();
    expect(rabbit.close).toHaveBeenCalledOnce();
    expect(rabbit.request).not.toHaveBeenCalled();
    expect(rabbit.createConsumer).not.toHaveBeenCalled();
  });

  it('uses the existing reconnecting connection and ignores connection events after shutdown', async () => {
    const factory = new QueueFactory(loggerService, configurationService);
    const disconnected = rabbit.on.mock.calls.find(([event]) => event === 'error')?.[1];
    const connected = rabbit.on.mock.calls.find(([event]) => event === 'connection')?.[1];
    if (!disconnected || !connected) throw new Error('Missing listeners');
    const lost = new Error('terminating connection due to administrator command');
    disconnected(lost);
    disconnected(lost);
    expect(loggerService.warn).toHaveBeenCalledExactlyOnceWith(expect.stringContaining(lost.message));
    expect(factory.isReady()).toBe(false);
    connected();
    expect(factory.isReady()).toBe(true);
    disconnected(lost);
    expect(loggerService.warn).toHaveBeenCalledTimes(2);
    connected();
    await factory.onModuleDestroy();
    disconnected(lost);
    connected();
    expect(factory.isReady()).toBe(false);
    expect(Connection).toHaveBeenCalledOnce();
    expect(rabbit.close).toHaveBeenCalledOnce();
  });

  it('gives a held queue its first work only when it is started', async () => {
    const factory = new QueueFactory(loggerService, configurationService);
    const queue = await factory.createQueue({ queueName: 'app-events-queue', eventSchema: type({ event: 'string' }), held: true });
    queue.onEvent(vi.fn());
    expect(rabbit.createConsumer).toHaveBeenCalledWith(expect.objectContaining({ queue: 'app-events-queue', held: true }), expect.any(Function));
    const consumer = rabbit.createConsumer.mock.results[0]?.value;
    expect(consumer?.start).not.toHaveBeenCalled();
    queue.start();
    expect(consumer?.start).toHaveBeenCalledOnce();
  });

  it.each([true, false])('passes broker redelivery state (%s) independently of the request body', async (redelivered) => {
    const factory = new QueueFactory(loggerService, configurationService);
    const queue = await factory.createQueue({ queueName: 'app-events-queue', eventSchema: type({ event: 'string' }) });
    const callback = vi.fn(async (_data, finish) => finish({ success: true, message: 'done' }));
    queue.onEvent(callback);
    const consumer = rabbit.createConsumer.mock.calls[0]?.[1];
    if (!consumer) throw new Error('Consumer was not registered');
    const body = { event: 'restore', redelivered: !redelivered };
    const reply = vi.fn().mockResolvedValue(undefined);
    await consumer({ body, redelivered } as Parameters<ConsumerHandler>[0], reply);
    expect(callback).toHaveBeenCalledExactlyOnceWith(body, expect.any(Function), { body, redelivered });
    expect(reply).toHaveBeenCalledExactlyOnceWith({ success: true, message: 'done' });
  });

  it('refuses ambiguous app replay but hands receipt-backed redelivery to the lifecycle engine', async () => {
    const factory = new QueueFactory(loggerService, configurationService);
    const queue = await factory.createQueue({ queueName: 'app-events-queue', eventSchema: type({ command: 'string' }) });
    const callback = vi.fn(async (_event, reply) => reply({ success: true, message: 'reconciled' }));
    queue.onEvent(callback);
    const worker = rabbit.createConsumer.mock.calls[0]?.[1];
    if (!worker) throw new Error('Missing worker');
    const reply = vi.fn().mockResolvedValue(undefined);
    for (const command of ['start', 'stop', 'restart', 'uninstall', 'backup']) {
      await worker({ body: { command }, redelivered: true }, reply);
      expect(reply).toHaveBeenLastCalledWith(expect.objectContaining({ success: false, statePreserved: true, operationBlocked: true }));
    }
    expect(callback).not.toHaveBeenCalled();
    for (const command of ['install', 'update', 'generate_env', 'restore', 'reset', 'backup']) {
      await worker({ body: { command, jobVersion: command === 'backup' ? 1 : undefined }, redelivered: true }, reply);
      expect(reply).toHaveBeenLastCalledWith({ success: true, message: 'reconciled' });
    }
    expect(callback).toHaveBeenCalledTimes(6);
    await factory.onModuleDestroy();
  });

  it('gives a command back untouched when its beginning cannot be recorded, but reports what fails afterwards', async () => {
    const factory = new QueueFactory(loggerService, configurationService);
    const queue = await factory.createQueue({ queueName: 'app-events-queue', eventSchema: type({ command: 'string' }), begins: true });
    expect(rabbit.createConsumer).not.toHaveBeenCalled();
    queue.onEvent(async (_event, _reply, delivery) => {
      await delivery?.begin?.();
      throw new Error('Compose failed');
    });
    expect(rabbit.createConsumer).toHaveBeenCalledWith(expect.objectContaining({ begins: true }), expect.any(Function));
    const worker = rabbit.createConsumer.mock.calls[0]?.[1];
    if (!worker) throw new Error('Missing worker');
    const reply = vi.fn().mockResolvedValue(undefined);
    const begin = vi.fn().mockRejectedValueOnce(new Error('Database unavailable')).mockResolvedValue(undefined);
    const request = { body: { command: 'start' }, redelivered: false, begin };
    await expect(worker(request, reply)).resolves.toBe('defer');
    expect(reply).not.toHaveBeenCalled();
    await worker(request, reply);
    expect(reply).toHaveBeenCalledExactlyOnceWith({ success: false, message: 'Compose failed' });
    await factory.onModuleDestroy();
  });

  it('checks ownership after admission and reports a failed reply write', async () => {
    const factory = new QueueFactory(loggerService, configurationService);
    const queue = await factory.createQueue({ queueName: 'active', eventSchema: type({ event: 'string' }) });
    const callback = vi.fn(async (_event, reply) => reply({ success: true, message: 'done' }));
    queue.onEvent(callback);
    const worker = rabbit.createConsumer.mock.calls[0]?.[1];
    if (!worker) throw new Error('Missing worker');
    const req = { body: { event: 'active' }, redelivered: false };
    const reply = vi.fn().mockRejectedValue(new Error('Lost storage'));
    await expect(worker({ ...req, verifyClaim: async () => false }, reply)).rejects.toThrow('expired');
    expect(callback).not.toHaveBeenCalled();
    await expect(worker({ ...req, verifyClaim: async () => true }, reply)).rejects.toThrow('Lost storage');
    expect(reply).toHaveBeenCalledOnce();
    await factory.onModuleDestroy();
  });

  it('keeps a timed-out app command unconfirmed so callers do not undo a running operation', async () => {
    const observer = { queued: vi.fn(), unconfirmed: vi.fn() };
    const factory = new QueueFactory(loggerService, configurationService);
    const queue = await factory.createQueue({ queueName: 'app-events-queue', eventSchema: type({ command: 'string' }), observer });
    rabbit.request.mockRejectedValueOnce(new QueueError('RPC_TIMEOUT', 'Still waiting'));
    const event = { command: 'uninstall' };
    await expect(queue.publish(event)).resolves.toMatchObject({ success: false, operationBlocked: true });
    expect(observer.unconfirmed).toHaveBeenCalledExactlyOnceWith(event);
    await factory.onModuleDestroy();
  });

  it('allows normal startup with queued work without a retained empty-queue preflight', async () => {
    const factory = new QueueFactory(loggerService, configurationService);
    const queue = await factory.createQueue({ queueName: 'app-events-queue', eventSchema: type({ event: 'string' }) });
    queue.onEvent(vi.fn());
    expect(rabbit.createConsumer).toHaveBeenCalledOnce();
    await factory.onModuleDestroy();
  });

  it('registers a repeatable event only once per queue and stops timers on shutdown', async () => {
    vi.useFakeTimers();
    const factory = new QueueFactory(loggerService, configurationService);
    const queue = await factory.createQueue({ queueName: 'repeat-fixture', eventSchema: type({ event: 'string' }) });
    queue.publishRepeatable({ event: 'refresh' }, '*/15 * * * *');
    queue.publishRepeatable({ event: 'refresh' }, '*/15 * * * *');
    expect(vi.getTimerCount()).toBe(1);
    const stopping = factory.onModuleDestroy();
    expect(vi.getTimerCount()).toBe(0);
    await stopping;
  });

  const _resumeQueues = async () => {
    vi.stubEnv('ORBIS_INSTALLER_TRANSACTION', 'f92e8862-38b5-4e81-bc84-f9131944872d');
    vi.stubEnv('ORBIS_INSTALLER_PHASE', 'resume');
    const factory = new QueueFactory(loggerService, configurationService);
    const queues = await Promise.all(
      ['app-events-queue', 'repo-queue', 'system-events-queue'].map(async (queueName) => {
        const queue = await factory.createQueue({ queueName, eventSchema: type({ event: 'string' }) });
        queue.onEvent(vi.fn());
        return queue;
      }),
    );
    return { factory, app: queues[0] as (typeof queues)[number] };
  };
});
