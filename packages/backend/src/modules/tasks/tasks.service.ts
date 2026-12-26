import { KeyedQueue } from '@/common/keyed-queue';
import { isPrivateDirectory, readPrivateFile, isMissing } from '@/common/read-private-file';
import fs from 'node:fs/promises';
import path from 'node:path';
import { ConfigurationService } from '@/core/config/configuration.service';
import { privateOutput } from '@/common/private-output';
import { LoggerService } from '@/core/logger/logger.service';
import { BadRequestException, ConflictException, Injectable, ServiceUnavailableException, type OnModuleInit } from '@nestjs/common';
import { taskRecordSchema, type TaskAction, type TaskHistory, type TaskRecord } from '@runtipi/common/schemas';
import type { AppUrn } from '@runtipi/common/types';
import { type } from 'arktype';
import { taskAttentionKey, taskAttentionLedgerSchema } from '@runtipi/common/schemas/task-history';
import { Subject } from 'rxjs';
import { taskPhaseSchema, type TaskPhase } from '@runtipi/common/schemas/task-history';
import { syncDirectory } from '@/common/sync-directory';
import { writePrivateFile } from '@/common/write-private-file';
import { failureReason, type TaskFailure } from './task-failure';

/** With this, the whole history stays below the size that is read back. */
const detailBudget = 160 * 1024;
type TaskEvent = { requestId: string; appUrn: AppUrn; command: TaskAction; displayName?: string; server?: TaskRecord['server'] };
const limit = 300;
const retentionDays = 30;
const active = new Set<TaskRecord['status']>(['queued', 'running', 'cancelling', 'unconfirmed']);
/** Its worker never began, so doing it now cannot repeat anything. */
export const neverStarted = (task: TaskRecord | undefined) =>
  task?.startedAt === null && ['queued', 'unconfirmed', 'interrupted'].includes(task.status);
const storedHistory = taskRecordSchema.array();

@Injectable()
export class TasksService implements OnModuleInit {
  private tasks: TaskRecord[] = [];
  private loading?: Promise<void>;
  private writes: Promise<void> = Promise.resolve();
  private storage: TaskHistory['storage'] = 'persistent';
  private unreadable = false;
  private inherited: TaskRecord[] = [];
  private readonly attentionWrites = new KeyedQueue<number>();
  /** How much of its images a task has. Only for whoever looks now, so never on disk. */
  private readonly downloads = new Map<string, number>();
  private readonly changes = new Subject<void>();

  changesForClient() {
    return this.changes.asObservable();
  }

  onModuleDestroy() {
    this.changes.complete();
  }

  constructor(
    private readonly config: ConfigurationService,
    private readonly logger: LoggerService,
  ) {}

  async onModuleInit() {
    await this.load();
  }

  private transition(task: TaskRecord, status: TaskRecord['status']) {
    if (task.status !== status && ['failed', 'interrupted', 'unconfirmed'].includes(status)) {
      if (task.attentionRevision === 2147483647) throw new Error('Task attention revision limit reached');
      task.attentionRevision = (task.attentionRevision ?? 0) + 1;
    }
    task.status = status;
  }

  private file() {
    return path.join(this.config.get('directories').dataDir, 'state', 'orbis-tasks', 'history.json');
  }

  private load() {
    this.loading ??= this.readStored();
    return this.loading;
  }

  private async readStored() {
    try {
      const file = this.file();
      if ((await fs.stat(file)).size > 1024 * 1024) throw new Error('Task history exceeds the storage limit');
      const parsed = storedHistory(JSON.parse(await fs.readFile(file, 'utf8')));
      if (parsed instanceof type.errors) throw new Error('Task history is invalid');
      const now = new Date().toISOString();
      this.tasks = parsed.map((task) => {
        // The paired server knows how its own operation goes on.
        if (task.server) return task;
        if (task.cancellable !== undefined) task.cancellable = false;
        if (task.startedAt === null && !task.finishedAt) this.inherited.push(task);
        if (active.has(task.status) && !neverStarted(task)) {
          this.transition(task, 'interrupted');
          task.error ??= 'Orbis was restarted while this was running. Check the app before trying again.';
          task.updatedAt = now;
        }
        return task;
      });
      this.prune();
      await this.persist();
    } catch (error) {
      if (isMissing(error)) return;
      this.unreadable = true;
      this.storage = 'unavailable';
      this.logger.warn('Task history could not be loaded. Operations continue; new history is available in memory only.');
    }
  }

  private prune() {
    const cutoff = Date.now() - retentionDays * 24 * 60 * 60 * 1000;
    const open = (task: TaskRecord) => active.has(task.status) || (task.server && !task.finishedAt);
    const unfinished = this.tasks.filter(open);
    const newest = (tasks: TaskRecord[]) => tasks.sort((left, right) => Date.parse(right.createdAt) - Date.parse(left.createdAt));
    const finished = newest(this.tasks.filter((task) => !open(task) && Date.parse(task.updatedAt) >= cutoff));
    this.tasks = newest([...unfinished, ...finished.slice(0, Math.max(0, limit - unfinished.length))]);
    let remaining = detailBudget;
    for (const detail of ['error', 'log'] as const) {
      for (const task of this.tasks) {
        remaining -= Buffer.byteLength(JSON.stringify(task[detail] ?? ''));
        if (remaining < 0) delete task[detail];
      }
    }
  }

  private async persist() {
    if (this.unreadable) return;
    const file = this.file();
    try {
      const created = await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
      await writePrivateFile(file, `${JSON.stringify(this.tasks)}\n`);
      if (created) await syncDirectory(path.dirname(created));
      this.storage = 'persistent';
    } catch {
      this.storage = 'unavailable';
      this.logger.warn('Task history could not be saved. Operations continue; current history is available in memory only.');
    }
  }

  private async change(event: TaskEvent, update: (task: TaskRecord) => void, only?: 'known' | 'started') {
    await this.load();
    this.writes = this.writes
      .catch(() => undefined)
      .then(async () => {
        let task = this.tasks.find((item) => item.id === event.requestId);
        // It can have been finished and dropped in the meantime.
        if (only && !task) return;
        if (
          only === 'started' &&
          (!task ||
            !task.startedAt ||
            !['running', 'cancelling', 'unconfirmed'].includes(task.status) ||
            task.appUrn !== event.appUrn ||
            task.action !== event.command)
        )
          return;
        if (!task) {
          const now = new Date().toISOString();
          task = {
            id: event.requestId,
            appUrn: event.appUrn,
            action: event.command,
            status: 'queued',
            createdAt: now,
            updatedAt: now,
            startedAt: null,
            finishedAt: null,
            ...(event.displayName ? { displayName: event.displayName } : {}),
            ...(event.server ? { server: event.server } : {}),
          };
          this.tasks.unshift(task);
        }
        if (task.appUrn !== event.appUrn || task.action !== event.command) return;
        update(task);
        this.prune();
        await this.persist();
        this.changes.next();
      })
      .catch(() => {
        this.storage = 'unavailable';
        this.logger.warn('Task history could not be updated; the application operation continues.');
      });
    await this.writes;
  }

  enqueue(event: TaskEvent) {
    return this.change(event, () => undefined);
  }

  /** Whether the new task is on disk, and stays there until it is finished. */
  async save(event: TaskEvent) {
    await this.load();
    if (this.tasks.filter((task) => active.has(task.status)).length >= limit) return false;
    await this.enqueue(event);
    return this.storage === 'persistent';
  }

  portChanges(event: TaskEvent, changes: TaskRecord['portChanges']) {
    return this.change(
      event,
      (task) => {
        task.portChanges = changes;
      },
      'known',
    );
  }

  start(event: TaskEvent) {
    return this.change(event, (task) => {
      this.transition(task, 'running');
      delete task.phase;
      if (task.action !== 'update') {
        delete task.error;
        delete task.log;
      }
      task.startedAt = new Date().toISOString();
      task.updatedAt = task.startedAt;
      task.finishedAt = null;
    });
  }

  downloaded(id: string, percent: number) {
    const task = this.tasks.find((entry) => entry.id === id);
    if (task?.status !== 'running' || task.phase !== 'pulling_images') return;
    this.downloads.set(id, percent);
    this.changes.next();
  }

  progress(event: TaskEvent, phase: TaskPhase) {
    if (taskPhaseSchema(phase) instanceof type.errors) return Promise.resolve();
    this.downloads.delete(event.requestId);
    return this.change(
      event,
      (task) => {
        // The requesting client can time out while this request's worker continues.
        // A real worker stage confirms liveness; persisted interrupted or terminal work stays closed.
        if (task.status !== 'cancelling') this.transition(task, 'running');
        task.phase = phase;
        task.updatedAt = new Date().toISOString();
      },
      'started',
    );
  }

  finish(event: TaskEvent, success: boolean, failure?: TaskFailure) {
    this.downloads.delete(event.requestId);
    return this.change(event, (task) => {
      this.explain(task, success && task.action !== 'update' ? undefined : failure);
      this.transition(task, success ? 'succeeded' : 'failed');
      task.finishedAt = new Date().toISOString();
      task.updatedAt = task.finishedAt;
      if (task.cancellable !== undefined) task.cancellable = false;
    });
  }

  /** Settings and command output only get here through the filters of task-failure.ts. */
  private explain(task: TaskRecord, failure?: TaskFailure) {
    const error = failureReason(failure?.error);
    if (error) task.error = privateOutput(error);
    else delete task.error;
    if (failure?.log) task.log = privateOutput(failure.log);
    else if (task.action !== 'update') delete task.log;
  }

  /** What a paired server reports about an operation that it carries out for this one. A settled operation stays as it is. */
  follow(event: TaskEvent, { status, phase, reason, settled }: Pick<TaskRecord, 'status' | 'phase'> & { reason?: string; settled: boolean }) {
    return this.change(event, (task) => {
      if (!task.server || task.finishedAt) return;
      const now = new Date().toISOString();
      this.explain(task, { error: reason });
      this.transition(task, status);
      if (phase) task.phase = phase;
      else delete task.phase;
      if (status === 'running') task.startedAt ??= now;
      if (settled) task.finishedAt = now;
      task.updatedAt = now;
    });
  }

  setCancellable(event: TaskEvent, value: boolean) {
    return this.change(
      event,
      (task) => {
        task.cancellable = value && ['queued', 'running', 'unconfirmed'].includes(task.status);
      },
      'known',
    );
  }

  /** What an earlier process queued only waits as long as the queue still has it. */
  async settleInherited(unfinished: ReadonlySet<string>) {
    await this.load();
    const lost = this.inherited.filter((task) => neverStarted(task) && !unfinished.has(task.id));
    this.inherited = [];
    for (const task of lost)
      await this.interrupt(
        { requestId: task.id, appUrn: task.appUrn, command: task.action },
        { error: 'Orbis was restarted before this could begin. Nothing was changed.' },
      );
    return lost;
  }

  requeue(task: TaskRecord) {
    return this.change(
      { requestId: task.id, appUrn: task.appUrn, command: task.action },
      (current) => {
        if (!neverStarted(current)) return;
        current.status = 'queued';
        current.cancellable = true;
        current.updatedAt = new Date().toISOString();
      },
      'known',
    );
  }

  cancelling(event: TaskEvent) {
    return this.change(
      event,
      (task) => {
        if (!active.has(task.status)) return;
        this.transition(task, 'cancelling');
        task.cancellable = false;
        task.updatedAt = new Date().toISOString();
      },
      'known',
    );
  }

  cancelled(event: TaskEvent) {
    return this.change(event, (task) => {
      this.transition(task, 'cancelled');
      task.cancellable = false;
      task.finishedAt = new Date().toISOString();
      task.updatedAt = task.finishedAt;
    });
  }

  unconfirmed(event: TaskEvent) {
    return this.change(
      event,
      (task) => {
        if (!active.has(task.status)) return;
        this.transition(task, 'unconfirmed');
        task.updatedAt = new Date().toISOString();
      },
      'known',
    );
  }

  interrupt(event: TaskEvent, failure?: TaskFailure) {
    return this.change(event, (task) => {
      if (task.status === 'interrupted' && task.startedAt) task.error = failureReason(failure?.error) ?? task.error;
      if (!active.has(task.status)) return;
      this.explain(task, failure);
      this.transition(task, 'interrupted');
      task.updatedAt = new Date().toISOString();
    });
  }

  private attentionFile(userId: number) {
    if (!Number.isSafeInteger(userId) || userId <= 0) throw new BadRequestException('Invalid task account.');
    return path.join(this.config.get('directories').dataDir, 'state', 'orbis-tasks', 'attention', `${userId}.json`);
  }

  private async storedAttention(userId: number): Promise<string[]> {
    try {
      const { bytes } = await readPrivateFile(this.attentionFile(userId), { maximum: 256 * 1024 });
      const parsed = taskAttentionLedgerSchema(JSON.parse(bytes.toString()));
      if (parsed instanceof type.errors) throw new Error();
      return parsed.keys;
    } catch (error) {
      if (isMissing(error)) return [];
      throw new ServiceUnavailableException('Task acknowledgements could not be read. Existing records were preserved.');
    }
  }

  async readAttention(userId: number) {
    await this.attentionWrites.settled(userId);
    return { version: 1 as const, keys: await this.storedAttention(userId) };
  }

  async acknowledgeAttention(userId: number, body: unknown) {
    const parsed = taskAttentionLedgerSchema(body);
    if (parsed instanceof type.errors || parsed.keys.length > limit) throw new BadRequestException('Choose up to 300 observed task alerts.');
    this.attentionFile(userId);
    if (parsed.keys.length === 0) return this.readAttention(userId);
    return this.attentionWrites.run(userId, async () => {
      const history = await this.read();
      const current = new Set(history.tasks.map(taskAttentionKey).filter((key): key is string => Boolean(key)));
      if (parsed.keys.some((key) => !current.has(key))) throw new ConflictException('Tasks changed. Refresh task history before acknowledging them.');
      const previous = await this.storedAttention(userId);
      // Missing history is not proof of retirement; preserve older acknowledgements when records are backfilled.
      const keys = [...new Set([...previous, ...parsed.keys])];
      if (keys.length > 4096)
        throw new ServiceUnavailableException('Task acknowledgement storage is full. Existing acknowledgements were preserved.');
      const file = this.attentionFile(userId);
      const directory = path.dirname(file);
      try {
        await fs.mkdir(directory, { recursive: true, mode: 0o700 });
        if (!isPrivateDirectory(await fs.lstat(directory))) throw new Error();
        await writePrivateFile(file, `${JSON.stringify({ version: 1, keys })}\n`);
      } catch {
        throw new ServiceUnavailableException('Task acknowledgements could not be saved. Existing records were preserved.');
      }
      return { version: 1 as const, keys };
    });
  }

  async read(): Promise<TaskHistory> {
    await this.load();
    await this.writes;
    const shown = this.tasks.map((task) => {
      const percent = task.status === 'running' && task.phase === 'pulling_images' ? this.downloads.get(task.id) : undefined;
      return { ...task, ...(percent !== undefined && { percent }) };
    });
    return { tasks: shown, storage: this.storage, sampledAt: new Date().toISOString(), retentionDays, limit };
  }
}
