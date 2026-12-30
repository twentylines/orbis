import { isFileTool } from './assistant-file-tools';
import { HttpException } from '@nestjs/common';
import { pairingId } from '../cluster/cluster-certificate';
import { commandDigest, suggestionLife, decisionDigest, type CommandScope, rootOff, unknownCommand } from './assistant-peer-command';
import { HostProblem } from './assistant-host';
import { actionFor } from '../agent-access/orbis-actions';
import { peerViewData, peerViewInput } from './assistant-view-sources';
import { setupTarget } from './assistant-setup';
import type { Target } from '../agent-access/agent-tools';
import { localSettings } from '../agent-access/full-tools';
import { healthy, interrupts } from './assistant-rollout';
import { randomUUID } from 'node:crypto';
import { revisionOf } from '@/common/revision';
import { protectOutput } from '@/common/private-output';
import { isRecord, sameJson, UUID_V4 } from '@/common/values';
import type { LoggerService } from '@/core/logger/logger.service';
import type { AssistantAction } from '@runtipi/common/schemas/assistant';
import type { AssistantFrom, AssistantServer } from '@runtipi/common/schemas/cluster';
import { agentTools, installedId, readApp, subjectOf } from '../agent-access/agent-tools';
import { checkInput, ToolError } from '../agent-access/agent-input';
import { planOf, type Plan } from '../agent-access/agent-effects';
import { HIDDEN, hidesSetting, hideSecretLines } from '../agent-access/agent-secrets';
import type { McpService } from '../agent-access/mcp.service';
import { assistantFrom, sourcePeer, type ClusterStateService } from '../cluster/cluster-state.service';
import { accessSchema } from '../cluster/cluster-group.schema';
import type { MarketplaceService } from '../marketplace/marketplace.service';
import type { TasksService } from '../tasks/tasks.service';
import type { UserRepository } from '../user/user.repository';
import { appearance, isReview } from './assistant-appearance';
import { approval } from './assistant-approval';
import { appTools, type AppTools, isAppTool, isRead } from './assistant-apps';
import { hostJob, jobStatus, jobTool, taskResult } from './assistant-jobs';
import { backupRequired, requiresConfirmation } from './assistant-policy';
import { isPower, powerPlan } from './assistant-power';
import { type AssistantRunner, parsed } from './assistant-runner';
import { Secrets } from './assistant-secrets';
import type { Suggestion } from './assistant-store';
import { describeReview } from './assistant-text';

type Input = Record<string, unknown>;
type Session = { secrets: Secrets; reviews: Map<string, Plan['effects']>; drafts: Set<string>; at: number };
type Work = {
  card: AssistantAction;
  suggestion: Suggestion;
  session: Session;
  stop: AbortController;
  owner: number;
  actor: string;
  pairing: string;
  from: string;
  missing: string[];
  requiresConfirmation: boolean;
  secrets?: Secrets;
  ready?: string;
  command?: { scope: CommandScope; digest: string; signal: AbortSignal; name: string };
};
export const privatePlan = (pairing: string, card: AssistantAction, tool: string, input: Input, names: string[]) =>
  revisionOf({ pairing, id: card.id, approval: card.approval, code: card.code, tool, input, names });
export type PeerPlan =
  | {
      setup?: Target;
      requiresConfirmation?: boolean;
      card: AssistantAction;
      digest?: string;
      binding?: string;
      personal?: boolean;
      access: AssistantFrom;
    }
  | { read: string }
  | { error: string };
export type PeerResult = Pick<AssistantAction, 'progress' | 'result' | 'state'> & { settled?: boolean; fresh?: Target };
const unsure: PeerResult = { state: 'unsure', result: 'The paired server cannot verify the result. Check there before retrying.' };

export function pairedTool(name: string): { input?: import('../agent-access/agent-input').ToolInput; required?: readonly string[] } | undefined {
  if (['open_app', 'clone_theme', 'search_wallpapers'].includes(name)) return;
  if (name === 'current_work' || name === 'list_servers') return { input: {} };
  if (name === 'read_view') return peerViewInput;
  if (isReview(name)) return { input: { id: { type: 'string', maxLength: 60, pattern: '^[a-z0-9]+(-[a-z0-9]+)*$' } }, required: ['id'] } as const;
  if (isPower(name) && name !== 'restart_server') return { input: {} };
  if (isAppTool(name)) return appTools[name];
  const tool = Object.hasOwn(agentTools, name) ? agentTools[name] : undefined;
  if (localSettings.has(name) && name !== 'save_desktop_preferences' && tool?.access !== 'view' && tool?.prepares !== true) return;
  if (!tool || tool.right || (tool.outside && name !== 'save_theme_draft')) return;
  return tool;
}

export async function servers(cluster: ClusterStateService): Promise<AssistantServer[]> {
  const state = await cluster.read();
  return Promise.all(
    state.peers.map(async (peer) => {
      const server = { id: peer.id, url: peer.url, name: peer.name, role: state.admin?.id === peer.id ? ('admin' as const) : ('member' as const) };
      const info = await cluster.exchange<Input>(peer, { action: 'group', op: 'info' }).catch(() => null);
      if (info?.id === peer.id && typeof info.version === 'string' && accessSchema.allows(info.assistantFrom))
        return { ...server, online: true, version: info.version, assistantFrom: info.assistantFrom };
      const version = await cluster.send<{ version: string }>(peer.id, { action: 'read', resource: 'build' }).catch(() => null);
      return { ...server, online: !!version, version: version?.version ?? null, assistantFrom: 'nobody' as const };
    }),
  );
}

export class AssistantPeer {
  private sessions = new Map<string, Session>();
  private work = new Map<string, Work>();
  constructor(
    private readonly state: ClusterStateService,
    private readonly users: UserRepository,
    private readonly marketplace: MarketplaceService,
    private readonly tasks: TasksService,
    private readonly mcp: McpService,
    private readonly apps: () => AppTools,
    private readonly runner: AssistantRunner,
    private readonly logger: LoggerService,
    private readonly port: number,
    private readonly root?: (owner: number) => Promise<AbortSignal | undefined>,
    private readonly overview?: (owner: number) => unknown,
  ) {}

  private async access(from: string, pairing: string) {
    const state = await this.state.read();
    const peer = sourcePeer(state, from, pairing);
    const access = assistantFrom(state, from);
    const owner = await this.users.getFirstOperator();
    if (!owner) throw new ToolError('This server has no owner.');
    if (access === 'nobody') throw new ToolError('This server does not allow that assistant.');
    return { access, owner: owner.id, name: peer.name, to: state.id, serverName: state.serverName, reverse: pairingId(state.id, from, peer.secret) };
  }

  async receive(from: string, pairing: string, body: Input): Promise<PeerPlan | PeerResult | { ready: string }> {
    const { op, id } = body;
    if (
      typeof op !== 'string' ||
      !['plan', 'planCommand', 'planPrivate', 'check', 'execute', 'status', 'peek', 'stop'].includes(op) ||
      typeof id !== 'string' ||
      !UUID_V4.test(id) ||
      'server' in body
    )
      return { error: 'Invalid assistant request.' };
    const key = pairing + id;
    const item = this.work.get(key);
    let audit = 'Assistant from a paired server';
    try {
      const { owner, access, name, to, serverName, reverse } = await this.access(from, pairing);
      if (op !== 'execute' && body.values !== undefined && !sameJson(body.values, [])) throw new ToolError('Update Orbis on the requesting server.');
      if (op === 'plan' || op === 'planPrivate' || op === 'planCommand') {
        const { tool, actor, conversation } = body;
        if (typeof tool !== 'string' || !Number.isSafeInteger(actor) || typeof conversation !== 'string' || !UUID_V4.test(conversation))
          throw new ToolError('Invalid assistant request.');
        if ((tool === 'run_on_server') !== (op === 'planCommand')) throw new ToolError('Update Orbis on the requesting server.');
        if (isFileTool(tool)) throw new ToolError('Update Orbis to use paired file transfers.');
        const definition = pairedTool(tool);
        if (!definition) throw new ToolError('Choose one supported tool and one app.');
        if (['control_all_apps', 'update_all_apps'].includes(tool)) throw new ToolError('Choose one app at a time.');
        audit = `Operator ${actor} from ${name} requested ${tool}`;
        const input = checkInput(body.input, definition.input ?? {}, definition.required);
        for (const [key, item] of this.work) if (Date.now() - item.card.at > 3 * 3600000) this.work.delete(key);
        for (const [key, session] of this.sessions) if (Date.now() - session.at > 3 * 3600000) this.sessions.delete(key);
        const sessionKey = pairing + conversation + actor;
        if (this.work.size >= 256 || (!this.sessions.has(sessionKey) && this.sessions.size >= 64))
          throw new ToolError('Too many paired assistant requests. Try again later.');
        const session = this.sessions.get(sessionKey) ?? { secrets: new Secrets(), reviews: new Map(), drafts: new Set<string>(), at: 0 };
        this.sessions.set(sessionKey, session);
        session.at = Date.now();
        const release = protectOutput((text) => session.secrets.mask(text, true));
        try {
          const scope = { actor: Number(actor), conversation, access, pairing, from, to };
          const privateValues = op === 'planPrivate' || (op === 'planCommand' && body.private === true);
          const result = await this.plan(tool, input, session, scope, { owner, actor: audit, name, serverName, privateValues });
          this.logger.info(`${audit} — ${'card' in result ? 'planned' : 'read'}.`);
          return result;
        } finally {
          release();
        }
      }
      if (item && (item.from !== from || item.owner !== owner)) throw new ToolError('The server or owner changed.');
      if (!item && body.digest !== undefined) throw new ToolError('The command approval is missing or expired.');
      if (!item) {
        const result = await this.recover(pairing, id, owner, op === 'stop');
        if (op === 'peek' && body.tool === 'restart_orbis' && result.state === 'unsure')
          return { ...result, settled: await healthy(this.port, 'restart_orbis') };
        return result;
      }
      const { card, suggestion, command } = item;
      if (command && (op === 'execute' || op === 'check')) {
        if (card.state !== 'waiting') throw new ToolError('This command approval was already used.');
        if (
          body.digest !== command.digest ||
          command.scope.to !== to ||
          command.scope.from !== from ||
          'input' in body ||
          'command' in body ||
          'tool' in body
        )
          throw new ToolError('The approved command or target changed.');
        if (command.signal.aborted) {
          if (suggestion.input.access === 'root' && !(await this.root?.(owner))) throw new ToolError(rootOff(serverName));
          throw new ToolError('The pairing or command permissions changed. Ask again.');
        }
      }
      audit = item.actor;
      if (op === 'stop') {
        suggestion.stop = true;
        item.stop.abort();
        if (suggestion.task && !hostJob(jobTool(suggestion.tool, suggestion.input)))
          await this.runner
            .api(this.port, owner)
            .post('/app-lifecycle/:urn/jobs/:task/cancel', { urn: suggestion.input.app, task: suggestion.task })
            .catch(() => undefined);
        if (card.state === 'waiting') card.state = 'declined';
        this.logger.info(`${audit} — stop requested.`);
      } else if ((op === 'check' || op === 'execute') && card.state === 'waiting') {
        if (Date.now() - card.at >= suggestionLife) throw new ToolError('The approval expired.');
        if (!card.approval || body.revision !== card.approval.revision) throw new ToolError('The approved plan changed.');
        if (body.confirmed !== true && (access !== 'all' || item.requiresConfirmation))
          throw new ToolError('A person must approve this in Ask Orbis.');
        let secrets = item.session.secrets;
        if (item.missing.length) {
          const binding = privatePlan(pairing, card, suggestion.tool, suggestion.input, item.missing);
          if (body.binding !== binding) throw new ToolError('Review the private values again.');
          if (op === 'check') {
            await this.verify(item);
            const current = await this.access(from, pairing);
            if (
              card.state !== 'waiting' ||
              current.owner !== owner ||
              (body.confirmed !== true && (current.access !== 'all' || item.requiresConfirmation)) ||
              Date.now() - card.at >= suggestionLife
            )
              throw new ToolError('Confirmation is missing or expired.');
            item.ready = binding;
            return { ready: binding };
          }
          const names = Array.isArray(body.values) && body.values.map((v) => v?.name);
          if (item.ready !== binding || !sameJson(names, item.missing)) throw new ToolError('Review the private values again.');
          secrets = new Secrets(secrets);
          secrets.importValues(body.values);
        } else if (op === 'check' || body.values !== undefined || body.binding !== undefined) throw new ToolError('Unexpected private values.');
        card.state = 'running';
        if (command) {
          const digest = decisionDigest(command.digest, body.confirmed === true, body.values);
          const request = { action: 'assistant', op: 'decision', id, digest };
          const decision = await this.state.send(from, request, reverse).catch((error: unknown) => ({
            error: error instanceof HttpException ? hideSecretLines(error.message) : 'The requesting server did not answer.',
          }));
          if (!isRecord(decision) || decision.approved !== digest) {
            card.state = 'failed';
            const reason = isRecord(decision) && typeof decision.error === 'string' ? decision.error : 'The decision did not match.';
            card.result = `Orbis could not verify the command approval. ${reason} Nothing ran.`;
            return { error: card.result };
          }
        }
        void this.execute(item, body.confirmed === true, secrets);
      } else if (card.state === 'waiting' && (op === 'status' || (op === 'peek' && Date.now() - card.at >= suggestionLife))) {
        card.state = 'failed';
        card.result = 'The change was not received. Nothing ran.';
      }
      if (card.state === 'running' && suggestion.task) await this.progress(item);
      if (op === 'peek' && suggestion.tool === 'restart_orbis' && card.state === 'unsure')
        return { ...unsure, settled: await healthy(this.port, 'restart_orbis') };
      const fresh =
        card.state === 'done' && suggestion.tool === 'install_app' && suggestion.task
          ? await this.apps()
              .freshInstall(suggestion.input.app, suggestion.task)
              .catch(() => undefined)
          : undefined;
      return { state: card.state, result: card.result, progress: card.progress, fresh };
    } catch (error) {
      this.logger.info(`${audit} — refused.`);
      return {
        error:
          error instanceof ToolError || error instanceof HttpException
            ? hideSecretLines(error.message)
            : 'This server could not verify the assistant request.',
      };
    }
  }

  private async plan(
    tool: string,
    args: Input,
    session: Session,
    scope: CommandScope,
    context: { owner: number; actor: string; name: string; serverName: string; privateValues: boolean },
  ): Promise<PeerPlan> {
    const { owner, actor, name, serverName, privateValues } = context;
    const { access, pairing, from } = scope;
    const { secrets } = session;
    const api = this.runner.api(this.port, owner);
    const input = tool === 'control_app' ? { ...args, app: await installedId(api, args.app) } : args;
    const standard = agentTools[tool];
    if (tool === 'run_orbis_action') {
      const action = actionFor(input);
      if (action.dashboard) throw new ToolError('Use this action in your dashboard session on that server.');
      if (input.action === 'paired_status' || input.action === 'paired_access') throw new ToolError('Choose the destination server directly.');
      if (typeof standard?.prepares !== 'function' || !standard.prepares(input))
        throw new ToolError('Only read actions are available on paired servers.');
    }
    if (tool === 'read_view') return { read: JSON.stringify(secrets.clean(await peerViewData(input, api))) };
    if (tool === 'current_work')
      return { read: JSON.stringify(secrets.clean({ dashboard: this.overview?.(owner), commandsAsRoot: !!(await this.root?.(owner)) })) };
    if (tool === 'list_servers') return { read: JSON.stringify(secrets.clean(await servers(this.state))) };
    const stop = new AbortController();
    const app = String(input.app);
    if (isRecord(input.settings) && ['install_app', 'change_app_settings'].includes(tool)) {
      const { info } = await readApp(api, app);
      for (const field of info.form_fields ?? []) {
        const key = field.env_variable;
        const value = input.settings[key];
        if (hidesSetting(field) && typeof value === 'string') input.settings[key] = secrets.setting(key, value, app);
      }
    }
    if (tool === 'write_app_file') input.text = secrets.capture(String(input.text), app);
    if (tool === 'app_request')
      for (const k of ['json', 'form', 'body', 'headers']) if (input[k] !== undefined) input[k] = secrets.clean(input[k], app);
    if (typeof input.command === 'string' && secrets.capture(input.command) !== input.command) throw new ToolError('Use secret references in stdin.');
    if (secrets.mask(JSON.stringify(input)) !== JSON.stringify(input)) throw new ToolError('Use secret references only.');
    const { transfer, missing } = secrets.references(tool, input, privateValues);
    if (privateValues && !missing.length) throw new ToolError('Use distinct names for private values.');
    if (!transfer && isAppTool(tool) && isRead(tool, input)) {
      const result = await this.apps().run(tool, secrets.resolve(tool, input), api, secrets, stop.signal);
      return { read: JSON.stringify(secrets.clean(result, app)) };
    }
    if (standard?.access === 'view' || standard?.prepares === true || tool === 'run_orbis_action') {
      const result = await this.mcp.run(tool, input, {
        name: 'Paired assistant',
        userId: owner,
        access: 'full',
        rights: [],
        port: this.port,
        secrets,
        signal: stop.signal,
        person: {
          suggest: async () => {
            throw new ToolError('Review this change.');
          },
          used: () => undefined,
        },
      });
      const read = result.content[0]?.text ?? '';
      if (result.isError) throw new ToolError(read);
      const value = parsed(read);
      if (isRecord(value)) {
        const key = value.planId ?? value.reviewId;
        if (typeof key === 'string') session.reviews.set(key, describeReview(tool, input, value));
      }
      return { read };
    }
    if (tool !== 'set_app_overrides' && JSON.stringify(input).includes(HIDDEN)) throw new ToolError('Use a real value.');
    if (tool === 'save_theme_draft' && input.replaces && !session.drafts.has(String(input.replaces)))
      throw new ToolError('Only continue your own draft.');
    const reviewed = input.plan ?? input.review;
    const review = typeof reviewed === 'string' ? session.reviews.get(reviewed) : [];
    if (!review) throw new ToolError('Review this on the same server first.');
    const suggestion: Suggestion = { tool, input, era: pairing, plan: powerPlan(), review };
    const card = await this.card(suggestion, owner, stop.signal);
    let command: Work['command'];
    if (tool === 'run_on_server') {
      const permission = await this.state.commandSignal(from, pairing, access);
      const root = input.access === 'root' ? await this.root?.(owner) : undefined;
      if (input.access === 'root' && (!root || root.aborted)) throw new ToolError(rootOff(serverName));
      const signal = AbortSignal.any([stop.signal, permission, ...(root ? [root] : [])]);
      command = { scope, digest: commandDigest(scope, card, input), signal, name };
    }
    const work: Work = {
      command,
      card,
      suggestion,
      session,
      owner,
      actor,
      pairing,
      from,
      stop,
      missing,
      requiresConfirmation: requiresConfirmation(suggestion),
    };
    this.work.set(pairing + card.id, work);
    const binding = privateValues ? privatePlan(pairing, card, tool, input, missing) : undefined;
    return {
      card: structuredClone(card),
      digest: command?.digest,
      requiresConfirmation: work.requiresConfirmation,
      setup: work.requiresConfirmation ? undefined : setupTarget(suggestion),
      personal: suggestion.personal,
      access,
      binding,
    };
  }

  private async card(suggestion: Suggestion, owner: number, signal: AbortSignal) {
    const { tool, input } = suggestion;
    const api = this.runner.api(this.port, owner);
    const look = isReview(tool) ? await appearance(tool, String(input.id), api) : undefined;
    suggestion.plan = isAppTool(tool)
      ? await this.apps().plan(tool, input, api, signal)
      : (isPower(tool) && tool !== 'restart_server') || tool === 'save_theme_draft'
        ? powerPlan()
        : (look?.plan ?? (await planOf(tool, input, api)));
    const card = await approval(
      randomUUID(),
      suggestion,
      this.marketplace,
      api,
      look?.subject ?? (await subjectOf(input, api).catch(() => undefined)),
    );
    if (look) card.appearance = look.appearance;
    return card;
  }

  private async verify({ suggestion, owner, stop, card, command }: Work) {
    if (command) {
      if (command.signal.aborted || Date.now() - card.at >= suggestionLife)
        throw new ToolError('The command approval expired or permissions changed.');
      if (command.digest !== commandDigest(command.scope, card, suggestion.input)) throw new ToolError('The approved command changed.');
      if (suggestion.input.access === 'root' && !(await this.root?.(owner))) throw new ToolError('Commands as root is off on this server.');
    }
    const next = { ...suggestion };
    const current = await this.card(next, owner, stop.signal);
    if (!sameJson(next.plan, suggestion.plan) || current.approval?.revision !== card.approval?.revision)
      throw new ToolError('The plan changed meanwhile. Review it again.');
  }

  private async execute(item: Work, confirmed: boolean, secrets: Secrets) {
    const { owner, suggestion, card, command, actor, pairing, from } = item;
    const signal = command?.signal ?? item.stop.signal;
    const allowed = async () => {
      const current = await this.access(from, pairing);
      return !signal.aborted && current.owner === owner && (confirmed || (current.access === 'all' && !item.requiresConfirmation));
    };
    const release = protectOutput((text) => secrets.mask(text, true));
    let dispatched = false;
    try {
      const verify = async () => {
        await this.verify(item);
        if (!(await allowed())) throw new ToolError('Stopped or permissions changed.');
      };
      await verify();
      if (backupRequired(suggestion.tool)) {
        if (suggestion.input.remove_backups) throw new ToolError('Keep the safety backup.');
        await this.runner.backup(owner, card, suggestion, this.port, async () => undefined, signal);
        await verify();
      }
      dispatched = true;
      await this.runner.start(owner, this.port, card, suggestion, secrets, signal, allowed, undefined, command && `Assistant from ${command.name}`);
      const saved = parsed(card.result ?? '');
      if (suggestion.tool === 'save_theme_draft' && isRecord(saved) && typeof saved.digest === 'string') item.session.drafts.add(saved.digest);
      if (suggestion.task) {
        item.secrets = secrets;
        await this.remember(item);
        if (suggestion.stop && !hostJob(jobTool(suggestion.tool, suggestion.input))) await this.recover(pairing, card.id, owner, true);
      }
    } catch (error) {
      card.state = dispatched && !(error instanceof HostProblem && error.refused) ? 'unsure' : 'failed';
      const reason =
        error instanceof ToolError || error instanceof HostProblem
          ? hideSecretLines(secrets.mask(error.message, true))
          : 'Could not verify this action.';
      card.result = command && card.state === 'unsure' ? `${reason} ${unknownCommand}` : reason;
    } finally {
      this.logger.info(`${actor} — ${card.state}.`);
      release();
    }
  }

  private async remember({ suggestion, card, pairing }: Work) {
    await this.state.transaction((state) => {
      state.receipts = [
        ...(state.receipts ?? []).slice(-255),
        {
          pairing,
          id: card.id,
          task: String(suggestion.task),
          tool: jobTool(suggestion.tool, suggestion.input),
          app: typeof suggestion.input.app === 'string' ? suggestion.input.app : undefined,
        },
      ];
    });
  }
  private async recover(pairing: string, id: string, owner: number, stop: boolean) {
    const saved = (await this.state.read()).receipts?.find((r) => r.id === id && r.pairing === pairing);
    if (saved?.app && stop && !hostJob(saved.tool))
      await this.runner
        .api(this.port, owner)
        .post('/app-lifecycle/:urn/jobs/:task/cancel', { urn: saved.app, task: saved.task })
        .catch(() => undefined);
    return saved ? this.task(owner, saved.tool, saved.task, saved.app) : unsure;
  }
  private async progress(item: Work) {
    const { owner, suggestion, card, actor, secrets } = item;
    const status = await this.task(owner, jobTool(suggestion.tool, suggestion.input), String(suggestion.task), suggestion.input.app, secrets);
    if (status.state !== 'unsure' || Date.now() - card.at > 120000) Object.assign(card, status);
    if (card.state !== 'running') {
      delete item.secrets;
      this.logger.info(`${actor} — ${card.state}.`);
    }
  }
  private async task(owner: number, tool: string, id: string, app: unknown, secrets?: Secrets): Promise<PeerResult> {
    const api = () => this.runner.api(this.port, owner);
    const task = hostJob(tool)
      ? await jobStatus(api(), tool, id, AbortSignal.timeout(10000))
      : (await this.tasks.read()).tasks.find((t) => t.id === id && t.appUrn === app);
    if (!task) return unsure;
    if (interrupts(tool) && task.finishedAt && !(await healthy(this.port))) return { state: 'running', progress: { id, status: 'verifying' } };
    const state =
      task.status === 'unconfirmed'
        ? 'unsure'
        : task.status === 'succeeded'
          ? 'done'
          : task.finishedAt || task.status === 'interrupted'
            ? 'failed'
            : 'running';
    const phase = task.phase && hideSecretLines(secrets?.mask(task.phase, true) ?? task.phase);
    return {
      state,
      progress: { id, status: task.status, phase },
      result: await taskResult(api, tool, id, task, secrets, (app) => this.apps().ready(api(), app, AbortSignal.timeout(15000))),
    };
  }
}
