import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomUUID } from 'node:crypto';
import type { LoggerService } from '@/core/logger/logger.service';
import { ConsumerStatus, QueueConnectionError, QueueError, type PgQueueConnection, type QueueConsumer, type QueueRPCClient } from './pg-queue';
import { type } from 'arktype';
import { scheduleCron, validateCronPattern, type ScheduledCronTask } from './cron-scheduler';
import type { EventPublisher } from './event.publisher';
import { INSTALLATION_MESSAGE, installationHeld, installationMode } from '@/common/installation-mode';
import {
  backupMaintenanceActive,
  coreCaptureRecoveryRequired,
  enterBackupMutation,
  borrowBackupMutation,
  waitForBackupMutation,
} from '@/common/backup-maintenance';

export type ArkTypeSchema<TOut = unknown, TIn = unknown> = {
  (data: TIn): TOut | type.errors;
  infer: TOut;
  inferIn?: TIn;
};

type Infer<T extends { infer: unknown }> = T['infer'];
type InferIn<T extends { infer: unknown; inferIn?: unknown }> = T extends { inferIn: infer I } ? I : T['infer'];
export type QueueObserver<T> = { queued: (event: T) => Promise<void>; unconfirmed: (event: T) => Promise<void> };
const admissionHeader = 'x-orbis-local-admission';
const captureRefusals = new WeakSet<object>();
export const queueCaptureWasRefused = (error: unknown) => !!error && typeof error === 'object' && captureRefusals.has(error);
function refuseCapture(message: string) {
  const error = new Error(message);
  captureRefusals.add(error);
  return error;
}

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

  public async runWorker(callback: () => Promise<void>) {
    if (this.sealed) return ConsumerStatus.DEFER;
    const leave = this.enter();
    const context: { active: boolean; admission?: () => void } = { active: true };
    try {
      await this.worker.run(context, callback);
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
  private enabled = installationMode().phase === 'normal' && !coreCaptureRecoveryRequired();
  private deferredConsumer?: () => void;
  private consumer?: QueueConsumer;
  private backupPaused = false;
  private admittedPublications = 0;
  private readonly admittedConsumers = new Map<string, { parent: () => void; fingerprint: string; claimed: boolean }>();
  private readonly publicationsDrained = new Set<() => void>();
  private readonly repeatables = new Map<string, ScheduledCronTask>();
  private consumerClose?: Promise<void>;
  private resourcesClose?: Promise<void>;

  public pauseForBackup() {
    if (this.lifecycle.stopping) throw refuseCapture('Queue is shutting down.');
    if (this.backupPaused) throw refuseCapture('Queue capture is already in progress.');
    this.backupPaused = true;
    let released = false;
    return {
      drain: async (signal: AbortSignal) => {
        signal.throwIfAborted();
        while (this.admittedPublications) {
          await new Promise<void>((resolve, reject) => {
            const cleanup = () => {
              this.publicationsDrained.delete(finished);
              signal.removeEventListener('abort', cancelled);
            };
            const finished = () => {
              cleanup();
              resolve();
            };
            const cancelled = () => {
              cleanup();
              reject(new Error('Queue capture cancelled.'));
            };
            this.publicationsDrained.add(finished);
            signal.addEventListener('abort', cancelled, { once: true });
          });
        }
        signal.throwIfAborted();
        if (!this.consumer) throw new Error('Queue consumer is unavailable for capture.');
        await this.closeConsumer();
      },
      release: () => {
        if (released) return;
        released = true;
        if (!this.lifecycle.stopping) {
          this.consumerClose = undefined;
          this.consumer?.start();
        }
        this.backupPaused = false;
      },
    };
  }

  public captureSetupIsIdle() {
    return !this.backupPaused && !this.lifecycle.stopping && !this.consumerClose && !this.resourcesClose && this.enabled && !!this.consumer;
  }

  constructor(
    private rabbit: PgQueueConnection,
    private rpcClient: QueueRPCClient,
    private publisher: EventPublisher,
    private queueName: string,
    private workers: number,
    private eventSchema: T,
    private resultSchema: R,
    private logger: LoggerService,
    private observer?: QueueObserver<Infer<T>>,
    private readonly lifecycle = new QueueLifecycle(),
  ) {}

  public resumeAfterInstallation() {
    if (this.lifecycle.stopping || coreCaptureRecoveryRequired()) return;
    if (installationMode().phase !== 'resume' || this.enabled) return;
    this.deferredConsumer?.();
    this.deferredConsumer = undefined;
    this.enabled = true;
  }

  public resumeAfterCoreCapture() {
    if (this.lifecycle.stopping || coreCaptureRecoveryRequired() || this.backupPaused || installationMode().phase !== 'normal')
      throw new Error('Capture queue continuation is unavailable.');
    if (this.enabled) return;
    if (!this.deferredConsumer) throw new Error('Capture queue consumer was not registered.');
    this.deferredConsumer();
    this.deferredConsumer = undefined;
    this.enabled = true;
  }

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
      delivery?: { redelivered: boolean },
    ) => Promise<void>,
  ) {
    if (this.lifecycle.stopping) throw new Error('Queue is shutting down.');
    if (this.backupPaused) throw new Error('Queue consumers cannot be added during capture.');
    if (installationHeld()) return;
    if (coreCaptureRecoveryRequired()) {
      this.enabled = false;
      this.deferredConsumer = () => this.createConsumer(callback);
      return;
    }
    if (!this.enabled) {
      this.deferredConsumer = () => this.createConsumer(callback);
      return;
    }
    this.createConsumer(callback);
  }

  private createConsumer(callback: Parameters<Queue<T, R>['onEvent']>[0]) {
    try {
      this.consumer = this.rabbit.createConsumer(
        {
          queue: this.queueName,
          concurrency: this.workers,
          queueOptions: { autoDelete: false, durable: true },
        },
        async (req, reply) =>
          this.lifecycle.runWorker(async () => {
            const release = this.claimAdmittedConsumer(req) ?? (await waitForBackupMutation(`${this.queueName} consumer`));
            try {
              this.lifecycle.bindMutation(release);
              // A worker can have waited through a maintenance hold longer than its original lease.
              if (req.verifyClaim && !(await req.verifyClaim())) throw new QueueError('STALE_CLAIM', 'Queue job ownership expired.');
              const payload = req.body as Infer<T> & { eventId: string; requestId?: string; command?: string; jobVersion?: number };
              let completion: Promise<void> | undefined;
              const finish = (response: unknown) => {
                completion ??= Promise.resolve(reply(response));
                return completion;
              };
              let processed = false;
              let message = 'RPC processed successfully.';
              try {
                // Only app commands with explicit receipt/recovery handling can consume a redelivery.
                if (
                  this.queueName === 'app-events-queue' &&
                  req.redelivered &&
                  payload.command &&
                  !['install', 'update', 'restore', 'generate_env'].includes(payload.command) &&
                  !(payload.command === 'backup' && payload.jobVersion === 1)
                ) {
                  message = 'The previous app operation was interrupted. Check its state before retrying.';
                  await this.observe('unconfirmed', payload);
                  await finish({ success: false, message, operationBlocked: true, statePreserved: true });
                } else {
                  await callback(payload, finish, { redelivered: req.redelivered });
                  await finish({ success: true, message: '' });
                  processed = true;
                }
              } catch (error) {
                this.logger.error('Error in consumer callback:', error);
                message = error instanceof Error ? error.message : String(error);
                await finish({ success: false, message });
              }
              await this.publisher.publish(`rpc.${processed ? 'processed' : 'error'}.${this.queueName}`, {
                queueName: this.queueName,
                requestData: payload,
                rpcStatus: processed ? 'success' : 'failure',
                rpcMessage: message,
                requestId: payload.requestId,
                timestamp: new Date().toISOString(),
              });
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

  async publish(event: unknown): Promise<{ success: boolean; message: string; operationBlocked?: boolean } | Infer<R>> {
    const leave = this.lifecycle.admitPublication();
    if (!leave) return { success: false, message: 'Queue is shutting down. Retry after restart.' };
    try {
      return await this.publishWhileRunning(event);
    } finally {
      leave();
    }
  }

  private async publishWhileRunning(event: unknown): Promise<{ success: boolean; message: string; operationBlocked?: boolean } | Infer<R>> {
    if (!this.enabled) return { success: false, message: INSTALLATION_MESSAGE };
    const operation = `${this.queueName} publisher`;
    const continuation = this.lifecycle.borrowMutation(operation);
    if (this.backupPaused && !continuation) return { success: false, message: 'A full backup is draining the queue. Retry when it finishes.' };
    const release = continuation ?? enterBackupMutation(operation);
    if (!release) return { success: false, message: 'A full backup or app recovery is in progress. Retry when it finishes.' };
    this.admittedPublications++;
    try {
      return await this.publishAdmitted(event, release);
    } finally {
      this.admittedPublications--;
      if (!this.admittedPublications) {
        for (const notify of this.publicationsDrained) notify();
        this.publicationsDrained.clear();
      }
      release();
    }
  }

  private fingerprint(body: unknown) {
    // JSONB changes object key order at every depth. Preserve array order and JSON scalar types.
    const canonical = JSON.stringify(body, (_key, value) => {
      if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
      return Object.fromEntries(
        Object.keys(value)
          .sort()
          .map((key) => [key, value[key]]),
      );
    });
    return createHash('sha256')
      .update(this.queueName)
      .update('\0')
      .update(canonical ?? 'undefined')
      .digest('hex');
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

  private async publishAdmitted(
    event: unknown,
    parent: () => void,
  ): Promise<{ success: boolean; message: string; operationBlocked?: boolean } | Infer<R>> {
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
      let res: Awaited<ReturnType<QueueRPCClient['send']>>;
      try {
        res = await this.rpcClient.send({ routingKey: this.queueName, headers: { [admissionHeader]: admission } }, eventData);
      } finally {
        this.admittedConsumers.delete(admission);
      }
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
    if (!this.enabled) return;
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

  public closeConsumer() {
    this.consumerClose ??= this.consumer?.close() ?? Promise.resolve();
    return this.consumerClose;
  }

  public closeResources() {
    this.resourcesClose ??= Promise.all([this.rpcClient.close(), this.publisher.close()]).then(() => undefined);
    return this.resourcesClose;
  }
}
