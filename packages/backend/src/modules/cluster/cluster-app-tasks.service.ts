import { randomUUID } from 'node:crypto';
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
import { ClusterStateService } from './cluster-state.service';
import { ClusterNotCarriedOutException } from './cluster-transport';

type Server = NonNullable<TaskRecord['server']>;
type RemoteTask = TaskRecord & { server: Server };
type Event = ReturnType<typeof eventOf>;
type Prepared = { event: Event; command: ClusterAppCommand };
type Line = { failures: number; next: number };
const isOpen = (task: TaskRecord): task is RemoteTask => task.server !== undefined && !task.finishedAt;
const remoteUrn = (server: Server, command: ClusterAppCommand) => `${server.id}/${command.urn}` as AppUrn;
const validName = (name: unknown): name is string => typeof name === 'string' && name.trim() !== '' && name.length <= 200 && !/\p{Cc}/u.test(name);
const eventOf = ({ id, appUrn, action, server }: RemoteTask) => ({ requestId: id, appUrn, command: action, server });

/** Whether the paired server certainly did nothing. Once a request may have arrived, only that server can tell. */
export const nothingHappened = (error: unknown) =>
  error instanceof ClusterNotCarriedOutException || (error instanceof HttpException && !(error instanceof ServiceUnavailableException));
export const isUnsupported = (error: unknown) => error instanceof ClusterNotCarriedOutException && error.detail === UNSUPPORTED_COMMAND;

function refusal(error: unknown, server: string) {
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
  private timer?: NodeJS.Timeout;
  private stopped = false;

  constructor(
    private readonly state: ClusterStateService,
    private readonly tasks: TasksService,
    private readonly logger: LoggerService,
  ) {}

  onApplicationBootstrap() {
    this.schedule(0);
  }

  onModuleDestroy() {
    this.stopped = true;
    clearTimeout(this.timer);
  }

  private async open() {
    return (await this.tasks.read()).tasks.filter(isOpen);
  }

  private async server(id: string): Promise<Server> {
    const state = await this.state.read();
    const peer = state.role === 'admin' && state.peers.find((entry) => entry.id === id);
    if (!peer) throw new NotFoundException('Paired server not found.');
    return { id, name: peer.name };
  }

  async run(serverId: string, payload: Record<string, unknown>) {
    const { name, command, ...rest } = payload;
    if (Object.keys(rest).length || !validName(name)) throw new BadRequestException('Check the app command.');
    return this.start(await this.server(serverId), clusterAppCommand(command), name);
  }

  /** An older Orbis installs as well, but cannot say how it went. */
  async install(serverId: string, payload: Record<string, unknown>) {
    const { name, urn, form, ...rest } = payload;
    const server = await this.server(serverId);
    if (Object.keys(rest).length || !(await this.inventory(server)).actions.includes('install'))
      return this.state.send(serverId, { action: 'command', command: 'install-app', payload: { ...rest, urn, form } });
    const command = clusterAppCommand({ action: 'install', urn, form });
    return this.start(server, command, validName(name) ? name : (command.urn.split(':')[0] as string));
  }

  async updateAll(serverId: string) {
    const server = await this.server(serverId);
    const { actions, installed } = await this.inventory(server);
    if (!actions.includes('update')) return this.state.send(serverId, { action: 'command', command: 'update-apps', payload: {} });
    const open = new Set((await this.open()).map((task) => task.appUrn));
    const updates = installed.filter(hasAvailableUpdate).flatMap(({ info }) => {
      const command = clusterAppCommand({ action: 'update', urn: info.urn });
      return open.has(remoteUrn(server, command)) || this.starting.has(remoteUrn(server, command))
        ? []
        : [this.prepare(server, command, validName(info.name) ? info.name : info.urn)];
    });
    for (const { event } of updates) await this.tasks.enqueue(event);
    void this.sendAll(updates).catch((error) => this.logger.warn('Not every update could be requested.', error));
    return { queued: updates.length, failed: 0, followed: true };
  }

  private async inventory(server: Server) {
    try {
      return clusterAppInventory(await this.state.send(server.id, { action: 'read', resource: 'apps', params: {} }));
    } catch (error) {
      throw nothingHappened(error) ? new ServiceUnavailableException(refusal(error, server.name)) : error;
    }
  }

  private prepare(server: Server, command: ClusterAppCommand, name: string) {
    const event = { requestId: randomUUID(), appUrn: remoteUrn(server, command), command: command.action, displayName: name.trim(), server };
    this.starting.add(event.appUrn);
    this.sending.add(event.requestId);
    return { event, command };
  }

  private release({ event }: Prepared) {
    this.starting.delete(event.appUrn);
    this.sending.delete(event.requestId);
    this.schedule(500);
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
      if ((await this.open()).some((task) => task.appUrn === appUrn)) throw this.busy(name, server);
      // Known here before it leaves, so that a crash of this server cannot lose it.
      await this.tasks.enqueue(prepared.event);
      const error = await this.send(prepared);
      const task = (await this.tasks.read()).tasks.find(({ id }) => id === requestId);
      if (task?.status === 'failed' && task.error) return { accepted: false as const, message: task.error };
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
      const answer = await this.state.send(server.id, { action: 'command', command: 'app', payload: { id: requestId, command } });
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
    if (!report.known)
      return this.tasks.follow(event, {
        status: 'failed',
        settled: true,
        reason: `The request did not reach ${name}, so nothing was changed. Try again.`,
      });
    const { status, phase, settled } = report;
    const reason =
      report.reason ??
      (!settled || status === 'succeeded'
        ? undefined
        : status === 'cancelled'
          ? `This was cancelled on ${name}.`
          : status === 'interrupted'
            ? `This was interrupted on ${name}, so the result is not certain. Check the app before trying again.`
            : `This failed on ${name}, which gave no reason. Its Task centre has the details.`);
    const current = (await this.tasks.read()).tasks.find(({ id }) => id === event.requestId);
    if (!settled && current?.status === status && current.phase === phase && current.error === reason) return;
    return this.tasks.follow(event, { status, phase, settled, reason });
  }

  private schedule(delay: number) {
    if (this.stopped) return;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      void this.poll().catch((error) => {
        this.logger.warn('The results of paired servers could not be read.', error);
        this.schedule(60_000);
      });
    }, delay).unref();
  }

  async poll() {
    const servers = new Map<string, RemoteTask[]>();
    for (const task of await this.open()) if (!this.sending.has(task.id)) servers.set(task.server.id, [...(servers.get(task.server.id) ?? []), task]);
    for (const id of this.lines.keys()) if (!servers.has(id)) this.lines.delete(id);
    if (!servers.size) return;
    await Promise.all([...servers].map(([id, tasks]) => this.ask(id, tasks)));
    const now = Date.now();
    this.schedule(Math.max(500, Math.min(60_000, ...[...this.lines.values()].map(({ next }) => next - now))));
  }

  private async ask(id: string, tasks: RemoteTask[]) {
    const line = this.lines.get(id) ?? { failures: 0, next: 0 };
    this.lines.set(id, line);
    if (line.next > Date.now()) return;
    line.next = Date.now() + 15_000;
    try {
      await this.server(id);
      for (let start = 0; start < tasks.length; start += RESULT_BATCH) {
        const batch = tasks.slice(start, start + RESULT_BATCH);
        const answer = await this.state.send<{ results?: unknown }>(id, {
          action: 'command',
          command: 'app-results',
          payload: { ids: batch.map((task) => task.id) },
        });
        if (!Array.isArray(answer?.results) || answer.results.length !== batch.length)
          throw new Error('The paired server returned an invalid result.');
        for (const [index, task] of batch.entries()) await this.apply(eventOf(task), clusterAppReport(answer.results[index]));
      }
      const young = tasks.some((task) => Date.now() - Date.parse(task.createdAt) < 60_000);
      Object.assign(line, { failures: 0, next: Date.now() + (young ? 2000 : 5000) });
    } catch (error) {
      const gone = error instanceof NotFoundException;
      if (gone || isUnsupported(error)) {
        const why = (name: string) => (gone ? `${name} is no longer paired with this server` : `${name} went back to an older Orbis`);
        for (const task of tasks)
          await this.tasks.follow(eventOf(task), {
            status: 'interrupted',
            settled: true,
            reason: `${why(task.server.name)}, so the result is not certain. Check the app there.`,
          });
        this.lines.delete(id);
        return;
      }
      line.failures++;
      line.next = Date.now() + Math.min(60_000, 2000 * 2 ** Math.min(line.failures - 1, 5));
      if (line.failures < 2) return;
      for (const task of tasks)
        if (task.status !== 'unconfirmed')
          await this.tasks.follow(eventOf(task), {
            status: 'unconfirmed',
            settled: false,
            reason: silence(error, task.server.name),
          });
    }
  }
}
