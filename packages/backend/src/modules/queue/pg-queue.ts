import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { Client, Pool, type PoolConfig } from 'pg';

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
  /** An earlier attempt had begun. */
  redelivered: boolean;
  /** Records for good that this attempt begins. Only a consumer that `begins` has it, and nothing may change before. */
  begin?: () => Promise<void>;
  /** What an earlier attempt of the same job saved. */
  checkpoint?: unknown;
  saveCheckpoint?: (value: unknown) => Promise<void>;
  verifyClaim?: () => Promise<boolean>;
};

/** A deferred job goes back to the queue without spending an attempt. */
export type ConsumerHandler = (
  req: QueueDelivery,
  reply: (response: unknown) => Promise<void>,
) => Promise<'defer' | undefined> | Promise<void> | 'defer' | void;

export type PgQueueConnectionOptions = {
  host: string;
  port: number;
  user: string;
  password: string;
  database: string;
  /** Only one Orbis runs, so whatever is still claimed when it starts belongs to one that was killed. */
  onlyOne?: boolean;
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
};

type JobRow = {
  id: string;
  queue_name: string;
  payload: unknown;
  headers: Record<string, unknown> | null;
  attempts: number;
  max_attempts: number;
  locked_by: string;
  result: unknown;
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
    attempts = q.attempts + $4,
    locked_by = $2,
    locked_at = NOW(),
    lease_expires_at = clock_timestamp() + ($3 * INTERVAL '1 millisecond'),
    updated_at = NOW()
FROM next_job
WHERE q.id = next_job.id
RETURNING q.id, q.queue_name, q.payload, q.headers, q.attempts, q.max_attempts, q.locked_by, q.result
`;

const OWNED = "id = $1 AND status = 'processing' AND locked_by = $2 AND lease_expires_at > clock_timestamp()";
type StoredReply = { id: string; status: 'completed' | 'failed'; result: unknown; error_message: string | null };

const requireQueueName = (name: string) => {
  if (!/^[a-zA-Z0-9._-]{1,128}$/.test(name)) throw new QueueError('INVALID_QUEUE', `Invalid queue name: ${name}`);
};
const MAX_ATTEMPTS = 3;
const asError = (error: unknown) => (error instanceof Error ? error : new QueueConnectionError(String(error)));

export class PgQueueConnection extends EventEmitter {
  public ready = false;
  private replyTimer?: ReturnType<typeof setTimeout>;
  private takeOver: boolean;
  /** @internal */
  public readonly leaseMs: number;
  /** @internal */
  public readonly heartbeatMs: number;
  /** @internal */
  public readonly pollFallbackMs: number;
  private readonly config: PoolConfig;
  private readonly poolFactory: (config: PoolConfig) => PgPoolLike;
  private readonly clientFactory: (config: PoolConfig) => PgClientLike;
  private pool: PgPoolLike | null = null;
  private listener: PgClientLike | null = null;
  private reconnectTimer?: ReturnType<typeof setTimeout>;
  private pollTimer?: ReturnType<typeof setTimeout>;
  private pollAt = 0;
  private busyUntil = 0;
  private probing?: PgClientLike;
  private cleanupTimer?: ReturnType<typeof setInterval>;
  private closed = false;
  private readonly waiters = new Map<string, Waiter>();
  private readonly consumers = new Set<PgConsumerController>();
  private readonly wakeListeners = new Map<string, Set<() => void>>();

  constructor(options: PgQueueConnectionOptions) {
    super();
    this.takeOver = options.onlyOne ?? false;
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
        this.pool.on?.('error', (error: unknown) => this.disconnected(error));
      }
      await this.pool.query(SCHEMA_SQL);
      if (this.takeOver) await this.pool.query("UPDATE orbis_queue_jobs SET lease_expires_at = clock_timestamp() WHERE status = 'processing'");
      this.takeOver = false;
      await this.startListener();
      if (this.closed || this.reconnectTimer) return;
      this.ready = true;
      this.emit('connection');
      this.scheduleCleanup();
      this.wakeAllQueues();
      void this.resolveFromDatabase([...this.waiters.keys()]);
    } catch (error) {
      this.disconnected(error);
    }
  }

  private disconnected(error?: unknown) {
    if (this.closed) return;
    this.ready = false;
    this.scheduleReconnect();
    if (error !== undefined) this.emit('error', asError(error));
  }

  private scheduleReconnect() {
    if (this.closed || this.reconnectTimer) return;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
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
    await this.stopListener();
    if (this.closed) return;
    const client = this.clientFactory({ ...this.config, application_name: 'orbis-queue-listener' });
    this.listener = client;
    client.on('error', (error: unknown) => {
      if (this.listener === client) this.disconnected(error);
    });
    client.on('end', () => {
      if (this.listener === client) this.disconnected();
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

  private async stopListener() {
    const listener = this.listener;
    this.listener = null;
    // Ending a broken socket can fail.
    await listener?.end().catch(() => undefined);
  }

  private wakeQueue(queueName: string) {
    for (const wake of this.wakeListeners.get(queueName) ?? []) wake();
  }

  private wakeAllQueues() {
    for (const queueName of this.wakeListeners.keys()) this.wakeQueue(queueName);
  }

  public _queueActivity() {
    this.busyUntil = Date.now() + 2 * this.leaseMs;
    this.schedulePoll();
  }

  private schedulePoll() {
    if (this.closed || !this.wakeListeners.size) return;
    const now = Date.now();
    const delay = now < this.busyUntil ? this.pollFallbackMs : this.leaseMs;
    if (this.pollTimer && this.pollAt <= now + delay) return;
    clearTimeout(this.pollTimer);
    this.pollAt = now + delay;
    this.pollTimer = setTimeout(() => {
      this.pollTimer = undefined;
      this.schedulePoll();
      void this.poll();
    }, delay);
    this.pollTimer.unref();
  }

  private async poll() {
    const client = this.listener;
    if (!client || !this.ready || this.closed || !this.wakeListeners.size) return;
    if (this.probing === client) return this.wakeAllQueues();
    this.probing = client;
    try {
      const { rows } = await client.query<{ queue_name: string }>(
        `SELECT DISTINCT queue_name FROM orbis_queue_jobs
         WHERE status = 'pending' OR (status = 'processing' AND lease_expires_at <= clock_timestamp())`,
      );
      if (this.listener === client) for (const row of rows) this.wakeQueue(row.queue_name);
    } catch {
      if (this.listener === client) this.wakeAllQueues();
    } finally {
      if (this.probing === client) this.probing = undefined;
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
    const waiter = this.takeWaiter(row.id);
    if (!waiter) return false;
    waiter.resolve({ body });
    // Cleanup is independent of delivery. A failed delete leaves a terminal row for the sweeper.
    void this.pool?.query("DELETE FROM orbis_queue_jobs WHERE id = $1 AND status IN ('completed', 'failed')", [row.id]).catch(() => undefined);
    return true;
  }

  private notify(channel: 'orbis_queue_wake' | 'orbis_queue_reply', value: string) {
    // Both work and results have a durable fallback if the connection drops after commit.
    void this.pool?.query(`SELECT pg_notify('${channel}', $1)`, [value]).catch(() => undefined);
  }

  private takeWaiter(jobId: string) {
    const waiter = this.waiters.get(jobId);
    this.waiters.delete(jobId);
    clearTimeout(waiter?.timer);
    return waiter;
  }

  /** The requests of a queue that no worker finished yet. */
  public async unfinishedRequests(queue: string): Promise<Set<string>> {
    if (!this.ready && !this.closed) await new Promise<void>((resolve) => this.once('connection', resolve));
    if (this.closed || !this.pool) throw new QueueConnectionError('PostgreSQL queue connection is not ready.');
    const { rows } = await this.pool.query<{ request: string }>(
      `SELECT payload->>'requestId' AS request FROM orbis_queue_jobs
       WHERE queue_name = $1 AND status IN ('pending', 'processing') AND payload ? 'requestId'`,
      [queue],
    );
    return new Set(rows.map(({ request }) => request));
  }

  /** Saves a job and waits for its result. A lost connection delays the answer; the job itself stays in the queue. */
  public async request(queueName: string, body: unknown, options: { headers?: Record<string, unknown>; timeout?: number } = {}) {
    if (this.closed || !this.ready || !this.pool) throw new QueueConnectionError('Queue connection is not available.');
    requireQueueName(queueName);
    const { headers, timeout = 5 * 60_000 } = options;
    const jobId = randomUUID();
    const waiter = Promise.withResolvers<{ body: unknown }>();
    this.waiters.set(jobId, waiter);
    // Keep admission held until the INSERT settles, even if the connection closes meanwhile.
    const response = waiter.promise.catch((error: Error) => error);
    try {
      await this.pool.query(
        `INSERT INTO orbis_queue_jobs (id, queue_name, payload, headers, status, max_attempts)
         VALUES ($1, $2, $3::jsonb, $4::jsonb, 'pending', $5)`,
        [jobId, queueName, JSON.stringify(body), headers ? JSON.stringify(headers) : null, MAX_ATTEMPTS],
      );
      this.wakeQueue(queueName);
      this.notify('orbis_queue_wake', queueName);
      this.scheduleReplyCheck();
      const pending = this.waiters.get(jobId);
      if (pending) {
        pending.timer = setTimeout(() => void this.checkTimeout(jobId, timeout), timeout);
        pending.timer.unref?.();
      }
    } catch (error) {
      this.takeWaiter(jobId)?.reject(new QueueConnectionError(error instanceof Error ? error.message : String(error)));
    }
    const result = await response;
    if (result instanceof Error) throw result;
    return result;
  }

  public createConsumer(options: { queue: string; concurrency?: number; held?: boolean; begins?: boolean }, handler: ConsumerHandler) {
    requireQueueName(options.queue);
    const consumer = new PgConsumerController(this, options.queue, Math.max(1, options.concurrency ?? 1), handler, options.begins);
    this.consumers.add(consumer);
    if (!options.held) consumer.start();
    return consumer;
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

  /** @internal A claim counts as an attempt, unless the consumer says itself when it begins. */
  public async _claimNext(queueName: string, begins = false): Promise<JobRow | null> {
    if (this.closed || !this.ready || !this.pool) return null;
    const { rows } = await this.pool.query<JobRow>(CLAIM_SQL, [queueName, randomUUID(), this.leaseMs, begins ? 0 : 1]);
    const job = rows[0];
    if (!job) return null;
    if (job.attempts + (begins ? 1 : 0) > job.max_attempts) {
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

  /** @internal */
  public async _beginJob(job: JobRow) {
    const begun = await this.pool?.query(`UPDATE orbis_queue_jobs SET attempts = attempts + 1, updated_at = NOW() WHERE ${OWNED}`, [
      job.id,
      job.locked_by,
    ]);
    if (begun?.rowCount !== 1) throw new QueueError('STALE_CLAIM', 'Queue job ownership expired.');
  }

  /** @internal */
  public async _saveCheckpoint(job: JobRow, value: unknown) {
    const saved = await this.pool?.query(`UPDATE orbis_queue_jobs SET result = $3::jsonb, updated_at = NOW() WHERE ${OWNED}`, [
      job.id,
      job.locked_by,
      JSON.stringify(value),
    ]);
    if (saved?.rowCount !== 1) throw new QueueError('STALE_CLAIM', 'Queue job ownership expired.');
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
  public _failJob(job: JobRow, errorMessage: string) {
    return this.finalize(job, 'failed', null, errorMessage);
  }

  /** @internal A job that no handler saw keeps its attempts. */
  public async _requeueJob(job: JobRow, begins = false) {
    if (!this.pool) return false;
    const { rowCount } = await this.pool.query(
      `UPDATE orbis_queue_jobs
       SET status = 'pending', attempts = GREATEST(0, attempts - $3), error_message = NULL,
           locked_by = NULL, locked_at = NULL, lease_expires_at = NULL, updated_at = NOW()
       WHERE ${OWNED}`,
      [job.id, job.locked_by, begins ? 0 : 1],
    );
    return rowCount === 1;
  }

  /** @internal */
  public _workerError(error: unknown) {
    if (!this.closed) this.emit('worker-error', error);
  }

  public async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.ready = false;
    clearTimeout(this.reconnectTimer);
    clearTimeout(this.replyTimer);
    clearInterval(this.cleanupTimer);
    clearTimeout(this.pollTimer);
    await Promise.allSettled([...this.consumers].map((consumer) => consumer.close()));
    for (const jobId of [...this.waiters.keys()]) this.takeWaiter(jobId)?.reject(new QueueConnectionError('Queue connection closed.'));
    await this.stopListener();
    await this.pool?.end().catch(() => undefined);
    this.pool = null;
  }
}

class PgConsumerController {
  private running = false;
  private pumping?: Promise<void>;
  private pumpAgain = false;
  private readonly inFlight = new Set<Promise<void>>();
  private unregisterWake?: () => void;

  constructor(
    private readonly broker: PgQueueConnection,
    private readonly queueName: string,
    private readonly concurrency: number,
    private readonly handler: ConsumerHandler,
    private readonly begins = false,
  ) {}

  public start() {
    if (this.running) return;
    this.running = true;
    const wake = () => {
      this.broker._queueActivity();
      this.triggerPump();
    };
    this.unregisterWake = this.broker._registerWake(this.queueName, wake);
    wake();
  }

  public async close(): Promise<void> {
    this.running = false;
    this.unregisterWake?.();
    await this.pumping;
    await Promise.allSettled([...this.inFlight]);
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
            job = await this.broker._claimNext(this.queueName, this.begins);
          } catch (error) {
            this.broker._queueActivity();
            this.broker._workerError(error);
            break;
          }
          if (!job) break;
          if (!this.running || !this.broker.ready) {
            await this.broker._requeueJob(job, this.begins).catch((error) => this.broker._workerError(error));
            break;
          }
          const task = this.execute(job).catch((error) => this.broker._workerError(error));
          this.inFlight.add(task);
          void task.finally(() => {
            this.inFlight.delete(task);
            this.broker._queueActivity();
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
    }, this.broker.heartbeatMs);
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
          redelivered: job.attempts > (this.begins ? 0 : 1),
          ...(this.begins ? { begin: () => this.broker._beginJob(job) } : {}),
          checkpoint: job.result ?? undefined,
          saveCheckpoint: (value) => this.broker._saveCheckpoint(job, value),
          verifyClaim: () => this.broker._renewLease(job),
        },
        reply,
      );
      if (completion) await completion;
      else if (status === 'defer') await this.broker._requeueJob(job, this.begins);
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
