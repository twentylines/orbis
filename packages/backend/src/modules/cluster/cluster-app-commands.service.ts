import fs from 'node:fs/promises';
import path from 'node:path';
import { BadRequestException, ConflictException, HttpException, Injectable, NotFoundException } from '@nestjs/common';
import { type } from 'arktype';
import { pause } from '@/common/app-changes';
import { TranslatableError } from '@/common/error/translatable-error';
import { isMissing, readPrivateFile } from '@/common/read-private-file';
import { writePrivateFile } from '@/common/write-private-file';
import { ConfigurationService } from '@/core/config/configuration.service';
import { LoggerService } from '@/core/logger/logger.service';
import messages from '@/modules/i18n/translations/en.json';
import { AppLifecycleService } from '../app-lifecycle/app-lifecycle.service';
import { AppsRepository } from '../apps/apps.repository';
import { failureReason } from '../tasks/task-failure';
import { TasksService } from '../tasks/tasks.service';
import { DockerService } from '../docker/docker.service';
import { ClusterInstallService } from './cluster-install.service';
import { clusterAppCommand, clusterLogRequest, requestId, requestIds, type ClusterAppCommand, type ClusterAppReport } from './cluster-app.schema';

const entrySchema = type({ id: requestId, at: 'number', 'refused?': 'string', 'never?': 'true' });
const ledgerSchema = type({ version: '1', requests: entrySchema.array() });
type Entry = typeof entrySchema.infer;

const limit = 1000;
const retention = 30 * 24 * 60 * 60 * 1000;
/** Long enough for nearly every refusal, and well below the time after which the admin server gives up on an answer. */
const admissionWait = 5000;

function describe(error: unknown) {
  if (error instanceof TranslatableError) {
    const { message, intlParams } = error.getResponse() as { message: string; intlParams?: Record<string, string | undefined> };
    const text = (messages as Record<string, string>)[message] ?? message;
    return text.replace(/{{(\w+)}}/g, (_match, name: string) => intlParams?.[name] ?? '');
  }
  if (error instanceof HttpException) return error.message;
  return `Orbis could not start this. ${error instanceof Error ? error.message : String(error)}`;
}

/** An error can repeat what was entered, so it passes the same filter as every other recorded reason. */
const refusal = (error: unknown, command: ClusterAppCommand) =>
  failureReason(describe(error), command.action === 'install' ? (command.form as Record<string, unknown>) : {}) ?? 'This server gave no reason.';

/** Carries out what the admin server asks for. Each request is written down before it begins, so that it can never begin twice. */
@Injectable()
export class ClusterAppCommandsService {
  private readonly admitting = new Map<string, Promise<void>>();
  private queue: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly config: ConfigurationService,
    private readonly lifecycle: AppLifecycleService,
    private readonly apps: AppsRepository,
    private readonly tasks: TasksService,
    private readonly installs: ClusterInstallService,
    private readonly docker: DockerService,
    private readonly logger: LoggerService,
  ) {}

  private file() {
    return path.join(this.config.get('directories').dataDir, 'state', 'cluster-app-requests.json');
  }

  private async load(): Promise<Entry[]> {
    const file = this.file();
    try {
      const { bytes } = await readPrivateFile(file, { maximum: 2 * 1024 * 1024 });
      const ledger = ledgerSchema(JSON.parse(bytes.toString()));
      if (ledger instanceof type.errors) throw new SyntaxError(ledger.summary);
      return ledger.requests;
    } catch (error) {
      if (isMissing(error)) return [];
      if (!(error instanceof SyntaxError)) throw error;
      // The signature already refuses a repeated request, and task history still knows what began.
      this.logger.warn('The saved requests of the admin server were unreadable and have been set aside.', error);
      await fs.rename(file, `${file}.unreadable`);
      return [];
    }
  }

  private change<T>(update: (entries: Entry[]) => T): Promise<T> {
    const pending = this.queue.then(async () => {
      const entries = await this.load();
      const before = JSON.stringify(entries);
      const result = update(entries);
      if (JSON.stringify(entries) === before) return result;
      const oldest = Date.now() - retention;
      const requests = entries.filter(({ at }) => at >= oldest).slice(-limit);
      const file = this.file();
      await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
      await writePrivateFile(file, `${JSON.stringify({ version: 1, requests })}\n`);
      return result;
    });
    this.queue = pending.catch(() => undefined);
    return pending;
  }

  async run(payload: Record<string, unknown>): Promise<ClusterAppReport> {
    const { id, command: value, ...rest } = payload;
    const command = clusterAppCommand(value);
    if (!requestId.allows(id) || Object.keys(rest).length) throw new BadRequestException('Check the app command.');
    let work = this.admitting.get(id);
    if (!work) {
      work = this.admit(id, command).finally(() => this.admitting.delete(id));
      this.admitting.set(id, work);
    }
    await Promise.race([work, pause(admissionWait)]);
    return this.report(id);
  }

  private async admit(id: string, command: ClusterAppCommand) {
    const known = await this.change((entries) => {
      if (entries.some((entry) => entry.id === id)) return true;
      entries.push({ id, at: Date.now() });
      return false;
    }).catch((error) => {
      this.logger.error('A request of the admin server could not be saved.', error);
      throw new ConflictException('This server could not save the request, so nothing was changed. Check its free space and storage permissions.');
    });
    if (known) return;
    try {
      await this.carryOut(id, command);
    } catch (error) {
      const refused = refusal(error, command);
      this.logger.warn(`The admin server asked to ${command.action} ${command.urn}, which was refused: ${refused}`);
      await this.change((entries) => {
        const entry = entries.find((candidate) => candidate.id === id);
        if (entry) entry.refused = refused;
      }).catch((failure) => this.logger.error('The refusal could not be saved.', failure));
    }
  }

  private async carryOut(requestId: string, command: ClusterAppCommand) {
    const { action, urn: appUrn } = command;
    if ((await this.tasks.read()).tasks.some(({ id }) => id === requestId)) throw new ConflictException('This request is already in use.');
    const app = await this.apps.getAppByUrn(appUrn);
    if (app?.status === 'missing' && !['install', 'uninstall'].includes(action))
      throw new ConflictException('The files of this app are missing on this server. Uninstall it, or open Orbis there to repair it.');
    if (app && !['running', 'stopped', 'missing'].includes(app.status))
      throw new ConflictException(
        `Another operation is still changing this app (${app.status.replaceAll('_', ' ')}). Try again when it has finished.`,
      );
    this.logger.info(`The admin server asked to ${action} ${appUrn}`);
    switch (command.action) {
      case 'install': {
        const result = await this.installs.install({ urn: appUrn, form: command.form }, requestId);
        if (!result.accepted) throw new ConflictException(result.message);
        return;
      }
      case 'start':
        return this.lifecycle.startApp({ appUrn, requestId });
      case 'stop':
        return this.lifecycle.stopApp({ appUrn, requestId });
      case 'restart':
        return this.lifecycle.restartApp({ appUrn, requestId });
      case 'update':
        return this.lifecycle.updateApp({ appUrn, performBackup: true, requestId });
      case 'uninstall':
        return this.lifecycle.uninstallApp({ appUrn, removeBackups: command.removeBackups, requestId });
    }
  }

  async logs(payload: Record<string, unknown>) {
    const { urn: appUrn, lines } = clusterLogRequest(payload);
    if (!(await this.apps.getAppByUrn(appUrn))) throw new NotFoundException('This app is not installed on this server.');
    try {
      return await this.docker.getLogsSnapshot(lines, appUrn);
    } catch (error) {
      this.logger.error(`The log of ${appUrn} could not be read for the admin server.`, error);
      throw new ConflictException('Docker could not read the log of this app. Try again, or open the app on that server.');
    }
  }

  async results(payload: Record<string, unknown>) {
    if (!requestIds.allows(payload.ids) || Object.keys(payload).length !== 1) throw new BadRequestException('Check the requested results.');
    const results: ClusterAppReport[] = [];
    for (const id of payload.ids) results.push(await this.report(id));
    return { results };
  }

  private async task(id: string) {
    return (await this.tasks.read()).tasks.find((task) => task.id === id && !task.server);
  }

  private async report(id: string): Promise<ClusterAppReport> {
    if (this.admitting.has(id)) return { id, known: true, settled: false, status: 'queued' };
    const before = await this.task(id);
    if (before?.status === 'succeeded') return { id, known: true, settled: true, status: 'succeeded' };
    const unfinished = await this.lifecycle.isUnfinished(id);
    const task = await this.task(id);
    // Asking for a request that never came in closes it: if it still arrives late, it is not carried out any more.
    const entry = await this.change((entries): Entry => {
      const found = entries.find((candidate) => candidate.id === id);
      if (found) return found;
      const added: Entry = { id, at: Date.now(), ...(task || unfinished ? {} : { never: true }) };
      entries.push(added);
      return added;
    });
    if (entry.never) return { id, known: false };
    if (entry.refused) return { id, known: true, settled: true, status: 'failed', reason: entry.refused };
    if (task?.status === 'succeeded') return { id, known: true, settled: true, status: 'succeeded' };
    if (unfinished) {
      const status = task && ['queued', 'cancelling'].includes(task.status) ? task.status : 'running';
      return { id, known: true, settled: false, status, ...(task?.phase ? { phase: task.phase } : {}) };
    }
    const status = task?.status === 'failed' || task?.status === 'cancelled' ? task.status : 'interrupted';
    return { id, known: true, settled: true, status, ...(task?.error ? { reason: task.error } : {}) };
  }
}
