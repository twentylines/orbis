import { KeyedQueue } from '@/common/keyed-queue';
import { ConflictException, Injectable, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { ConfigurationService } from '@/core/config/configuration.service';
import { AppsRepository } from '@/modules/apps/apps.repository';
import { neverStarted, TasksService } from '@/modules/tasks/tasks.service';
import type { AppJob } from '@runtipi/common/schemas';
import type { AppUrn } from '@runtipi/common/types';
import type { AppEvent, appEventResultSchema } from '@/modules/queue/entities/app-events';
import { AppJobStore, jobInputHash, jobStoreError, type AppJobRecord } from './app-job.store';
import type { TaskFailure } from '@/modules/tasks/task-failure';
import type { TaskPhase } from '@runtipi/common/schemas/task-history';

export type JobEvent = AppEvent & { command: 'backup' | 'update' };
type Result = typeof appEventResultSchema.infer;
export type AppJobContext = {
  signal: AbortSignal;
  check: () => void;
  seal: () => Promise<void>;
  recover: () => Promise<void>;
  rememberActive?: (active: NonNullable<AppJobRecord['activeContainers']>) => Promise<void>;
  progress: (phase: TaskPhase) => Promise<void>;
};
type LiveJob = { context: AppJobContext; controller: AbortController; cancellable: boolean; done: Promise<void>; resolve: () => void };
const settledStates: AppJobRecord['state'][] = ['succeeded', 'failed', 'cancelled'];
const isCut = ({ state, startedAt }: AppJobRecord) => state === 'interrupted' || (startedAt !== null && !settledStates.includes(state));
export const interrupted = (): Result => ({ success: false, message: 'The operation was cut off, and Orbis could not continue it.' });

@Injectable()
export class AppJobService implements OnModuleDestroy, OnModuleInit {
  private readonly downloads = new Map<string, { appUrn: AppUrn; controller: AbortController }>();
  private readonly live = new Map<string, LiveJob>();
  private readonly writes = new KeyedQueue();
  private closing = false;

  constructor(
    private readonly config: ConfigurationService,
    private readonly apps: AppsRepository,
    private readonly tasks: TasksService,
  ) {}

  private store() {
    return new AppJobStore(this.config.get('directories').dataDir);
  }

  async onModuleInit() {
    for (const task of (await this.tasks.read()).tasks) {
      if (task.cancellable === undefined || !['backup', 'update'].includes(task.action) || !neverStarted(task)) continue;
      try {
        const record = await this.store().read(task.id);
        if (!record || record.state !== 'queued' || record.appUrn !== task.appUrn || record.command !== task.action || record.startedAt !== null)
          continue;
        await this.identity(record, true);
        await this.tasks.requeue(task);
      } catch {
        // Display history cannot substitute for an admitted operation record.
      }
    }
  }

  /** What the queue does not have any more must not keep its app reserved, whether the history knows it or not. Runs before any command. */
  async release(queued: ReadonlySet<string>) {
    for (const { requestId } of await this.store().list()) {
      if (queued.has(requestId)) continue;
      await this.writes
        .run(requestId, async () => {
          const record = await this.store().read(requestId);
          if (!record) return;
          if (isCut(record)) await this.markCut(record);
          else if (['queued', 'cancel-requested'].includes(record.state)) await this.save(record, { state: 'failed' });
        })
        .catch(() => undefined);
    }
  }

  /** It keeps its app until it is settled or the app is removed. */
  private async markCut(record: AppJobRecord) {
    if (record.state !== 'interrupted') await this.save(record, { state: 'interrupted' });
  }

  private async identity(record: AppJobRecord, preparing = false) {
    if ((await this.store().current(record.appUrn))?.requestId !== record.requestId) throw jobStoreError();
    const current = await this.apps.getAppByUrn(record.appUrn);
    if (
      !current ||
      current.id !== record.appId ||
      current.createdAt !== record.appCreatedAt ||
      `${current.appName}:${current.appStoreSlug}` !== record.appUrn ||
      (preparing && (current.version !== record.appVersion || current.status !== (record.command === 'backup' ? 'backing_up' : 'updating')))
    )
      throw jobStoreError();
    return current;
  }
  private async recorded(event: JobEvent) {
    const record = await this.store().read(event.requestId);
    if (
      !record ||
      event.jobVersion !== 1 ||
      record.requestId !== event.requestId ||
      record.appUrn !== event.appUrn ||
      record.command !== event.command ||
      record.inputSha256 !== jobInputHash(event)
    )
      throw jobStoreError();
    return record;
  }
  private async save(record: AppJobRecord, change: Partial<AppJobRecord>) {
    const next = { ...record, ...change, updatedAt: Date.now() };
    await this.store().write(next, record);
    return next;
  }

  async admit(event: JobEvent, app: Awaited<ReturnType<AppsRepository['getAppByUrn']>>) {
    if (this.closing || event.jobVersion !== 1 || !app || !['running', 'stopped'].includes(app.status))
      throw new ConflictException('Wait for the current app operation to finish.');
    const now = Date.now();
    const record: AppJobRecord = {
      version: 1,
      requestId: event.requestId,
      appUrn: event.appUrn,
      command: event.command,
      appId: app.id,
      appCreatedAt: app.createdAt,
      appVersion: app.version,
      previousStatus: app.status as 'running' | 'stopped',
      inputSha256: jobInputHash(event),
      state: 'queued',
      createdAt: now,
      updatedAt: now,
      startedAt: null,
      cancelRequestedAt: null,
    };
    if (`${app.appName}:${app.appStoreSlug}` !== event.appUrn) throw jobStoreError();
    await this.writes.run(`app:${event.appUrn}`, async () => {
      const row = await this.apps.getAppByUrn(event.appUrn);
      if (!row || row.id !== app.id || row.createdAt !== app.createdAt || row.version !== app.version || !['running', 'stopped'].includes(row.status))
        throw jobStoreError();
      const current = await this.store().current(event.appUrn);
      if (current) {
        const previous = await this.store().read(current.requestId);
        if (!previous || !settledStates.includes(previous.state))
          throw new ConflictException('This app already has an unfinished operation. Review it before starting another.');
      }
      await this.store().write(record);
      await this.store().write(record, current ?? undefined, true);
    });
    await this.tasks.enqueue(event);
    await this.tasks.setCancellable(event, true);
  }

  async abandon(event: JobEvent, error = 'The app could not be prepared for this. Nothing was changed.') {
    await this.writes.run(event.requestId, async () => {
      const record = await this.recorded(event);
      if (record.startedAt !== null) throw jobStoreError();
      await this.save(record, { state: 'failed' });
      await this.tasks.finish(event, false, { error });
    });
  }

  async begin(event: JobEvent, resuming: boolean): Promise<{ context?: AppJobContext; result?: Result; fresh?: boolean }> {
    return this.writes.run(event.requestId, async () => {
      if (this.closing || this.live.has(event.requestId)) throw new ConflictException('The operation already has a worker.');
      const record = await this.recorded(event);
      await this.identity(record, record.state === 'queued' || (record.state === 'cancel-requested' && record.startedAt === null));
      if (record.state === 'cancelled') return { result: { success: false, cancelled: true, statePreserved: true, message: 'Operation cancelled.' } };
      if (isCut(record) && (event.command === 'backup' || record.cancelRequestedAt !== null)) {
        await this.markCut(record);
        return { result: interrupted() };
      }
      if (record.cancelRequestedAt !== null && record.startedAt !== null) return { result: interrupted() };
      if (record.state === 'cancel-requested') {
        await this.save(record, { state: 'cancelled' });
        await this.tasks.cancelled(event);
        return {
          result: {
            success: false,
            cancelled: true,
            statePreserved: true,
            updateStatus: record.previousStatus,
            message: 'Operation cancelled before it started.',
          },
        };
      }
      if (record.state === 'failed' || (record.state === 'interrupted' && event.command !== 'update')) return { result: interrupted() };
      if (record.state === 'succeeded') {
        if (!resuming) return { result: { success: true, alreadyCompleted: true, message: 'Operation already completed.' } };
      } else if (record.state !== 'queued' && !resuming) throw jobStoreError();
      // Recovery of an already issued update uses its existing durable stage. It never becomes newly cancellable.
      const cancellable = record.state === 'queued';
      const controller = new AbortController();
      const { promise: done, resolve } = Promise.withResolvers<void>();
      const close = (allowed: () => Promise<AppJobRecord>) =>
        this.writes.run(event.requestId, async () => {
          const current = await allowed();
          if (current.state === 'running') await this.save(current, { state: 'sealed' });
          entry.cancellable = false;
          await this.tasks.setCancellable(event, false);
        });
      const check = () => {
        if (this.live.get(event.requestId) !== entry) throw jobStoreError();
        controller.signal.throwIfAborted();
      };
      const context: AppJobContext = {
        signal: controller.signal,
        check,
        progress: (phase) => this.tasks.progress(event, phase),
        rememberActive: (activeContainers) =>
          this.writes.run(event.requestId, async () => {
            check();
            await this.save(await this.recorded(event), { activeContainers });
          }),
        recover: () =>
          close(async () => {
            const current = await this.recorded(event);
            if (this.live.get(event.requestId) !== entry) throw jobStoreError();
            return current;
          }),
        seal: () =>
          close(async () => {
            check();
            const current = await this.recorded(event);
            await this.identity(current);
            if (!['running', 'sealed', 'succeeded'].includes(current.state)) throw jobStoreError();
            return current;
          }),
      };
      const entry: LiveJob = { controller, context, cancellable, done, resolve };
      if (record.state === 'queued') await this.save(record, { state: 'running', startedAt: Date.now() });
      this.live.set(event.requestId, entry);
      await this.tasks.setCancellable(event, cancellable);
      return { context, fresh: cancellable };
    });
  }

  async finish(event: JobEvent, context: AppJobContext, response: Result, failure?: TaskFailure): Promise<Result> {
    let result = response;
    return this.writes.run(event.requestId, async () => {
      const entry = this.live.get(event.requestId);
      if (!entry || entry.context !== context) throw jobStoreError();
      try {
        const record = await this.recorded(event);
        await this.identity(record);
        if (context.signal.aborted && result.success) result = interrupted();
        const cancelled = context.signal.aborted && !result.success && result.statePreserved === true;
        const state = result.success ? 'succeeded' : cancelled ? 'cancelled' : result.statePreserved === true ? 'failed' : 'interrupted';
        await this.save(record, { state, ...(state === 'interrupted' && !record.reason && failure?.error && { reason: failure.error }) });
        if (cancelled) await this.tasks.cancelled(event);
        else if (state === 'interrupted') await this.tasks.interrupt(event, failure);
        else await this.tasks.finish(event, result.success, failure);
        return cancelled ? { ...result, cancelled: true, message: 'Operation cancelled. The previous app state was preserved.' } : result;
      } finally {
        this.live.delete(event.requestId);
        entry.resolve();
        await this.tasks.setCancellable(event, false);
      }
    });
  }

  // Only the worker holding the install receipt can open this window.
  // Close it synchronously before publishing images or creating storage.
  async pullInstall<T>(appUrn: AppUrn, requestId: string, controller: AbortController, pull: () => Promise<T>) {
    const event = { appUrn, requestId, command: 'install' as const };
    if (this.downloads.has(requestId)) throw jobStoreError();
    this.downloads.set(requestId, { appUrn, controller });
    try {
      await this.tasks.setCancellable(event, true);
      controller.signal.throwIfAborted();
      const result = await pull();
      controller.signal.throwIfAborted();
      return result;
    } finally {
      this.downloads.delete(requestId);
      await this.tasks.setCancellable(event, false);
    }
  }

  async cancel(appUrn: AppUrn, requestId: string, shutdown = false) {
    const download = this.downloads.get(requestId);
    if (download) {
      if (download.appUrn !== appUrn || download.controller.signal.aborted) throw new ConflictException('Download no longer available.');
      download.controller.abort(new Error('Download cancelled.'));
      await this.tasks.cancelling({ requestId, appUrn, command: 'install' });
      return this.getJob(appUrn, requestId);
    }
    await this.writes.run(requestId, async () => {
      const record = await this.store().read(requestId);
      if (!record || record.appUrn !== appUrn) throw new ConflictException('This operation is no longer available.');
      await this.identity(record, record.state === 'queued');
      const entry = this.live.get(requestId);
      if (
        (this.closing && !shutdown) ||
        !['queued', 'running', 'cancel-requested'].includes(record.state) ||
        (record.startedAt !== null && !entry?.cancellable)
      )
        throw new ConflictException('This operation cannot be cancelled while deployment or recovery is in progress.');
      if (record.state !== 'cancel-requested') await this.save(record, { state: 'cancel-requested', cancelRequestedAt: Date.now() });
      entry?.controller.abort(new Error('Operation cancelled.'));
      await this.tasks.cancelling({ requestId, appUrn, command: record.command });
    });
    return this.getJob(appUrn, requestId);
  }

  async withCurrent(event: JobEvent, apply: () => Promise<void>) {
    return this.writes.run(`app:${event.appUrn}`, async () => {
      if (!(await this.store().read(event.requestId))) return false;
      const current = await this.identity(await this.recorded(event)).catch(() => undefined);
      if (!current) return false;
      await apply();
      return true;
    });
  }

  private async latest(appUrn: AppUrn) {
    const current = await this.store().current(appUrn);
    if (!current) return null;
    const record = await this.store().read(current.requestId);
    if (!record || record.appUrn !== appUrn || record.command !== current.command) throw jobStoreError();
    return record;
  }

  /** One that ended halfway holds the app for everything except stopping or removing it. */
  async hasUnsettledJob(appUrn: AppUrn, ending = false): Promise<boolean> {
    const record = await (ending ? this.latest(appUrn).catch(() => null) : this.latest(appUrn));
    if (!record || settledStates.includes(record.state)) return false;
    return !(ending && isCut(record) && !this.live.has(record.requestId));
  }

  /** The app is gone, so it can be installed again without the operation that ended halfway. */
  async forgetInterrupted(appUrn: AppUrn) {
    const record = await this.latest(appUrn).catch(() => undefined);
    if (record === undefined) await this.setAside(appUrn);
    else if (record && isCut(record)) await this.save(record, { state: 'failed' });
  }

  setAside(appUrn: AppUrn) {
    return this.store().setAside(appUrn);
  }

  /** The operation that began, never got an outcome, and has no worker any more. */
  async cutOff(appUrn: AppUrn): Promise<AppJobRecord | null> {
    const record = await this.latest(appUrn);
    if (!record || !isCut(record) || this.live.has(record.requestId)) return null;
    return record;
  }

  private async changeCutOff({ requestId, appUrn }: AppJobRecord, change: Partial<AppJobRecord>, tell?: (event: AppJobRecord) => Promise<void>) {
    await this.writes.run(requestId, async () => {
      const record = await this.cutOff(appUrn);
      if (record?.requestId !== requestId) return;
      // The task first: a cut in between only repeats this.
      await tell?.(record);
      if (Object.entries(change).some(([key, value]) => Reflect.get(record, key) !== value)) await this.save(record, change);
    });
  }

  settle(cutOff: AppJobRecord, success: boolean, failure: TaskFailure) {
    return this.changeCutOff(cutOff, { state: success ? 'succeeded' : 'failed' }, (event) => this.tasks.finish(event, success, failure));
  }

  hold(cutOff: AppJobRecord, failure: TaskFailure, reason?: string) {
    return this.changeCutOff(cutOff, { state: 'interrupted', ...(reason && { reason: reason.slice(0, 600) }) }, (event) =>
      this.tasks.interrupt(event, failure),
    );
  }

  /** The user stopped the app meanwhile, so it is not started once its operation is settled. */
  async rememberStopped(appUrn: AppUrn) {
    const record = await this.cutOff(appUrn).catch(() => null);
    if (record) await this.changeCutOff(record, { previousStatus: 'stopped' });
  }

  async getJob(appUrn: AppUrn, requestId?: string): Promise<{ job: AppJob | null }> {
    const history = await this.tasks.read();
    const task = history.tasks.find(
      (value) =>
        value.appUrn === appUrn &&
        (['backup', 'update'].includes(value.action) || (value.action === 'install' && value.cancellable !== undefined)) &&
        (!requestId || value.id === requestId),
    );
    if (!task) return { job: null };
    const record = task.action === 'install' ? undefined : await this.store().read(task.id);
    if (record && (record.appUrn !== appUrn || record.command !== task.action)) throw jobStoreError();
    const entry = this.live.get(task.id);
    const eligible = !!record && (record.state === 'queued' || (record.state === 'running' && !!entry?.cancellable));
    const download = this.downloads.get(task.id);
    const cancellable =
      task.action === 'install'
        ? !!download && download.appUrn === appUrn && !download.controller.signal.aborted
        : eligible &&
          !!record &&
          (await this.identity(record, record.state === 'queued').then(
            () => true,
            () => false,
          ));
    return {
      job: {
        requestId: task.id,
        appUrn,
        command: task.action as AppJob['command'],
        status: task.status,
        ...(task.phase ? { phase: task.phase } : {}),
        cancellable,
        startedAt: Date.parse(task.startedAt ?? task.createdAt),
        updatedAt: Date.parse(task.updatedAt),
        message: '',
      },
    };
  }

  async onModuleDestroy() {
    this.closing = true;
    const active = [...this.live.entries()];
    for (const [id, entry] of active) {
      if (!entry.cancellable) continue;
      const record = await this.store().read(id);
      if (record) await this.cancel(record.appUrn, id, true).catch(() => undefined);
    }
    await Promise.all(active.map(([, entry]) => entry.done));
  }
}
