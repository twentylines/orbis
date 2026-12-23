import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { canonicalJson, sha256Hex } from '@/common/values';
import type { LoggerService } from '@/core/logger/logger.service';
import { QueueConnectionError, QueueError, type PgQueueConnection, type QueueDelivery } from './pg-queue';
import { type } from 'arktype';
import { scheduleCron, validateCronPattern, type ScheduledCronTask } from './cron-scheduler';
import { backupMaintenanceActive, enterBackupMutation, borrowBackupMutation, waitForBackupMutation } from '@/common/backup-maintenance';

export type ArkTypeSchema<TOut = unknown, TIn = unknown> = {
  (data: TIn): TOut | type.errors;
  infer: TOut;
  inferIn?: TIn;
};

type Infer<T extends { infer: unknown }> = T['infer'];
type InferIn<T extends { infer: unknown; inferIn?: unknown }> = T extends { inferIn: infer I } ? I : T['infer'];
export type QueueObserver<T> = { queued: (event: T) => Promise<void>; unconfirmed: (event: T) => Promise<void> };
type PublishResult<R extends ArkTypeSchema> = { success: boolean; message: string; operationBlocked?: boolean } | Infer<R>;
const admissionHeader = 'x-orbis-local-admission';

export class QueueLifecycle {
  public stopping = false;
  private sealed = false;
  private active = 0;
  private readonly idle = new Set<() => void>();
  private readonly worker = new AsyncLocalStorage<{ active: boolean; admission?: () => void }>();

  private enter() {
    this.active++;
    return () => {
      this.active--;
      if (!this.active) {
        for (const notify of this.idle) notify();
        this.idle.clear();
      }
    };
  }

  public admitPublication() {
    if (this.sealed || (this.stopping && !this.worker.getStore()?.active)) return;
    return this.enter();
  }

  public async runWorker(callback: () => Promise<'defer' | undefined>) {
    if (this.sealed) return 'defer' as const;
    const leave = this.enter();
    const context: { active: boolean; admission?: () => void } = { active: true };
    try {
      return await this.worker.run(context, callback);
    } finally {
      context.active = false;
      context.admission = undefined;
      leave();
    }
  }

  public bindMutation(release: () => void) {
    const scope = this.worker.getStore();
    if (!scope?.active) throw new Error('Queue worker admission is unavailable.');
    scope.admission = release;
  }

  public borrowMutation(operation: string) {
    const scope = this.worker.getStore();
    return scope?.active && scope.admission ? borrowBackupMutation(scope.admission, operation) : null;
  }

  public async drainAndSeal() {
    while (this.active) await new Promise<void>((resolve) => this.idle.add(resolve));
    // Seal synchronously with the idle check; late deliveries must be requeued.
    this.sealed = true;
  }
}

export class Queue<T extends ArkTypeSchema, R extends ArkTypeSchema<{ success: boolean; message: string }>> {
  private consumer?: ReturnType<PgQueueConnection['createConsumer']>;
  private readonly admittedConsumers = new Map<string, { parent: () => void; fingerprint: string; claimed: boolean }>();
  private readonly repeatables = new Map<string, ScheduledCronTask>();

  constructor(
    private broker: PgQueueConnection,
    private queueName: string,
    private workers: number,
    private eventSchema: T,
    private resultSchema: R,
    private logger: LoggerService,
    private observer?: QueueObserver<Infer<T>>,
    private readonly lifecycle = new QueueLifecycle(),
    private readonly options: { timeout?: number; held?: boolean; begins?: boolean } = {},
  ) {}

  private async observe(phase: 'queued' | 'unconfirmed', event: Infer<T>) {
    try {
      await this.observer?.[phase](event);
    } catch {
      this.logger.warn('Task history observer failed; the lifecycle queue remains available.');
    }
  }

  public onEvent(
    callback: (
      data: Infer<T> & { eventId: string },
      reply: (response: InferIn<R>) => Promise<void>,
      delivery?: Pick<QueueDelivery, 'redelivered' | 'begin' | 'checkpoint' | 'saveCheckpoint'>,
    ) => Promise<void>,
  ) {
    if (this.lifecycle.stopping) throw new Error('Queue is shutting down.');
    try {
      const { held, begins } = this.options;
      this.consumer = this.broker.createConsumer({ queue: this.queueName, concurrency: this.workers, held, begins }, async (req, reply) =>
        this.lifecycle.runWorker(async () => {
          const release = this.claimAdmittedConsumer(req) ?? (await waitForBackupMutation(`${this.queueName} consumer`));
          try {
            this.lifecycle.bindMutation(release);
            // A worker can have waited through a maintenance hold longer than its original lease.
            if (req.verifyClaim && !(await req.verifyClaim())) throw new QueueError('STALE_CLAIM', 'Queue job ownership expired.');
            const payload = req.body as Infer<T> & { eventId: string; requestId?: string; command?: string; jobVersion?: number };
            let completion: Promise<void> | undefined;
            let notBegun = false;
            const { begin } = req;
            const delivery = {
              ...req,
              begin:
                begin &&
                (() =>
                  begin().catch((error) => {
                    notBegun = true;
                    throw error;
                  })),
            };
            const finish = (response: unknown) => {
              completion ??= Promise.resolve(reply(response));
              return completion;
            };
            try {
              // Only app commands with explicit receipt/recovery handling can consume a redelivery.
              if (
                this.queueName === 'app-events-queue' &&
                req.redelivered &&
                payload.command &&
                !['install', 'update', 'restore', 'reset', 'generate_env'].includes(payload.command) &&
                !(payload.command === 'backup' && payload.jobVersion === 1)
              ) {
                await this.observe('unconfirmed', payload);
                await finish({
                  success: false,
                  message: 'The previous app operation was interrupted. Check its state before retrying.',
                  operationBlocked: true,
                  statePreserved: true,
                });
              } else {
                await callback(payload, finish, delivery);
                await finish({ success: true, message: '' });
              }
            } catch (error) {
              // Nothing was done yet, so the command only waits until its beginning can be recorded.
              if (notBegun) return 'defer';
              this.logger.error('Error in consumer callback:', error);
              await finish({ success: false, message: error instanceof Error ? error.message : String(error) });
            }
          } finally {
            release();
          }
        }),
      );
    } catch (error) {
      this.logger.error(`Failed to create consumer for queue ${this.queueName}:`, error);
      throw error;
    }
  }

  async publish(event: unknown): Promise<PublishResult<R>> {
    const leave = this.lifecycle.admitPublication();
    if (!leave) return { success: false, message: 'Queue is shutting down. Retry after restart.' };
    try {
      const operation = `${this.queueName} publisher`;
      const release = this.lifecycle.borrowMutation(operation) ?? enterBackupMutation(operation);
      if (!release) return { success: false, message: 'Orbis is finishing something. Try again shortly.' };
      try {
        return await this.publishAdmitted(event, release);
      } finally {
        release();
      }
    } finally {
      leave();
    }
  }

  private fingerprint(body: unknown) {
    // JSONB changes object key order at every depth. Preserve array order and JSON scalar types.
    return sha256Hex(`${this.queueName}\0${canonicalJson(body) ?? 'undefined'}`);
  }

  private claimAdmittedConsumer(request: { headers?: Record<string, unknown>; body: unknown }) {
    const token = request.headers?.[admissionHeader];
    const scope = typeof token === 'string' ? this.admittedConsumers.get(token) : undefined;
    if (!scope || scope.claimed) return null;
    try {
      if (scope.fingerprint !== this.fingerprint(request.body)) return null;
    } catch {
      return null;
    }
    const release = borrowBackupMutation(scope.parent, `${this.queueName} consumer`);
    if (release) scope.claimed = true;
    return release;
  }

  private async publishAdmitted(event: unknown, parent: () => void): Promise<PublishResult<R>> {
    let accepted: Infer<T> | undefined;
    try {
      const eventData = this.eventSchema(event as never);
      if (eventData instanceof type.errors) {
        throw new Error(`Invalid event data: ${eventData.summary}`);
      }
      accepted = eventData;
      await this.observe('queued', eventData);

      const admission = randomUUID();
      this.admittedConsumers.set(admission, { parent, fingerprint: this.fingerprint(eventData), claimed: false });
      const res = await this.broker
        .request(this.queueName, eventData, { headers: { [admissionHeader]: admission }, timeout: this.options.timeout })
        .finally(() => this.admittedConsumers.delete(admission));
      const response = this.resultSchema(res.body as never);
      if (!(response instanceof type.errors)) {
        return response;
      }

      throw new Error(`Invalid response schema: ${response.summary}`);
    } catch (err) {
      if (accepted !== undefined) await this.observe('unconfirmed', accepted);
      if (err instanceof QueueConnectionError) {
        this.logger.error('Connection to the queue was lost. Try restarting your instance before retrying.');
      }

      if (err instanceof QueueError) {
        if (err.code === 'RPC_TIMEOUT') {
          this.logger.error('The queue reply timed out. Check the operation before retrying.');
          // The accepted command may still run. Do not let a caller undo its reservation or app state.
          if (this.queueName === 'app-events-queue') return { success: false, message: err.message, operationBlocked: true };
        }
        return { success: false, message: err.message };
      }

      return { success: false, message: String(err) };
    }
  }

  public publishRepeatable(data: unknown, cronPattern: string) {
    if (this.lifecycle.stopping) return;
    if (!validateCronPattern(cronPattern)) {
      throw new Error('Invalid cron pattern');
    }

    const eventData = this.eventSchema(data as never);
    if (eventData instanceof type.errors) {
      throw new Error(`Invalid event data: ${eventData.summary}`);
    }

    const key = `${cronPattern}\0${JSON.stringify(eventData)}`;
    if (this.repeatables.has(key)) return;
    const scheduled = scheduleCron(cronPattern, async () => {
      if (backupMaintenanceActive()) return;
      try {
        await this.publish(eventData);
      } catch (e) {
        this.logger.error('Error in cron job:', e);
      }
    });
    this.repeatables.set(key, scheduled);
  }

  public stopRepeatables() {
    for (const task of this.repeatables.values()) task.stop();
    this.repeatables.clear();
  }

  /** A queue that was created held gets its first work now. */
  public start() {
    this.consumer?.start();
  }

  public unfinishedRequests() {
    return this.broker.unfinishedRequests(this.queueName);
  }

  public async closeConsumer() {
    await this.consumer?.close();
  }
}
