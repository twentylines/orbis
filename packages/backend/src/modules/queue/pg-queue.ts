import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { Client, Pool, type PoolConfig } from 'pg';

export const ConsumerStatus = {
  ACK: 0,
  REQUEUE: 1,
  DROP: 2,
  DEFER: 3,
} as const;

export type ConsumerStatusValue = (typeof ConsumerStatus)[keyof typeof ConsumerStatus];

export class QueueError extends Error {
  public readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'QueueError';
    this.code = code;
  }
}

export class QueueConnectionError extends QueueError {
  constructor(message: string) {
    super('CONNECTION_ERROR', message);
    this.name = 'QueueConnectionError';
  }
}

export type QueueDelivery = {
  body: unknown;
  headers?: Record<string, unknown>;
  redelivered: boolean;
  verifyClaim?: () => Promise<boolean>;
};

export type ConsumerHandler = (
  req: QueueDelivery,
  reply: (response: unknown) => Promise<void>,
) => Promise<ConsumerStatusValue | undefined> | Promise<void> | ConsumerStatusValue | void;

export type QueueConsumer = {
  start: () => void;
  close: () => Promise<void>;
};

export type QueueRPCClient = {
  send: (envelope: { routingKey: string; headers?: Record<string, unknown> }, body: unknown) => Promise<{ body: unknown }>;
  close: () => Promise<void>;
};

export type QueuePublisher = {
  send: (envelope: { exchange: string; routingKey: string; durable?: boolean }, body: unknown) => Promise<void>;
  close: () => Promise<void>;
};

export type PgQueueConnectionOptions = {
  host: string;
  port: number;
  user: string;
  password: string;
  database: string;
  leaseMs?: number;
  heartbeatMs?: number;
  pollFallbackMs?: number;
  poolFactory?: (config: PoolConfig) => PgPoolLike;
  clientFactory?: (config: PoolConfig) => PgClientLike;
};

export type PgQueryResult<T = Record<string, unknown>> = {
  rows: T[];
  rowCount?: number | null;
};

export type PgPoolLike = {
  query: <T = Record<string, unknown>>(text: string, values?: unknown[]) => Promise<PgQueryResult<T>>;
  end: () => Promise<void>;
  on?: (event: 'error', listener: (error: Error) => void) => unknown;
};

export type PgClientLike = {
  connect: () => Promise<void>;
  query: <T = Record<string, unknown>>(text: string, values?: unknown[]) => Promise<PgQueryResult<T>>;
  end: () => Promise<void>;
  on: {
    (event: 'error', listener: (error: Error) => void): unknown;
    (event: 'end', listener: () => void): unknown;
    (event: 'notification', listener: (message: { channel: string; payload?: string }) => void): unknown;
  };
  removeAllListeners?: (event?: string) => unknown;
};

type JobRow = {
  id: string;
  queue_name: string;
  payload: unknown;
  headers: Record<string, unknown> | null;
  attempts: number;
  max_attempts: number;
  locked_by: string;
};

type Waiter = {
  resolve: (value: { body: unknown }) => void;
  reject: (error: Error) => void;
  timer?: ReturnType<typeof setTimeout>;
};

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS orbis_queue_jobs (
  id UUID PRIMARY KEY,
  queue_name TEXT NOT NULL,
  payload JSONB NOT NULL,
  headers JSONB,
  status TEXT NOT NULL CHECK (status IN ('pending', 'processing', 'completed', 'failed')),
  attempts INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 3,
  locked_by TEXT,
  locked_at TIMESTAMPTZ,
  lease_expires_at TIMESTAMPTZ,
  result JSONB,
  error_message TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  completed_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_orbis_queue_jobs_claim
  ON orbis_queue_jobs (queue_name, status, created_at)
  WHERE status IN ('pending', 'processing');
`;

const CLAIM_SQL = `
WITH next_job AS (
  SELECT id
  FROM orbis_queue_jobs
  WHERE queue_name = $1
    AND (
      status = 'pending'
      OR (status = 'processing' AND lease_expires_at <= clock_timestamp())
    )
  ORDER BY created_at ASC, id ASC
  FOR UPDATE SKIP LOCKED
  LIMIT 1
)
UPDATE orbis_queue_jobs q
SET status = 'processing',
    attempts = q.attempts + 1,
    locked_by = $2,
    locked_at = NOW(),
    lease_expires_at = clock_timestamp() + ($3 * INTERVAL '1 millisecond'),
    updated_at = NOW()
FROM next_job
WHERE q.id = next_job.id
RETURNING q.id, q.queue_name, q.payload, q.headers, q.attempts, q.max_attempts, q.locked_by
`;

const OWNED = "id = $1 AND status = 'processing' AND locked_by = $2 AND lease_expires_at > clock_timestamp()";
type StoredReply = { id: string; status: 'completed' | 'failed'; result: unknown; error_message: string | null };

const VALID_QUEUE_NAME = /^[a-zA-Z0-9._-]{1,128}$/;

export class PgQueueConnection extends EventEmitter {
  public ready = false;
  private replyTimer?: ReturnType<typeof setTimeout>;
  private readonly leaseMs: number;
  private readonly heartbeatMs: number;
  private readonly pollFallbackMs: number;
  private readonly config: PoolConfig;
  private readonly poolFactory: (config: PoolConfig) => PgPoolLike;
  private readonly clientFactory: (config: PoolConfig) => PgClientLike;
  private pool: PgPoolLike | null = null;
  private listener: PgClientLike | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private cleanupTimer: ReturnType<typeof setInterval> | null = null;
  private closed = false;
  private readonly waiters = new Map<string, Waiter>();
  private readonly activeConsumers = new Map<string, Set<PgConsumerController>>();
  private readonly wakeListeners = new Map<string, Set<() => void>>();

  constructor(options: PgQueueConnectionOptions) {
    super();
    this.leaseMs = options.leaseMs ?? 60_000;
    this.heartbeatMs = options.heartbeatMs ?? Math.max(1, Math.floor(this.leaseMs / 4));
    this.pollFallbackMs = options.pollFallbackMs ?? 5_000;
    this.config = {
      host: options.host,
      port: options.port,
      user: options.user,
      password: options.password,
      database: options.database,
      max: 4,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 30_000,
    };
    this.poolFactory = options.poolFactory ?? ((cfg) => new Pool(cfg) as unknown as PgPoolLike);
    this.clientFactory = options.clientFactory ?? ((cfg) => new Client(cfg) as unknown as PgClientLike);
    void this.connect();
  }

  private async connect() {
    if (this.closed) return;
    try {
      if (!this.pool) {
        this.pool = this.poolFactory(this.config);
        this.pool.on?.('error', (error: unknown) => {
          if (this.closed) return;
          this.ready = false;
          this.scheduleReconnect();
          this.emit('error', error instanceof Error ? error : new QueueConnectionError(String(error)));
        });
      }
      await this.pool.query(SCHEMA_SQL);
      await this.startListener();
      if (this.closed || this.reconnectTimer) return;
      this.ready = true;
      this.emit('connection');
      this.scheduleCleanup();
      this.wakeAllQueues();
      void this.resolveFromDatabase([...this.waiters.keys()]);
    } catch (error) {
      if (this.closed) return;
      this.ready = false;
      this.emit('error', error instanceof Error ? error : new QueueConnectionError(String(error)));
      this.scheduleReconnect();
    }
  }

  private scheduleReconnect() {
    if (this.closed || this.reconnectTimer) return;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.connect();
    }, 1000);
    this.reconnectTimer.unref?.();
  }

  private scheduleCleanup() {
    if (this.closed || this.cleanupTimer) return;
    this.cleanupTimer = setInterval(() => {
      if (this.closed || !this.ready || !this.pool) return;
      void this.pool
        .query("DELETE FROM orbis_queue_jobs WHERE status IN ('completed', 'failed') AND completed_at < NOW() - INTERVAL '1 hour'")
        .catch(() => undefined);
    }, 10 * 60_000);
    this.cleanupTimer.unref?.();
  }

  private async startListener() {
    if (this.closed) return;
    if (this.listener) {
      try {
        this.listener.removeAllListeners?.();
        await this.listener.end();
      } catch {
        // Ignore teardown error from broken socket.
      }
      this.listener = null;
    }
    if (this.closed) return;
    const client = this.clientFactory({ ...this.config, application_name: 'orbis-queue-listener' });
    this.listener = client;
    client.on('error', (error: unknown) => {
      if (this.closed || this.listener !== client) return;
      this.ready = false;
      this.emit('error', error instanceof Error ? error : new QueueConnectionError(String(error)));
      this.scheduleReconnect();
    });
    client.on('end', () => {
      if (this.closed || this.listener !== client) return;
      this.ready = false;
      this.scheduleReconnect();
    });
    client.on('notification', (msg: unknown) => {
      if (this.closed || this.listener !== client || !msg || typeof msg !== 'object') return;
      const { channel, payload } = msg as { channel?: string; payload?: string };
      if (channel === 'orbis_queue_wake' && payload) {
        this.wakeQueue(payload);
      } else if (channel === 'orbis_queue_reply' && payload) {
        if (this.waiters.has(payload)) void this.resolveFromDatabase([payload]);
      }
    });
    await client.connect();
    await client.query('LISTEN orbis_queue_wake');
    await client.query('LISTEN orbis_queue_reply');
  }

  private wakeQueue(queueName: string) {
    const listeners = this.wakeListeners.get(queueName);
    if (!listeners) return;
    for (const wake of listeners) wake();
  }

  private wakeAllQueues() {
    for (const listeners of this.wakeListeners.values()) {
      for (const wake of listeners) wake();
    }
  }

  private scheduleReplyCheck() {
    if (this.closed || this.replyTimer || !this.waiters.size) return;
    this.replyTimer = setTimeout(async () => {
      await this.resolveFromDatabase([...this.waiters.keys()]);
      this.replyTimer = undefined;
      this.scheduleReplyCheck();
    }, this.pollFallbackMs);
    this.replyTimer.unref?.();
  }

  private async checkTimeout(jobId: string, timeout: number) {
    const waiter = this.waiters.get(jobId);
    if (!waiter) return;
    const expire = () => {
      if (this.waiters.delete(jobId)) waiter.reject(new QueueError('RPC_TIMEOUT', `Queue request timed out after ${timeout}ms.`));
    };
    // Bound the last durable check in case the pool is stalled.
    waiter.timer = setTimeout(expire, Math.min(timeout, 250));
    await this.resolveFromDatabase([jobId]);
    clearTimeout(waiter.timer);
    expire();
  }

  private async resolveFromDatabase(ids: string[]) {
    if (!ids.length || !this.pool) return;
    try {
      const { rows } = await this.pool.query<StoredReply>(
        `SELECT id, status, result, error_message FROM orbis_queue_jobs
         WHERE id = ANY($1::uuid[]) AND status IN ('completed', 'failed')`,
        [ids],
      );
      for (const row of rows) this.deliverResult(row);
    } catch {
      // LISTEN is a hint. Retry outstanding IDs on reconnect and on the next sweep.
    }
  }

  private deliverResult(row: StoredReply) {
    const body = row.status === 'completed' ? row.result : { success: false, message: row.error_message ?? 'Queue job failed.' };
    if (!this.settleWaiter(row.id, body)) return false;
    // Cleanup is independent of delivery. A failed delete leaves a terminal row for the sweeper.
    void this.pool?.query("DELETE FROM orbis_queue_jobs WHERE id = $1 AND status IN ('completed', 'failed')", [row.id]).catch(() => undefined);
    return true;
  }

  private notify(channel: 'orbis_queue_wake' | 'orbis_queue_reply', value: string) {
    // Both work and results have a durable fallback if the connection drops after commit.
    void this.pool?.query(`SELECT pg_notify('${channel}', $1)`, [value]).catch(() => undefined);
  }

  private settleWaiter(jobId: string, body: unknown) {
    const waiter = this.waiters.get(jobId);
    if (!waiter) return false;
    this.waiters.delete(jobId);
    if (waiter.timer) clearTimeout(waiter.timer);
    waiter.resolve({ body });
    return true;
  }

  private rejectAllWaiters(error: Error) {
    for (const [jobId, waiter] of this.waiters) {
      this.waiters.delete(jobId);
      if (waiter.timer) clearTimeout(waiter.timer);
      waiter.reject(error);
    }
  }

  public async queueDeclare(options: { queue: string; durable?: boolean; autoDelete?: boolean }): Promise<{
    queue: string;
    messageCount: number;
    consumerCount: number;
  }> {
    if (this.closed || !this.ready || !this.pool) {
      throw new QueueConnectionError('PostgreSQL queue connection is not ready.');
    }
    if (!VALID_QUEUE_NAME.test(options.queue)) {
      throw new QueueError('INVALID_QUEUE', `Invalid queue name: ${options.queue}`);
    }
    const res = await this.pool.query<{ message_count: number | string }>(
      "SELECT COUNT(*)::int AS message_count FROM orbis_queue_jobs WHERE queue_name = $1 AND status IN ('pending', 'processing')",
      [options.queue],
    );
    const count = res.rows[0]?.message_count;
    if (
      (typeof count !== 'number' && (typeof count !== 'string' || !/^\d+$/.test(count))) ||
      !Number.isSafeInteger(Number(count)) ||
      Number(count) < 0
    )
      throw new QueueError('INVALID_COUNT', 'Queue depth could not be verified.');
    const activeSet = this.activeConsumers.get(options.queue);
    let consumerCount = 0;
    if (activeSet) {
      for (const consumer of activeSet) {
        if (consumer.isRunning()) consumerCount++;
      }
    }
    return {
      queue: options.queue,
      messageCount: Number(count),
      consumerCount,
    };
  }

  public createPublisher(_options?: unknown): QueuePublisher {
    let closed = false;
    return {
      send: async (envelope, body) => {
        if (closed || this.closed) throw new QueueConnectionError('Queue publisher is closed.');
        // Local observers only. Do not broadcast app configuration via PostgreSQL NOTIFY.
        for (const listener of this.rawListeners('queue-event')) await listener.call(this, envelope, body);
      },
      close: async () => {
        closed = true;
      },
    };
  }

  public createRPCClient(options: { timeout?: number; confirm?: boolean; maxAttempts?: number; queues?: unknown[] }): QueueRPCClient {
    const defaultTimeout = options.timeout ?? 5 * 60_000;
    const maxAttempts = options.maxAttempts ?? 3;
    if (!Number.isSafeInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 2147483646) {
      throw new QueueError('INVALID_ATTEMPTS', 'Invalid queue attempt limit.');
    }
    let clientClosed = false;
    const clientWaiters = new Set<string>();

    return {
      send: async (envelope, body) => {
        if (clientClosed || this.closed || !this.ready || !this.pool) {
          throw new QueueConnectionError('Queue connection is not available.');
        }
        const queueName = envelope.routingKey;
        if (!VALID_QUEUE_NAME.test(queueName)) {
          throw new QueueError('INVALID_QUEUE', `Invalid queue name: ${queueName}`);
        }
        const jobId = randomUUID();
        const values = [jobId, queueName, JSON.stringify(body), envelope.headers ? JSON.stringify(envelope.headers) : null, maxAttempts];
        const waiterPromise = new Promise<{ body: unknown }>((resolve, reject) => {
          const waiter: Waiter = {
            resolve: (value) => {
              clientWaiters.delete(jobId);
              resolve(value);
            },
            reject: (err) => {
              clientWaiters.delete(jobId);
              reject(err);
            },
          };
          this.waiters.set(jobId, waiter);
          clientWaiters.add(jobId);
        });

        // Keep admission held until the INSERT settles, even if the caller disconnects meanwhile.
        const response = waiterPromise.catch((error: Error) => error);
        try {
          await this.pool.query(
            `INSERT INTO orbis_queue_jobs (id, queue_name, payload, headers, status, max_attempts)
             VALUES ($1, $2, $3::jsonb, $4::jsonb, 'pending', $5)`,
            values,
          );
          this.wakeQueue(queueName);
          this.notify('orbis_queue_wake', queueName);
          this.scheduleReplyCheck();
          const waiter = this.waiters.get(jobId);
          if (waiter && defaultTimeout > 0 && Number.isFinite(defaultTimeout)) {
            waiter.timer = setTimeout(() => void this.checkTimeout(jobId, defaultTimeout), defaultTimeout);
            waiter.timer.unref?.();
          }
        } catch (error) {
          const waiter = this.waiters.get(jobId);
          this.waiters.delete(jobId);
          waiter?.reject(error instanceof QueueError ? error : new QueueConnectionError(error instanceof Error ? error.message : String(error)));
        }
        const result = await response;
        if (result instanceof Error) throw result;
        return result;
      },
      close: async () => {
        clientClosed = true;
        for (const jobId of [...clientWaiters]) {
          const waiter = this.waiters.get(jobId);
          if (waiter) {
            this.waiters.delete(jobId);
            if (waiter.timer) clearTimeout(waiter.timer);
            waiter.reject(new QueueConnectionError('Queue client closed.'));
          }
        }
        clientWaiters.clear();
      },
    };
  }

  public createConsumer(options: { queue: string; concurrency?: number; queueOptions?: unknown }, handler: ConsumerHandler): QueueConsumer {
    const queueName = options.queue;
    if (!VALID_QUEUE_NAME.test(queueName)) {
      throw new QueueError('INVALID_QUEUE', `Invalid queue name: ${queueName}`);
    }
    const concurrency = Math.max(1, options.concurrency ?? 1);
    const controller = new PgConsumerController(this, queueName, concurrency, handler);
    let set = this.activeConsumers.get(queueName);
    if (!set) {
      set = new Set();
      this.activeConsumers.set(queueName, set);
    }
    set.add(controller);
    controller.start();
    return {
      start: () => controller.start(),
      close: () => controller.close(),
    };
  }

  /** @internal */
  public _registerWake(queueName: string, callback: () => void) {
    let set = this.wakeListeners.get(queueName);
    if (!set) {
      set = new Set();
      this.wakeListeners.set(queueName, set);
    }
    set.add(callback);
    return () => {
      set?.delete(callback);
      if (set && set.size === 0) this.wakeListeners.delete(queueName);
    };
  }

  /** @internal */
  public async _claimNext(queueName: string): Promise<JobRow | null> {
    if (this.closed || !this.ready || !this.pool) return null;
    const { rows } = await this.pool.query<JobRow>(CLAIM_SQL, [queueName, randomUUID(), this.leaseMs]);
    const job = rows[0];
    if (!job) return null;
    if (job.attempts > job.max_attempts) {
      await this._failJob(job, 'Queue attempt limit reached. Check the operation before retrying.');
      this.wakeQueue(queueName);
      return null;
    }
    return job;
  }

  /** @internal */
  public async _renewLease(job: JobRow): Promise<boolean> {
    if (!this.pool) return false;
    const { rowCount } = await this.pool.query(
      `UPDATE orbis_queue_jobs
       SET lease_expires_at = clock_timestamp() + ($3 * INTERVAL '1 millisecond'), updated_at = NOW()
       WHERE ${OWNED}`,
      [job.id, job.locked_by, this.leaseMs],
    );
    return rowCount === 1;
  }

  private async finalize(job: JobRow, status: 'completed' | 'failed', response: unknown, message: string | null) {
    if (!this.pool) return false;
    const { rows } = await this.pool.query<StoredReply>(
      `UPDATE orbis_queue_jobs
       SET status = $3, result = $4::jsonb, error_message = $5, completed_at = NOW(), updated_at = NOW(),
           locked_by = NULL, locked_at = NULL, lease_expires_at = NULL
       WHERE ${OWNED}
       RETURNING id, status, result, error_message`,
      [job.id, job.locked_by, status, JSON.stringify(response), message],
    );
    const saved = rows[0];
    if (!saved) return false;
    if (!this.deliverResult(saved)) this.notify('orbis_queue_reply', saved.id);
    return true;
  }

  /** @internal */
  public _completeJob(job: JobRow, response: unknown) {
    return this.finalize(job, 'completed', response, null);
  }

  /** @internal */
  public async _failJob(job: JobRow, errorMessage: string, retryable = false) {
    if (retryable && job.attempts < job.max_attempts) return this.returnToQueue(job, errorMessage);
    return this.finalize(job, 'failed', null, errorMessage);
  }

  /** @internal */
  public _requeueJob(job: JobRow) {
    // Shutdown deferrals occur before the handler runs. Only those can restore the attempt.
    return this.returnToQueue(job, null);
  }

  private async returnToQueue(job: JobRow, error: string | null) {
    if (!this.pool) return false;
    const { rowCount } = await this.pool.query(
      `UPDATE orbis_queue_jobs
       SET status = 'pending',
           attempts = CASE WHEN $3::text IS NULL THEN GREATEST(0, attempts - 1) ELSE attempts END,
           error_message = $3, locked_by = NULL, locked_at = NULL, lease_expires_at = NULL, updated_at = NOW()
       WHERE ${OWNED}`,
      [job.id, job.locked_by, error],
    );
    return rowCount === 1;
  }

  /** @internal */
  public _workerError(error: unknown) {
    if (!this.closed) this.emit('worker-error', error);
  }

  /** @internal */
  public get _heartbeatMs() {
    return this.heartbeatMs;
  }

  /** @internal */
  public get _pollFallbackMs() {
    return this.pollFallbackMs;
  }

  public async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.ready = false;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.replyTimer) clearTimeout(this.replyTimer);
    if (this.cleanupTimer) {
      clearInterval(this.cleanupTimer);
      this.cleanupTimer = null;
    }
    const consumers: PgConsumerController[] = [];
    for (const set of this.activeConsumers.values()) {
      for (const c of set) consumers.push(c);
    }
    await Promise.allSettled(consumers.map((c) => c.close()));
    this.activeConsumers.clear();
    this.rejectAllWaiters(new QueueConnectionError('Queue connection closed.'));
    if (this.listener) {
      try {
        this.listener.removeAllListeners?.();
        await this.listener.end();
      } catch {
        // Ignore teardown errors.
      }
      this.listener = null;
    }
    if (this.pool) {
      try {
        await this.pool.end();
      } catch {
        // Ignore teardown errors.
      }
      this.pool = null;
    }
  }
}

class PgConsumerController {
  private running = false;
  private pumping?: Promise<void>;
  private pumpAgain = false;
  private readonly inFlight = new Set<Promise<void>>();
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private unregisterWake: (() => void) | null = null;

  constructor(
    private readonly broker: PgQueueConnection,
    private readonly queueName: string,
    private readonly concurrency: number,
    private readonly handler: ConsumerHandler,
  ) {}

  public isRunning() {
    return this.running;
  }

  public start() {
    if (this.running) return;
    this.running = true;
    this.unregisterWake = this.broker._registerWake(this.queueName, () => this.triggerPump());
    this.pollTimer = setInterval(() => this.triggerPump(), this.broker._pollFallbackMs);
    this.pollTimer.unref?.();
    this.triggerPump();
  }

  public async close(): Promise<void> {
    this.running = false;
    this.unregisterWake?.();
    this.unregisterWake = null;
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    await this.pumping;
    if (this.inFlight.size > 0) {
      await Promise.allSettled([...this.inFlight]);
    }
  }

  private triggerPump() {
    if (!this.running || !this.broker.ready || this.inFlight.size >= this.concurrency) return;
    if (this.pumping) {
      this.pumpAgain = true;
      return;
    }
    this.pumping = this.pump();
  }

  private async pump() {
    try {
      do {
        this.pumpAgain = false;
        while (this.running && this.broker.ready && this.inFlight.size < this.concurrency) {
          let job: JobRow | null = null;
          try {
            job = await this.broker._claimNext(this.queueName);
          } catch (error) {
            this.broker._workerError(error);
            break;
          }
          if (!job) break;
          if (!this.running || !this.broker.ready) {
            await this.broker._requeueJob(job).catch((error) => this.broker._workerError(error));
            break;
          }
          const task = this.execute(job).catch((error) => this.broker._workerError(error));
          this.inFlight.add(task);
          void task.finally(() => {
            this.inFlight.delete(task);
            if (this.running) this.triggerPump();
          });
        }
      } while (this.pumpAgain && this.running && this.inFlight.size < this.concurrency);
    } finally {
      this.pumping = undefined;
    }
  }

  private async execute(job: JobRow): Promise<void> {
    let completion: Promise<void> | undefined;
    let renewing = false;
    const heartbeat = setInterval(async () => {
      if (renewing || completion) return;
      renewing = true;
      try {
        if (!(await this.broker._renewLease(job))) clearInterval(heartbeat);
      } catch (error) {
        this.broker._workerError(error);
      } finally {
        renewing = false;
      }
    }, this.broker._heartbeatMs);
    heartbeat.unref?.();

    const reply = (response: unknown) => {
      completion ??= this.broker._completeJob(job, response).then((saved) => {
        if (!saved) throw new QueueError('STALE_CLAIM', 'Queue job ownership expired.');
      });
      return completion;
    };

    try {
      const status = await this.handler(
        {
          body: job.payload,
          headers: job.headers ?? undefined,
          redelivered: job.attempts > 1,
          verifyClaim: () => this.broker._renewLease(job),
        },
        reply,
      );
      if (completion) await completion;
      else if (status === ConsumerStatus.DEFER) await this.broker._requeueJob(job);
      else if (status === ConsumerStatus.REQUEUE) await this.broker._failJob(job, 'Queue retry limit reached.', true);
      else if (status === ConsumerStatus.DROP) await this.broker._failJob(job, 'Queue delivery was rejected.');
      else await reply({ success: true, message: '' });
    } catch (error) {
      // An ambiguous commit must never be overwritten with a second outcome.
      if (completion) throw error;
      await this.broker._failJob(job, error instanceof Error ? error.message : String(error));
    } finally {
      clearInterval(heartbeat);
    }
  }
}
