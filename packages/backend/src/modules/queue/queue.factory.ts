import { setTimeout } from 'node:timers/promises';
import { ConfigurationService } from '@/core/config/configuration.service';
import { LoggerService } from '@/core/logger/logger.service';
import { Injectable } from '@nestjs/common';
import { type } from 'arktype';
import { PgQueueConnection } from './pg-queue';
import { type ArkTypeSchema, Queue, QueueLifecycle, type QueueObserver } from './queue.entity';

@Injectable()
export class QueueFactory {
  private broker: PgQueueConnection;
  private isInitialized = false;
  private initializationPromise: Promise<void> | null = null;
  private readonly queues = new Set<
    Pick<Queue<ArkTypeSchema, ArkTypeSchema<{ success: boolean; message: string }>>, 'stopRepeatables' | 'closeConsumer'>
  >();
  private readonly lifecycle = new QueueLifecycle();
  private readonly shutdownSignal = new AbortController();
  private shutdownPromise?: Promise<void>;

  public onModuleDestroy() {
    if (this.shutdownPromise) return this.shutdownPromise;
    this.lifecycle.stopping = true;
    this.isInitialized = false;
    this.shutdownSignal.abort();
    for (const queue of this.queues) queue.stopRepeatables();
    this.shutdownPromise = this.shutdown();
    return this.shutdownPromise;
  }

  private async shutdown() {
    if (this.initializationPromise) await Promise.allSettled([this.initializationPromise]);
    // Keep every consumer available until workers and their cross-queue RPCs finish.
    await this.lifecycle.drainAndSeal();
    await Promise.all([...this.queues].map((queue) => queue.closeConsumer()));
    await this.broker?.close();
  }

  public constructor(
    private readonly logger: LoggerService,
    private readonly config: ConfigurationService,
  ) {
    void this.initializeConnection().catch((error) => {
      if (!this.lifecycle.stopping) this.logger.error('Queue initialization failed', error);
    });
  }

  public async initializeConnection() {
    if (this.lifecycle.stopping) throw new Error('Queue is shutting down.');
    if (this.initializationPromise) {
      return this.initializationPromise;
    }

    this.initializationPromise = this.doInitialize();
    return this.initializationPromise;
  }

  private async doInitialize() {
    const { host, port, username, password, database } = this.config.get('database');

    this.broker ??= new PgQueueConnection({
      host,
      port,
      user: username,
      password,
      database,
      onlyOne: true,
    });

    // It is tried again every second, and one line for each reason is enough.
    const told = new Set<string>();
    this.broker.on('connection', () => {
      if (this.lifecycle.stopping) return;
      told.clear();
      this.isInitialized = true;
      this.logger.info('Connected to the PostgreSQL queue');
    });

    this.broker.on('worker-error', (error) => {
      this.logger.error('Queue worker could not confirm a job transition', error);
    });

    this.broker.on('error', (error) => {
      if (this.lifecycle.stopping) return;
      this.isInitialized = false;
      if (!told.has(error.message)) this.logger.warn(`The queue lost its connection to the database: ${error.message}`);
      told.add(error.message);
    });

    await this.waitForConnection();
  }

  private async waitForConnection(maxWaitTime = 30000) {
    const startTime = Date.now();

    while (!this.broker.ready && Date.now() - startTime < maxWaitTime) {
      await setTimeout(25, undefined, { signal: this.shutdownSignal.signal });
    }

    if (!this.broker.ready) {
      throw new Error('Failed to connect to PostgreSQL queue within timeout period');
    }
  }

  public isReady() {
    return !this.lifecycle.stopping && this.isInitialized && this.broker?.ready;
  }

  public async createQueue<T extends ArkTypeSchema>(params: {
    queueName: string;
    workers?: number;
    eventSchema: T;
    timeout?: number;
    observer?: QueueObserver<T['infer']>;
    /** Leaves everything in the queue until it is started. */
    held?: boolean;
    /** Its handler records itself when it begins. Until then a killed worker has not used up an attempt. */
    begins?: boolean;
  }) {
    if (this.lifecycle.stopping) throw new Error('Queue is shutting down.');
    if (!this.isReady()) {
      this.logger.debug('Waiting for the queue connection...');
      await this.initializeConnection();
    }
    if (this.lifecycle.stopping) throw new Error('Queue is shutting down.');

    const { queueName, workers = 3, eventSchema, timeout, observer, held, begins } = params;
    const queue = new Queue(
      this.broker,
      queueName,
      workers,
      eventSchema,
      type({ success: 'boolean', message: 'string' }),
      this.logger,
      observer,
      this.lifecycle,
      { timeout, held, begins },
    );
    this.queues.add(queue);
    return queue;
  }
}
