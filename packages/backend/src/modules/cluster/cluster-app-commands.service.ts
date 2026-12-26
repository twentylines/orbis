import fs from 'node:fs/promises';
import path from 'node:path';
import { BadRequestException, ConflictException, HttpException, Injectable, NotFoundException, type OnApplicationBootstrap } from '@nestjs/common';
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
import { pairingId } from './cluster-certificate';
import { ClusterInstallService } from './cluster-install.service';
import { ClusterStateService } from './cluster-state.service';
import {
  clusterAppCommand,
  clusterLogRequest,
  inOrderOfTime,
  newestLines,
  requestId,
  resultRequests,
  type ClusterAppCommand,
  type ClusterAppReport,
} from './cluster-app.schema';

const entrySchema = type({ id: requestId, at: 'number', pairing: 'string', 'refused?': 'string', 'missing?': "'never' | 'unknown'" });
/** Every request that came in after `since` is listed. */
const ledgerSchema = type({ version: '1', since: 'number', requests: entrySchema.array() });
type Entry = typeof entrySchema.infer;
type Ledger = typeof ledgerSchema.infer;

const limit = 1000;
const retention = 30 * 24 * 60 * 60 * 1000;
/** The clocks of the two servers may differ by a minute each way. */
const clockMargin = 2 * 60 * 1000;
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
export class ClusterAppCommandsService implements OnApplicationBootstrap {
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
    private readonly state: ClusterStateService,
  ) {
    this.lifecycle.checkPairings((pairing) => this.outdated(pairing));
  }

  onApplicationBootstrap() {
    void this.change(() => undefined).catch((error) => this.logger.warn('The list of admin server requests could not be prepared.', error));
  }

  private file() {
    return path.join(this.config.get('directories').dataDir, 'state', 'cluster-app-requests.json');
  }

  private async load(): Promise<Ledger | undefined> {
    const file = this.file();
    try {
      const { bytes } = await readPrivateFile(file, { maximum: 2 * 1024 * 1024 });
      const ledger = ledgerSchema(JSON.parse(bytes.toString()));
      if (ledger instanceof type.errors) throw new SyntaxError(ledger.summary);
      return ledger;
    } catch (error) {
      if (isMissing(error)) return undefined;
      if (!(error instanceof SyntaxError)) throw error;
      this.logger.warn('The saved requests of the admin server were unreadable and have been set aside.', error);
      await fs.rename(file, `${file}.unreadable`);
      return undefined;
    }
  }

  private change<T>(update: (ledger: Ledger) => T): Promise<T> {
    const pending = this.queue.then(async () => {
      const saved = await this.load();
      const ledger = structuredClone(saved ?? { version: 1 as const, since: Date.now(), requests: [] });
      const result = update(ledger);
      if (saved && JSON.stringify(ledger) === JSON.stringify(saved)) return result;
      const oldest = Date.now() - retention;
      const requests = ledger.requests.filter(({ at }) => at >= oldest).slice(-limit);
      const kept = new Set(requests);
      const since = Math.max(ledger.since, ...ledger.requests.filter((entry) => !kept.has(entry)).map(({ at }) => at));
      const file = this.file();
      await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
      await writePrivateFile(file, `${JSON.stringify({ version: 1, since, requests })}\n`);
      return result;
    });
    this.queue = pending.catch(() => undefined);
    return pending;
  }

  async run(payload: Record<string, unknown>, pairing: string): Promise<ClusterAppReport> {
    const { id, command: value, ...rest } = payload;
    const command = clusterAppCommand(value);
    if (!requestId.allows(id) || Object.keys(rest).length) throw new BadRequestException('Check the app command.');
    let work = this.admitting.get(id);
    if (!work) {
      work = this.admit(id, command, pairing).finally(() => this.admitting.delete(id));
      this.admitting.set(id, work);
    }
    await Promise.race([work, pause(admissionWait)]);
    return this.report({ id, at: Date.now() }, pairing);
  }

  private async admit(id: string, command: ClusterAppCommand, pairing: string) {
    const known = await this.change(({ requests }) => {
      if (requests.some((entry) => entry.id === id)) return true;
      requests.push({ id, at: Date.now(), pairing });
      return false;
    }).catch((error) => {
      this.logger.error('A request of the admin server could not be saved.', error);
      throw new ConflictException('This server could not save the request, so nothing was changed. Check its free space and storage permissions.');
    });
    if (known) return;
    try {
      await this.carryOut(id, command, pairing);
    } catch (error) {
      const refused = refusal(error, command);
      this.logger.warn(`The admin server asked to ${command.action} ${command.urn}, which was refused: ${refused}`);
      await this.change(({ requests }) => {
        const entry = requests.find((candidate) => candidate.id === id);
        if (entry) entry.refused = refused;
      }).catch((failure) => this.logger.error('The refusal could not be saved.', failure));
    }
  }

  /** A request can wait in the queue for longer than its pairing lasts. */
  private async outdated(pairing: string) {
    try {
      const { id, admin, group, peers } = await this.state.read();
      if (group?.arrangement === 'equal' && peers.some((p) => pairing === pairingId(p.id, id, p.secret))) return undefined;
      if (admin && pairing === pairingId(admin.id, id, admin.secret)) return undefined;
      return 'The server that asked for this is no longer paired in the same way, so nothing was changed.';
    } catch (error) {
      this.logger.error('The pairing with the admin server could not be read.', error);
      return 'This server could not read whether it is still paired with the server that asked for this, so nothing was changed.';
    }
  }

  private async carryOut(requestId: string, command: ClusterAppCommand, pairing: string) {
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
        const result = await this.installs.install({ urn: appUrn, form: command.form, repository: command.repository }, { requestId, pairing });
        if (!result.accepted) throw new ConflictException(result.message);
        return;
      }
      case 'start':
        return this.lifecycle.startApp({ appUrn, requestId, pairing, installation: command.installation });
      case 'stop':
        return this.lifecycle.stopApp({ appUrn, requestId, pairing, installation: command.installation });
      case 'restart':
        return this.lifecycle.restartApp({ appUrn, requestId, pairing, installation: command.installation });
      case 'update':
        return this.lifecycle.updateApp({ appUrn, performBackup: true, requestId, pairing, installation: command.installation });
      case 'uninstall':
        return this.lifecycle.uninstallApp({ appUrn, removeBackups: command.removeBackups, requestId, pairing, installation: command.installation });
    }
  }

  async logs(payload: Record<string, unknown>) {
    const { urn: appUrn, lines } = clusterLogRequest(payload);
    if (!(await this.apps.getAppByUrn(appUrn))) throw new NotFoundException('This app is not installed on this server.');
    try {
      const { text, truncated } = await this.docker.getLogsSnapshot(lines, appUrn);
      const newest = newestLines({ text: inOrderOfTime(text), truncated }, lines);
      return { text: newest.lines.join('\n'), truncated: newest.truncated };
    } catch (error) {
      this.logger.error(`The log of ${appUrn} could not be read for the admin server.`, error);
      throw new ConflictException('Docker could not read the log of this app. Try again, or open the app on that server.');
    }
  }

  async results(payload: Record<string, unknown>, pairing: string) {
    if (!resultRequests.allows(payload.requests) || Object.keys(payload).length !== 1) throw new BadRequestException('Check the requested results.');
    const results: ClusterAppReport[] = [];
    for (const request of payload.requests) results.push(await this.report(request, pairing));
    return { results };
  }

  private async report({ id, at }: { id: string; at: number }, pairing: string): Promise<ClusterAppReport> {
    // Asking for a request that never came in closes it: if it still arrives late, it is not carried out any more.
    const entry = await this.change(({ since, requests }): Entry => {
      const found = requests.find((candidate) => candidate.id === id);
      if (found) return found;
      const added: Entry = { id, at: Date.now(), pairing, missing: at > since + clockMargin ? 'never' : 'unknown' };
      requests.push(added);
      return added;
    });
    if (entry.pairing !== pairing || entry.missing === 'unknown') return { id, known: false, unsure: true };
    if (entry.missing) return { id, known: false };
    if (this.admitting.has(id)) return { id, known: true, settled: false, status: 'queued' };
    if (entry.refused) return { id, known: true, settled: true, status: 'failed', reason: entry.refused };
    // In this order, a task that is no longer unfinished has its final state.
    const unfinished = await this.lifecycle.isUnfinished(id);
    const task = (await this.tasks.read()).tasks.find((candidate) => candidate.id === id && !candidate.server);
    if (task?.status === 'succeeded') return { id, known: true, settled: true, status: 'succeeded' };
    if (unfinished) {
      const status = task && ['queued', 'cancelling'].includes(task.status) ? task.status : 'running';
      return { id, known: true, settled: false, status, ...(task?.phase ? { phase: task.phase } : {}) };
    }
    if (task?.action === 'update' && task.status === 'interrupted' && (await this.lifecycle.unfinishedUpdate(task.appUrn))?.requestId === id)
      return { id, known: true, settled: false, status: 'interrupted', reason: task.error };
    const status = task?.status === 'failed' || task?.status === 'cancelled' ? task.status : 'interrupted';
    const reason = task ? task.error : 'That server has no record of how this ended. Check the app there.';
    return { id, known: true, settled: true, status, ...(reason ? { reason } : {}) };
  }
}
