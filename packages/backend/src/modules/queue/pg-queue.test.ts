import { EventEmitter, once } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { PgQueueConnection, type PgQueueConnectionOptions, type PgClientLike, type PgPoolLike, type PgQueryResult } from './pg-queue';

type StoredJob = {
  id: string;
  queue_name: string;
  payload: unknown;
  headers: Record<string, unknown> | null;
  status: 'pending' | 'processing' | 'completed' | 'failed';
  attempts: number;
  max_attempts: number;
  locked_by: string | null;
  lease_expires_at: number | null;
  result: unknown;
  error_message: string | null;
  created_at: number;
  completed_at: number | null;
};

function createFakePg() {
  const jobs = new Map<string, StoredJob>();
  const clients: (EventEmitter & PgClientLike)[] = [];
  let seq = 0;
  const faults = { begin: false, notify: false, finalize: false, cleanup: false, lookup: false };

  const pool: PgPoolLike = {
    query: async <T = Record<string, unknown>>(text: string, values: unknown[] = []): Promise<PgQueryResult<T>> => {
      const sql = text.trim();
      if (faults.notify && sql.startsWith('SELECT pg_notify')) throw new Error('Lost notification');
      if (sql.startsWith('CREATE TABLE')) return { rows: [] };
      if (sql.startsWith('INSERT INTO orbis_queue_jobs')) {
        const [id, queue_name, payload, headers, max_attempts] = values as [string, string, string, string | null, number];
        jobs.set(id, {
          id,
          queue_name,
          payload: JSON.parse(payload),
          headers: headers ? JSON.parse(headers) : null,
          status: 'pending',
          attempts: 0,
          max_attempts,
          locked_by: null,
          lease_expires_at: null,
          result: null,
          error_message: null,
          created_at: ++seq,
          completed_at: null,
        });
        return { rows: [], rowCount: 1 };
      }
      if (sql.startsWith("SELECT pg_notify('orbis_queue_wake'")) {
        const payload = String(values[0] ?? '');
        for (const client of clients) client.emit('notification', { channel: 'orbis_queue_wake', payload });
        return { rows: [] };
      }
      if (sql.startsWith("SELECT pg_notify('orbis_queue_reply'")) {
        const payload = String(values[0] ?? '');
        for (const client of clients) client.emit('notification', { channel: 'orbis_queue_reply', payload });
        return { rows: [] };
      }
      if (sql.startsWith('WITH next_job AS')) {
        const [queueName, workerId, leaseMs, attempt] = values as [string, string, number, number];
        const now = Date.now();
        const eligible = [...jobs.values()]
          .filter(
            (job) =>
              job.queue_name === queueName &&
              (job.status === 'pending' || (job.status === 'processing' && job.lease_expires_at !== null && job.lease_expires_at < now)),
          )
          .sort((a, b) => a.created_at - b.created_at);
        const picked = eligible[0];
        if (!picked) return { rows: [] };
        picked.status = 'processing';
        picked.attempts += attempt;
        picked.locked_by = workerId;
        picked.lease_expires_at = now + leaseMs;
        return {
          rows: [
            {
              id: picked.id,
              queue_name: picked.queue_name,
              payload: picked.payload,
              headers: picked.headers,
              attempts: picked.attempts,
              max_attempts: picked.max_attempts,
              locked_by: picked.locked_by,
              result: picked.result,
            } as unknown as T,
          ],
        };
      }
      if (sql.startsWith('SELECT COUNT(*)::int AS message_count')) {
        const [queueName] = values as [string];
        const count = [...jobs.values()].filter(
          (job) => job.queue_name === queueName && (job.status === 'pending' || job.status === 'processing'),
        ).length;
        return { rows: [{ message_count: count } as unknown as T] };
      }
      if (sql === "UPDATE orbis_queue_jobs SET lease_expires_at = clock_timestamp() WHERE status = 'processing'") {
        for (const job of jobs.values()) if (job.status === 'processing') job.lease_expires_at = Date.now() - 1;
        return { rows: [] };
      }
      if (sql.startsWith('UPDATE orbis_queue_jobs')) {
        expect(sql).toContain("WHERE id = $1 AND status = 'processing' AND locked_by = $2 AND lease_expires_at > clock_timestamp()");
        const [id, token, value, result, error] = values;
        const job = jobs.get(String(id));
        if (!job || job.status !== 'processing' || job.locked_by !== token || (job.lease_expires_at ?? 0) <= Date.now()) {
          return { rows: [], rowCount: 0 };
        }
        if (sql.includes('SET lease_expires_at =')) {
          job.lease_expires_at = Date.now() + Number(value);
          return { rows: [], rowCount: 1 };
        }
        if (sql.includes('SET attempts = attempts + 1')) {
          if (faults.begin) throw new Error('Storage failed');
          job.attempts++;
          return { rows: [], rowCount: 1 };
        }
        if (sql.includes("SET status = 'pending'")) {
          job.status = 'pending';
          job.attempts = Math.max(0, job.attempts - Number(value));
          job.locked_by = null;
          job.lease_expires_at = null;
          return { rows: [], rowCount: 1 };
        }
        if (sql.includes('SET status = $3')) {
          if (faults.finalize) throw new Error('Storage failed');
          job.status = value as StoredJob['status'];
          job.result = JSON.parse(String(result));
          job.error_message = error as string | null;
          job.completed_at = Date.now();
          job.locked_by = null;
          job.lease_expires_at = null;
          return { rows: [job as T], rowCount: 1 };
        }
      }
      if (sql.startsWith('DELETE FROM orbis_queue_jobs WHERE id = $1')) {
        if (faults.cleanup) throw new Error('Storage failed');
        jobs.delete(String(values[0]));
        return { rows: [] };
      }
      if (sql.startsWith('DELETE FROM orbis_queue_jobs WHERE status IN')) return { rows: [] };
      if (sql.startsWith('SELECT id, status, result, error_message')) {
        if (faults.lookup) throw new Error('Database unavailable');
        return {
          rows: [...jobs.values()].filter((job) => (values[0] as string[]).includes(job.id) && ['completed', 'failed'].includes(job.status)) as T[],
        };
      }
      throw new Error(`Unexpected SQL in test: ${sql}`);
    },
    end: vi.fn().mockResolvedValue(undefined),
    on: vi.fn(),
  };

  const clientFactory = (): PgClientLike => {
    const emitter = new EventEmitter();
    const client = Object.assign(emitter, {
      connect: vi.fn().mockResolvedValue(undefined),
      query: vi.fn(async (sql: string) => {
        if (!sql.startsWith('SELECT DISTINCT queue_name')) return { rows: [] };
        const ready = [...jobs.values()].filter(
          (job) => job.status === 'pending' || (job.status === 'processing' && (job.lease_expires_at ?? Number.POSITIVE_INFINITY) <= Date.now()),
        );
        return { rows: [...new Set(ready.map((job) => job.queue_name))].map((queue_name) => ({ queue_name })) };
      }),
      end: vi.fn().mockResolvedValue(undefined),
    }) as PgClientLike & EventEmitter;
    clients.push(client);
    return client;
  };

  const connect = async (options: Partial<PgQueueConnectionOptions> = {}) => {
    const broker = new PgQueueConnection({
      host: 'localhost',
      port: 5432,
      user: 'tipi',
      password: 'secret',
      database: 'tipi',
      poolFactory: () => pool,
      clientFactory,
      ...options,
    });
    await once(broker, 'connection');
    return broker;
  };
  return { jobs, clients, connect, faults };
}

describe('PgQueueConnection', () => {
  it('enqueues durably, claims with SKIP LOCKED, replies via RPC, and cleans up completed rows', async () => {
    const fake = createFakePg();
    const broker = await fake.connect();

    const received: unknown[] = [];
    const consumer = broker.createConsumer({ queue: 'app-events-queue', concurrency: 2 }, async (req, reply) => {
      received.push(req);
      await reply({ success: true, message: `handled:${(req.body as { id: string }).id}` });
    });

    const response = await broker.request('app-events-queue', { id: 'abc' }, { headers: { trace: '1' }, timeout: 5000 });
    expect(response).toEqual({ body: { success: true, message: 'handled:abc' } });
    expect(received).toEqual([
      { body: { id: 'abc' }, headers: { trace: '1' }, redelivered: false, saveCheckpoint: expect.any(Function), verifyClaim: expect.any(Function) },
    ]);
    expect(fake.jobs.size).toBe(0);

    await consumer.close();
    await broker.close();
  });

  it('returns deferred work, enforces concurrency, and redelivers after lease expiry', async () => {
    const fake = createFakePg();
    const broker = await fake.connect({ leaseMs: 250, heartbeatMs: 5000, pollFallbackMs: 25 });

    fake.jobs.set('11111111-1111-4111-8111-111111111111', {
      id: '11111111-1111-4111-8111-111111111111',
      queue_name: 'repo-queue',
      payload: { command: 'update_all' },
      headers: null,
      status: 'processing',
      attempts: 1,
      max_attempts: 3,
      locked_by: 'dead-worker',
      lease_expires_at: Date.now() - 1000,
      result: null,
      error_message: null,
      created_at: 1,
      completed_at: null,
    });

    let active = 0;
    let peak = 0;
    let deferred = false;
    const deliveries: { body: unknown; redelivered: boolean }[] = [];
    const consumer = broker.createConsumer({ queue: 'repo-queue', concurrency: 1 }, async (req, reply) => {
      active++;
      peak = Math.max(peak, active);
      try {
        if (!deferred) {
          deferred = true;
          return 'defer';
        }
        deliveries.push({ body: req.body, redelivered: req.redelivered });
        await new Promise((r) => setTimeout(r, 15));
        await reply({ success: true, message: 'ok' });
      } finally {
        active--;
      }
    });

    await vi.waitFor(() => expect(deliveries).toHaveLength(1));
    expect(deliveries[0]).toEqual({ body: { command: 'update_all' }, redelivered: true });
    expect(peak).toBe(1);

    await consumer.close();
    await broker.close();
  });

  it.each([true, false])('continues the work of a killed Orbis at once only when it is the only one: %s', async (onlyOne) => {
    const fake = createFakePg();
    const id = '11111111-1111-4111-8111-111111111111';
    fake.jobs.set(id, {
      id,
      queue_name: 'repo-queue',
      payload: { command: 'update_all' },
      headers: null,
      status: 'processing',
      attempts: 1,
      max_attempts: 3,
      locked_by: 'killed',
      lease_expires_at: Date.now() + 60_000,
      result: null,
      error_message: null,
      created_at: 1,
      completed_at: null,
    });
    const broker = await fake.connect({ onlyOne });
    expect((await broker._claimNext('repo-queue'))?.id).toBe(onlyOne ? id : undefined);
    await broker.close();
  });

  it('rejects with RPC_TIMEOUT when no consumer answers before timeout', async () => {
    const fake = createFakePg();
    const broker = await fake.connect();

    await expect(broker.request('system-events-queue', { command: 'sync_app_statuses' }, { timeout: 30 })).rejects.toMatchObject({
      name: 'QueueError',
      code: 'RPC_TIMEOUT',
    });
    expect([...fake.jobs.values()]).toMatchObject([{ status: 'pending' }]);

    await broker.close();
  });
});

it.each(['error', 'end'])('reconnects after the listener reports %s and reports only real errors', async (event) => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const fake = createFakePg();
  const broker = await fake.connect();
  try {
    const errors = vi.fn();
    broker.on('error', errors);
    const [listener] = fake.clients;
    if (!listener) throw new Error('Missing listener');
    listener.emit(event, ...(event === 'error' ? ['Socket lost'] : []));
    expect(broker.ready).toBe(false);
    await expect(broker.request('repo-queue', {})).rejects.toThrow('not available');
    expect(errors.mock.calls.flat().map(String)).toEqual(event === 'error' ? ['QueueConnectionError: Socket lost'] : []);
    const connected = once(broker, 'connection');
    await vi.advanceTimersByTimeAsync(1000);
    await connected;
    expect(broker.ready).toBe(true);
    expect(fake.clients).toHaveLength(2);
    listener.emit('error', new Error('The old socket'));
    expect(broker.ready).toBe(true);
  } finally {
    await broker.close();
    vi.useRealTimers();
  }
});

describe('PostgreSQL claim ownership and durable replies', () => {
  const queue = 'app-events-queue';
  async function claim(broker: PgQueueConnection) {
    const job = await broker._claimNext(queue);
    if (!job) throw new Error('Missing job');
    return job;
  }

  it('fences expired claims before and after the same worker reclaims the row', async () => {
    const fake = createFakePg();
    const broker = await fake.connect();
    try {
      const result = broker.request(queue, {});
      const first = await claim(broker);
      const stored = fake.jobs.get(first.id);
      if (!stored) throw new Error('Missing row');
      stored.lease_expires_at = Date.now() - 1;
      const stale = async () => {
        expect(await broker._renewLease(first)).toBe(false);
        expect(await broker._completeJob(first, { success: true })).toBe(false);
        expect(await broker._failJob(first, 'old')).toBe(false);
        expect(await broker._requeueJob(first)).toBe(false);
      };
      await stale();
      const second = await claim(broker);
      expect(first.id).toBe(second.id);
      expect(first.locked_by).not.toBe(second.locked_by);
      await stale();
      expect(stored).toMatchObject({ attempts: 2, status: 'processing', locked_by: second.locked_by });
      expect(await broker._renewLease(second)).toBe(true);
      expect(await broker._failJob(second, 'current')).toBe(true);
      await expect(result).resolves.toEqual({ body: { success: false, message: 'current' } });
    } finally {
      await broker.close();
    }
  });

  it.each(['complete', 'fail'])('does not settle a %s reply before commit or redeliver after failed cleanup', async (method) => {
    const fake = createFakePg();
    const broker = await fake.connect();
    try {
      const settled = vi.fn();
      const result = broker.request(queue, {}).then(settled);
      const job = await claim(broker);
      fake.faults.finalize = true;
      await expect(method === 'complete' ? broker._completeJob(job, { success: true }) : broker._failJob(job, 'old')).rejects.toThrow(
        'Storage failed',
      );
      expect(settled).not.toHaveBeenCalled();
      expect(fake.jobs.get(job.id)?.status).toBe('processing');
      fake.faults.finalize = false;
      fake.faults.cleanup = true;
      expect(await broker._completeJob(job, { success: false, message: 'saved' })).toBe(true);
      await result;
      expect(settled).toHaveBeenCalledExactlyOnceWith({ body: { success: false, message: 'saved' } });
      expect(fake.jobs.get(job.id)?.status).toBe('completed');
      expect(await broker._claimNext(queue)).toBeNull();
    } finally {
      await broker.close();
    }
  });

  it('delivers a failure across workers even if both notifications fail and the first result lookup fails', async () => {
    const fake = createFakePg();
    fake.faults.notify = true;
    const caller = await fake.connect({ pollFallbackMs: 10 });
    const worker = await fake.connect();
    try {
      const result = caller.request(queue, {}, { timeout: 1000 });
      const first = await claim(worker);
      fake.faults.lookup = true;
      expect(await worker._failJob(first, 'done')).toBe(true);
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(fake.jobs.get(first.id)?.status).toBe('failed');
      fake.faults.lookup = false;
      await expect(result).resolves.toEqual({ body: { success: false, message: 'done' } });
      expect(fake.jobs.size).toBe(0);
    } finally {
      await Promise.all([caller.close(), worker.close()]);
    }
  });

  it('hardly asks the database while nothing happens, and still finds a job nobody announced', async () => {
    const fake = createFakePg();
    const broker = await fake.connect({ pollFallbackMs: 5, leaseMs: 100 });
    try {
      const handler = vi.fn(async (_job: unknown, reply: (response: unknown) => Promise<void>) => reply({ success: true, message: 'done' }));
      const claims = vi.spyOn(broker, '_claimNext');
      broker.createConsumer({ queue }, handler);
      broker.createConsumer({ queue: 'repo-queue' }, handler);
      await new Promise((resolve) => setTimeout(resolve, 250));
      claims.mockClear();
      const [listener] = fake.clients;
      if (!listener) throw new Error('Missing listener');
      const queries = vi.mocked(listener.query);
      queries.mockClear();
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(queries.mock.calls.length).toBeGreaterThanOrEqual(1);
      expect(queries.mock.calls.length).toBeLessThanOrEqual(4);
      expect(claims).not.toHaveBeenCalled();

      vi.spyOn(broker as unknown as { wakeQueue: () => void }, 'wakeQueue').mockImplementationOnce(() => undefined);
      fake.faults.notify = true;
      await expect(broker.request(queue, {})).resolves.toMatchObject({ body: { success: true } });
    } finally {
      await broker.close();
    }
  });

  it('tries to claim jobs directly if the shared check fails', async () => {
    const fake = createFakePg();
    const broker = await fake.connect({ pollFallbackMs: 20 });
    try {
      const [listener] = fake.clients;
      if (!listener) throw new Error('Missing listener');
      vi.mocked(listener.query).mockRejectedValueOnce(new Error('Check failed'));
      const claims = vi.spyOn(broker, '_claimNext');
      broker.createConsumer({ queue }, vi.fn());
      claims.mockClear();
      await vi.waitFor(() => expect(claims).toHaveBeenCalled());
    } finally {
      await broker.close();
    }
  });

  it('never invokes a handler after the last permitted attempt expired', async () => {
    const fake = createFakePg();
    const broker = await fake.connect();
    try {
      const result = broker.request(queue, {});
      const first = await claim(broker);
      const stored = fake.jobs.get(first.id);
      if (!stored) throw new Error('Missing row');
      Object.assign(stored, { attempts: stored.max_attempts, lease_expires_at: Date.now() - 1 });
      const handler = vi.fn();
      broker.createConsumer({ queue }, handler);
      await expect(result).resolves.toMatchObject({ body: { success: false, message: expect.stringContaining('attempt limit') } });
      expect(handler).not.toHaveBeenCalled();
    } finally {
      await broker.close();
    }
  });

  it('counts an attempt of a consumer that begins only once it has begun', async () => {
    const fake = createFakePg();
    const broker = await fake.connect({ pollFallbackMs: 5 });
    try {
      const result = broker.request(queue, {});
      const lost = await broker._claimNext(queue, true);
      const stored = fake.jobs.get(lost?.id ?? '');
      if (!lost || !stored) throw new Error('Missing row');
      expect(stored.attempts).toBe(0);
      stored.lease_expires_at = Date.now() - 1;

      const deliveries: boolean[] = [];
      broker.createConsumer({ queue, begins: true }, async ({ redelivered, begin }, reply) => {
        deliveries.push(redelivered);
        if (deliveries.length === 1) return 'defer';
        await begin?.();
        if (deliveries.length === 2) {
          stored.lease_expires_at = Date.now() - 1;
          throw new Error('This process is gone');
        }
        await reply({ success: true, message: 'done' });
      });
      await expect(result).resolves.toEqual({ body: { success: true, message: 'done' } });
      expect(deliveries).toEqual([false, false, true]);
      expect(stored.attempts).toBe(2);
    } finally {
      await broker.close();
    }
  });

  it('keeps the attempt limit for a consumer that begins, and does not let a lost claim begin', async () => {
    const fake = createFakePg();
    const broker = await fake.connect();
    try {
      const result = broker.request(queue, {});
      const first = await broker._claimNext(queue, true);
      const stored = fake.jobs.get(first?.id ?? '');
      if (!first || !stored) throw new Error('Missing row');
      stored.lease_expires_at = Date.now() - 1;
      await expect(broker._beginJob(first)).rejects.toMatchObject({ code: 'STALE_CLAIM' });
      stored.attempts = stored.max_attempts;
      expect(await broker._claimNext(queue, true)).toBeNull();
      await expect(result).resolves.toMatchObject({ body: { success: false, message: expect.stringContaining('attempt limit') } });
    } finally {
      await broker.close();
    }
  });

  it('waits for a concurrent claim to be returned without spending an attempt when the controller pauses', async () => {
    const fake = createFakePg();
    const broker = await fake.connect();
    try {
      const result = broker.request(queue, {});
      const started = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const claimNext = broker._claimNext.bind(broker);
      vi.spyOn(broker, '_claimNext').mockImplementationOnce(async (name) => {
        const job = await claimNext(name);
        started.resolve();
        await release.promise;
        return job;
      });
      const handler = vi.fn();
      const consumer = broker.createConsumer({ queue }, handler);
      await started.promise;
      const closed = vi.fn();
      const closing = consumer.close().then(closed);
      await Promise.resolve();
      expect(closed).not.toHaveBeenCalled();
      release.resolve();
      await closing;
      expect(handler).not.toHaveBeenCalled();
      expect([...fake.jobs.values()]).toMatchObject([{ status: 'pending', attempts: 0 }]);
      consumer.start();
      await expect(result).resolves.toMatchObject({ body: { success: true } });
      expect(handler).toHaveBeenCalledOnce();
    } finally {
      await broker.close();
    }
  });
});
