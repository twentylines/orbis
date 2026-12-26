import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import {
  BadRequestException,
  ConflictException,
  HttpException,
  Injectable,
  NotFoundException,
  type OnApplicationBootstrap,
  type OnModuleDestroy,
  ServiceUnavailableException,
} from '@nestjs/common';
import type { TaskRecord } from '@runtipi/common/schemas/task-history';
import type { AppUrn } from '@runtipi/common/types';
import { LoggerService } from '@/core/logger/logger.service';
import { hasAvailableUpdate } from '../app-lifecycle/app-lifecycle.service';
import { TasksService } from '../tasks/tasks.service';
import {
  clusterAppCommand,
  clusterAppInventory,
  clusterAppReport,
  RESULT_BATCH,
  UNSUPPORTED_COMMAND,
  type ClusterAppCommand,
  type ClusterAppReport,
} from './cluster-app.schema';
import { pairingId } from './cluster-certificate';
import { ClusterStateService, inCharge } from './cluster-state.service';
import { ClusterNotCarriedOutException } from './cluster-transport';

type Server = NonNullable<TaskRecord['server']>;
type RemoteTask = TaskRecord & { server: Server };
type Event = ReturnType<typeof eventOf>;
type Prepared = { event: Event; command: ClusterAppCommand };
type Line = { failures: number; asking: boolean; timer?: NodeJS.Timeout };
const UNSAVED = 'This server could not save the task, so nothing was sent. Check its free space, or try again when other tasks have finished.';
const isOpen = (task: TaskRecord): task is RemoteTask => task.server !== undefined && !task.finishedAt;
const remoteUrn = (server: Server, command: ClusterAppCommand) => `${server.id}/${command.urn}` as AppUrn;
const validName = (name: unknown): name is string => typeof name === 'string' && name.trim() !== '' && name.length <= 200 && !/\p{Cc}/u.test(name);
const eventOf = ({ id, appUrn, action, server }: RemoteTask) => ({ requestId: id, appUrn, command: action, server });

/** Whether the paired server certainly did nothing. Once a request may have arrived, only that server can tell. */
export const nothingHappened = (error: unknown) =>
  error instanceof ClusterNotCarriedOutException || (error instanceof HttpException && !(error instanceof ServiceUnavailableException));
export const isUnsupported = (error: unknown) => error instanceof ClusterNotCarriedOutException && error.detail === UNSUPPORTED_COMMAND;

function refusal(error: unknown, server: string) {
  if (error instanceof NotFoundException)
    return `${server} was removed or paired again in the meantime, so nothing was changed. Look at it again first.`;
  if (!(error instanceof ClusterNotCarriedOutException)) return error instanceof Error ? error.message : String(error);
  if (isUnsupported(error)) return `${server} runs an older Orbis that cannot do this from here. Update Orbis on ${server} first.`;
  if (error.kind === 'unreachable')
    return `${server} cannot be reached, so nothing was changed. Check that it is switched on and connected, then try again.`;
  if (error.kind === 'signature')
    return `${server} did not accept the command, so nothing was changed. Check that the clocks of both servers are right. If they are, remove ${server} from the cluster and pair it again.`;
  return error.detail ?? `${server} is not ready, so nothing was changed. Try again in a moment.`;
}

function silence(error: unknown, server: string) {
  const later = 'The result appears here as soon as it answers again.';
  if (error instanceof ClusterNotCarriedOutException && error.kind === 'signature')
    return `${server} no longer accepts questions from this server. Check that the clocks of both servers are right. ${later}`;
  if (error instanceof ConflictException) return error.message;
  return `The connection to ${server} was lost. ${later}`;
}

/** Follows what the paired servers do for this one. A command is sent once. After that this server only asks how it went. */
@Injectable()
export class ClusterAppTasksService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly sending = new Set<string>();
  private readonly starting = new Set<string>();
  private readonly lines = new Map<string, Line>();
  private stopped = false;

  constructor(
    private readonly state: ClusterStateService,
    private readonly tasks: TasksService,
    private readonly logger: LoggerService,
  ) {}

  onApplicationBootstrap() {
    void this.poll();
  }

  onModuleDestroy() {
    this.stopped = true;
    for (const { timer } of this.lines.values()) clearTimeout(timer);
  }

  private async open() {
    return (await this.tasks.read()).tasks.filter(isOpen);
  }

  private async server(id: string): Promise<Server> {
    const state = await this.state.read();
    const peer = inCharge(state) && state.peers.find((entry) => entry.id === id);
    if (!peer) throw new NotFoundException('Paired server not found.');
    return { id, name: peer.name, pairing: pairingId(state.id, id, peer.secret) };
  }

  async run(serverId: string, payload: Record<string, unknown>) {
    const { name, command, ...rest } = payload;
    if (Object.keys(rest).length || !validName(name)) throw new BadRequestException('Check the app command.');
    return this.start(await this.server(serverId), clusterAppCommand(command), name);
  }

  /** An older Orbis installs as well, but cannot say how it went. */
  async install(serverId: string, payload: Record<string, unknown>) {
    const { name, form, repository, source, ...app } = payload;
    const server = await this.server(serverId);
    if (repository === undefined && source !== undefined) await this.requireSameStore(server, app, source);
    if (!(await this.inventory(server)).actions.includes('install'))
      return this.state.send(serverId, { action: 'command', command: 'install-app', payload: { ...app, form } }, server.pairing);
    const { urn = await this.sameApp(server, app), ...rest } = app;
    if (payload.urn !== undefined && Object.keys(rest).length) throw new BadRequestException('Check the app command.');
    const command = clusterAppCommand({ action: 'install', urn, form, ...(repository !== undefined && { repository }) });
    return this.start(server, command, validName(name) ? name : (command.urn.split(':')[0] as string));
  }

  async updateAll(serverId: string) {
    const server = await this.server(serverId);
    const { actions, installed } = await this.inventory(server);
    if (!actions.includes('update')) return this.state.send(serverId, { action: 'command', command: 'update-apps', payload: {} }, server.pairing);
    const open = new Set((await this.open()).map((task) => task.appUrn));
    const updates = installed.filter(hasAvailableUpdate).flatMap(({ app, info }) => {
      const command = clusterAppCommand({ action: 'update', urn: info.urn, installation: { id: app.id, createdAt: app.createdAt } });
      return open.has(remoteUrn(server, command)) || this.starting.has(remoteUrn(server, command))
        ? []
        : [this.prepare(server, command, validName(info.name) ? info.name : info.urn)];
    });
    const saved: Prepared[] = [];
    for (const update of updates) {
      if (await this.save(update)) saved.push(update);
      else this.release(update);
    }
    void this.sendAll(saved).catch((error) => this.logger.warn('Not every update could be requested.', error));
    return { queued: saved.length, failed: updates.length - saved.length, followed: true };
  }

  private async inventory(server: Server) {
    try {
      const { answer } = await this.state.ask(server.id, { action: 'read', resource: 'apps', params: {} }, server.pairing);
      return clusterAppInventory(answer);
    } catch (error) {
      throw nothingHappened(error) ? new ServiceUnavailableException(refusal(error, server.name)) : error;
    }
  }

  /** An older Orbis cannot check by itself that the store is still the one that was reviewed. */
  private async requireSameStore(server: Server, app: Record<string, unknown>, reviewed: unknown) {
    const { source } = await this.installContext(server, app);
    if (!isDeepStrictEqual(source, reviewed))
      throw new ConflictException(`The store of this app was replaced on ${server.name}. Close this window and look at the app again.`);
  }

  /** An app that is only named by its store has its own identifier on every server. */
  private async sameApp(server: Server, params: Record<string, unknown>) {
    return (await this.installContext(server, params)).info?.urn;
  }

  private async installContext(server: Server, params: Record<string, unknown>) {
    try {
      const context = await this.state.send<{ info?: { urn?: unknown }; source?: unknown }>(
        server.id,
        { action: 'read', resource: 'install-context', params },
        server.pairing,
      );
      return context ?? {};
    } catch (error) {
      throw error instanceof ClusterNotCarriedOutException ? new ConflictException(refusal(error, server.name)) : error;
    }
  }

  private prepare(server: Server, command: ClusterAppCommand, name: string) {
    const event = { requestId: randomUUID(), appUrn: remoteUrn(server, command), command: command.action, displayName: name.trim(), server };
    this.starting.add(event.appUrn);
    this.sending.add(event.requestId);
    return { event, command };
  }

  /** Known here before it leaves, so that a crash of this server cannot lose it. */
  private async save({ event }: Prepared) {
    if (await this.tasks.save(event)) return true;
    await this.tasks.follow(event, { status: 'failed', settled: true, reason: UNSAVED });
    return false;
  }

  private release({ event }: Prepared) {
    this.starting.delete(event.appUrn);
    this.sending.delete(event.requestId);
    this.watch(event.server.id, 500);
  }

  private async sendAll(all: Prepared[]) {
    let failure: unknown;
    for (const prepared of all) {
      try {
        // Asked for after the next start, what was never sent turns out not to have begun.
        if (this.stopped) continue;
        if (failure)
          await this.tasks.follow(prepared.event, { status: 'failed', settled: true, reason: refusal(failure, prepared.event.server.name) });
        else {
          const error = await this.send(prepared);
          if (error instanceof ClusterNotCarriedOutException && error.kind === 'unreachable') failure = error;
        }
      } finally {
        this.release(prepared);
      }
    }
  }

  private async start(server: Server, command: ClusterAppCommand, name: string) {
    const appUrn = remoteUrn(server, command);
    if (this.starting.has(appUrn)) throw this.busy(name, server);
    const prepared = this.prepare(server, command, name);
    const { requestId } = prepared.event;
    try {
      if (
        (await this.open()).some(
          (task) => task.appUrn === appUrn && !(task.status === 'interrupted' && ['stop', 'uninstall'].includes(command.action)),
        )
      )
        throw this.busy(name, server);
      if (!(await this.save(prepared))) return { accepted: false as const, message: UNSAVED };
      const error = await this.send(prepared);
      const task = (await this.tasks.read()).tasks.find(({ id }) => id === requestId);
      if (task?.finishedAt && task.status !== 'succeeded' && task.error) return { accepted: false as const, message: task.error };
      return {
        accepted: true as const,
        requestId,
        urn: command.urn,
        followed: true,
        ...(error ? { message: `${server.name} has not confirmed this yet. The Task centre shows the result as soon as it is known.` } : {}),
      };
    } finally {
      this.release(prepared);
    }
  }

  private async send({ event, command }: Prepared): Promise<unknown> {
    const { server, requestId } = event;
    try {
      const answer = await this.state.send(server.id, { action: 'command', command: 'app', payload: { id: requestId, command } }, server.pairing);
      await this.apply(event, clusterAppReport(answer));
    } catch (error) {
      if (nothingHappened(error)) await this.tasks.follow(event, { status: 'failed', settled: true, reason: refusal(error, server.name) });
      else this.logger.warn(`${server.name} did not confirm the request to ${command.action} ${command.urn}.`, error);
      return error;
    }
  }

  private busy(name: string, server: Server) {
    return new ConflictException(`${server.name} has not finished the last action on ${name.trim()} yet. The Task centre shows how it is going.`);
  }

  private async apply(event: Event, report: ClusterAppReport) {
    if (report.id !== event.requestId) throw new Error('The paired server answered for another request.');
    const { name } = event.server;
    if (!report.known && report.unsure)
      return this.tasks.follow(event, {
        status: 'interrupted',
        settled: true,
        reason: `${name} does not know this request any more, so the result is not certain. Check the app there.`,
      });
    if (!report.known)
      return this.tasks.follow(event, {
        status: 'failed',
        settled: true,
        reason: `The request did not reach ${name}, so nothing was changed. Try again.`,
      });
    const { status, phase, settled } = report;
    const reason =
      !settled && status === 'interrupted'
        ? `Open the app on ${name} to choose how to go on. ${report.reason ?? ''}`.trim()
        : (report.reason ??
          (!settled || status === 'succeeded'
            ? undefined
            : status === 'cancelled'
              ? `This was cancelled on ${name}.`
              : status === 'interrupted'
                ? `This was interrupted on ${name}, so the result is not certain. Check the app before trying again.`
                : `This failed on ${name}, which gave no reason. Its Task centre has the details.`));
    const current = (await this.tasks.read()).tasks.find(({ id }) => id === event.requestId);
    if (!settled && current?.status === status && current.phase === phase && current.error === reason) return;
    return this.tasks.follow(event, { status, phase, settled, reason });
  }

  private line(id: string) {
    const line = this.lines.get(id) ?? { failures: 0, asking: false };
    this.lines.set(id, line);
    return line;
  }

  private watch(id: string, delay: number) {
    if (this.stopped) return;
    const line = this.line(id);
    clearTimeout(line.timer);
    line.timer = setTimeout(() => {
      line.timer = undefined;
      void this.ask(id);
    }, delay).unref();
  }

  async poll() {
    await Promise.all([...new Set((await this.open()).map(({ server }) => server.id))].map((id) => this.ask(id)));
  }

  /** Every server has its own rhythm, so that a silent one does not hold up the others. */
  private async ask(id: string) {
    const line = this.line(id);
    if (line.asking) return this.watch(id, 1000);
    line.asking = true;
    try {
      const tasks = (await this.open()).filter((task) => task.server.id === id && !this.sending.has(task.id));
      if (tasks.length) this.watch(id, await this.follow(id, tasks, line));
      else if (!line.timer) this.lines.delete(id);
    } catch (error) {
      this.logger.warn('The results of a paired server could not be read.', error);
      this.watch(id, 60_000);
    } finally {
      line.asking = false;
    }
  }

  private async end(tasks: RemoteTask[], why: (name: string) => string) {
    for (const task of tasks)
      await this.tasks.follow(eventOf(task), {
        status: 'interrupted',
        settled: true,
        reason: `${why(task.server.name)}, so the result is not certain. Check the app there.`,
      });
  }

  /** Returns when to ask again. */
  private async follow(id: string, open: RemoteTask[], line: Line) {
    let tasks = open;
    try {
      const pairing = await this.server(id).then(
        (server) => server.pairing,
        (error) => {
          if (error instanceof NotFoundException) return undefined;
          throw error;
        },
      );
      const ended = open.filter((task) => task.server.pairing !== pairing);
      await this.end(ended, (name) => `The pairing with ${name} has ended`);
      tasks = open.filter((task) => task.server.pairing === pairing);
      for (let start = 0; start < tasks.length; start += RESULT_BATCH) {
        const batch = tasks.slice(start, start + RESULT_BATCH);
        const requests = batch.map((task) => ({ id: task.id, at: Date.parse(task.createdAt) }));
        const answer = await this.state.send<{ results?: unknown }>(
          id,
          { action: 'command', command: 'app-results', payload: { requests } },
          pairing,
        );
        if (!Array.isArray(answer?.results) || answer.results.length !== batch.length)
          throw new Error('The paired server returned an invalid result.');
        for (const [index, task] of batch.entries()) await this.apply(eventOf(task), clusterAppReport(answer.results[index]));
      }
      line.failures = 0;
      return tasks.some((task) => Date.now() - Date.parse(task.createdAt) < 60_000) ? 2000 : 5000;
    } catch (error) {
      if (error instanceof NotFoundException) return 0;
      if (isUnsupported(error)) {
        await this.end(tasks, (name) => `${name} went back to an older Orbis`);
        return 0;
      }
      line.failures++;
      if (line.failures >= 2)
        for (const task of tasks)
          if (task.status !== 'unconfirmed')
            await this.tasks.follow(eventOf(task), { status: 'unconfirmed', settled: false, reason: silence(error, task.server.name) });
      return Math.min(60_000, 2000 * 2 ** Math.min(line.failures - 1, 5));
    }
  }
}
