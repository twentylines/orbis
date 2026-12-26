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
};
export const privatePlan = (pairing: string, card: AssistantAction, tool: string, input: Input, names: string[]) =>
  revisionOf({ pairing, id: card.id, approval: card.approval, code: card.code, tool, input, names });
export type PeerPlan =
  | { setup?: Target; requiresConfirmation?: boolean; card: AssistantAction; binding?: string; personal?: boolean; access: AssistantFrom }
  | { read: string }
  | { error: string };
export type PeerResult = Pick<AssistantAction, 'progress' | 'result' | 'state'> & { settled?: boolean; fresh?: Target };
const unsure: PeerResult = { state: 'unsure', result: 'The paired server cannot verify the result. Check there before retrying.' };

export function pairedTool(name: string): { input?: import('../agent-access/agent-input').ToolInput; required?: readonly string[] } | undefined {
  if (name === 'open_app' || localSettings.has(name) || name === 'run_orbis_action' || name === 'list_orbis_actions') return;
  if (name === 'run_on_server') return;
  if (isReview(name)) return { input: { id: { type: 'string', maxLength: 60, pattern: '^[a-z0-9]+(-[a-z0-9]+)*$' } }, required: ['id'] } as const;
  if (isPower(name) && name !== 'restart_server') return { input: {} };
  if (isAppTool(name)) return appTools[name];
  const tool = Object.hasOwn(agentTools, name) ? agentTools[name] : undefined;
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
  ) {}

  private async access(from: string, pairing: string) {
    const state = await this.state.read();
    const peer = sourcePeer(state, from, pairing);
    const access = assistantFrom(state, from);
    const owner = await this.users.getFirstOperator();
    if (!owner || access === 'nobody') throw new ToolError('This server does not allow that assistant.');
    return { access, owner: owner.id, name: peer.name };
  }

  async receive(from: string, pairing: string, body: Input): Promise<PeerPlan | PeerResult | { ready: string }> {
    const { op, id } = body;
    if (
      !['plan', 'planPrivate', 'check', 'execute', 'status', 'peek', 'stop'].includes(String(op)) ||
      typeof id !== 'string' ||
      !UUID_V4.test(id) ||
      'server' in body
    )
      return { error: 'Invalid assistant request.' };
    const key = pairing + id;
    const item = this.work.get(key);
    let audit = 'Assistant from a paired server';
    try {
      const { owner, access, name } = await this.access(from, pairing);
      if (op !== 'execute' && body.values !== undefined && !sameJson(body.values, [])) throw new ToolError('Update Orbis on the requesting server.');
      if (op === 'plan' || op === 'planPrivate') {
        const { tool, actor, conversation } = body;
        if (typeof tool !== 'string' || !Number.isSafeInteger(actor) || typeof conversation !== 'string' || !UUID_V4.test(conversation))
          throw new ToolError('Invalid assistant request.');
        const definition = pairedTool(tool);
        if (!definition || ['control_all_apps', 'update_all_apps'].includes(tool)) throw new ToolError('Choose one supported tool and one app.');
        audit = `Operator ${actor} from ${name} requested ${tool}`;
        const input = checkInput(body.input, definition.input ?? {}, definition.required);
        for (const [key, item] of this.work) if (Date.now() - item.card.at > 3 * 3600000) this.work.delete(key);
        for (const [key, session] of this.sessions) if (Date.now() - session.at > 3 * 3600000) this.sessions.delete(key);
        const scope = pairing + conversation + actor;
        if (this.work.size >= 256 || (!this.sessions.has(scope) && this.sessions.size >= 64)) throw new ToolError('Try again later.');
        const session = this.sessions.get(scope) ?? { secrets: new Secrets(), reviews: new Map(), drafts: new Set<string>(), at: 0 };
        this.sessions.set(scope, session);
        session.at = Date.now();
        const release = protectOutput((text) => session.secrets.mask(text, true));
        try {
          const result = await this.plan(tool, input, session, owner, access, audit, pairing, from, op === 'planPrivate');
          this.logger.info(`${audit} — ${'card' in result ? 'planned' : 'read'}.`);
          return result;
        } finally {
          release();
        }
      }
      if (!item || item.owner !== owner) {
        const result = await this.recover(pairing, id, owner, op === 'stop');
        if (op === 'peek' && body.tool === 'restart_orbis' && result.state === 'unsure')
          return { ...result, settled: await healthy(this.port, 'restart_orbis') };
        return result;
      }
      const { card, suggestion } = item;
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
        if (
          Date.now() - card.at >= 3600000 ||
          !card.approval ||
          body.revision !== card.approval.revision ||
          (body.confirmed !== true && (access !== 'all' || item.requiresConfirmation))
        )
          throw new ToolError('Confirmation is missing or expired.');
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
              Date.now() - card.at >= 3600000
            )
              throw new ToolError('Confirmation is missing or expired.');
            item.ready = binding;
            return { ready: binding };
          }
          const names = Array.isArray(body.values) && body.values.map((v) => v?.name);
          if (item.ready !== binding || !sameJson(names, item.missing)) throw new ToolError('Review the private values again.');
          secrets = new Secrets(secrets.serialize());
          secrets.importValues(body.values);
        } else if (op === 'check' || body.values !== undefined || body.binding !== undefined) throw new ToolError('Unexpected private values.');
        card.state = 'running';
        void this.execute(item, body.confirmed === true, secrets);
      } else if (card.state === 'waiting' && (op === 'status' || (op === 'peek' && Date.now() - card.at >= 3600000))) {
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
      return { error: error instanceof ToolError ? hideSecretLines(error.message) : 'This server refused the assistant request.' };
    }
  }

  private async plan(
    tool: string,
    args: Input,
    session: Session,
    owner: number,
    access: AssistantFrom,
    actor: string,
    pairing: string,
    from: string,
    privateValues: boolean,
  ): Promise<PeerPlan> {
    const { secrets } = session;
    const api = this.runner.api(this.port, owner);
    const input = tool === 'control_app' ? { ...args, app: await installedId(api, args.app) } : args;
    const standard = agentTools[tool];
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
    if (standard?.access === 'view' || standard?.prepares === true) {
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
    const work: Work = {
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

  private async verify({ suggestion, owner, stop, card }: Work) {
    const next = { ...suggestion };
    const current = await this.card(next, owner, stop.signal);
    if (!sameJson(next.plan, suggestion.plan) || current.approval?.revision !== card.approval?.revision)
      throw new ToolError('The plan changed meanwhile. Review it again.');
  }

  private async execute(item: Work, confirmed: boolean, secrets: Secrets) {
    const {
      owner,
      suggestion,
      card,
      stop: { signal },
      actor,
      pairing,
      from,
    } = item;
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
      await this.runner.start(owner, this.port, card, suggestion, secrets, signal, allowed);
      const saved = parsed(card.result ?? '');
      if (suggestion.tool === 'save_theme_draft' && isRecord(saved) && typeof saved.digest === 'string') item.session.drafts.add(saved.digest);
      if (suggestion.task) {
        item.secrets = secrets;
        await this.remember(item);
        if (suggestion.stop && !hostJob(jobTool(suggestion.tool, suggestion.input))) await this.recover(pairing, card.id, owner, true);
      }
    } catch (error) {
      card.state = dispatched ? 'unsure' : 'failed';
      card.result = error instanceof ToolError ? hideSecretLines(secrets.mask(error.message, true)) : 'Could not verify this action.';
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
