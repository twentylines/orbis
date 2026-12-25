import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { enterBackupMutation } from '@/common/backup-maintenance';
import { isRecord } from '@/common/values';
import { ConfigurationService } from '@/core/config/configuration.service';
import { LoggerService } from '@/core/logger/logger.service';
import { BadRequestException, ConflictException, Injectable, NotFoundException, type OnModuleDestroy } from '@nestjs/common';
import type {
  AssistantAction,
  AssistantFavourite,
  AssistantConversation,
  AssistantLive,
  AssistantMessage,
  AssistantProgram,
  AssistantStatus,
} from '@runtipi/common/schemas/assistant';
import { type Observable, Subject, auditTime, concat, defer, from, map, of, startWith } from 'rxjs';
import type { Plan } from '../agent-access/agent-effects';
import { ToolError } from '../agent-access/agent-input';
import { agentTools, startedAsTask } from '../agent-access/agent-tools';
import { conversationKeys } from '../agent-access/conversation-keys';
import { McpService } from '../agent-access/mcp.service';
import {
  HostProblem,
  askHost,
  readModels,
  manageProgram,
  sendCode,
  signIn,
  checkProgram,
  clearPrograms,
  identifyProgram,
  readHostPrograms,
} from './assistant-host';
import { requireOrigin } from './assistant-origin';
import { AssistantStore, type ChosenProgram, type SavedConversation, maximumConversation, maximumConversations } from './assistant-store';
import { describeAction, describeReview, draftOf, programHint, programProblem, programs, question, rules } from './assistant-text';

const atOnce = 2;
const maximumAnswer = 200_000;
const maximumSuggestions = 5;
const suggestionLife = 60 * 60_000;
const saveEvery = 2_000;

const parsed = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};

type Run = {
  program: string;
  conversation: SavedConversation;
  message: AssistantMessage;
  changed: Subject<void>;
  stop: AbortController;
  over: Promise<void>;
};
type Asked = { model?: string; effort?: string; conversation?: string; program: string; text: string };

@Injectable()
export class AssistantService implements OnModuleDestroy {
  private readonly store = new AssistantStore(() => path.join(this.config.get('directories').dataDir, 'state'));
  private readonly runs = new Map<string, Run>();
  /** Everyone who works on a conversation shares one copy, so nobody saves over the change of another. */
  private readonly held = new Map<string, { conversation: Promise<SavedConversation | null>; users: number }>();
  private readonly deciding = new Set<string>();
  private starting = 0;
  /** Changes whenever the assistant is switched off, so nothing that began before can go on. */
  private era = 0;
  /** Everything that is looked up outside of an answer ends with it. */
  private life = new AbortController();

  constructor(
    private readonly config: ConfigurationService,
    private readonly mcp: McpService,
    private readonly logger: LoggerService,
  ) {}

  async onModuleDestroy() {
    await this.end();
  }

  private async end() {
    this.life.abort();
    this.life = new AbortController();
    await this.stopAll();
  }

  private freeSpace() {
    void clearPrograms().catch((error) => this.logger.debug(`The copies of the AI tools could not be removed: ${String(error)}`));
  }

  private async stopAll(which: (run: Run) => boolean = () => true) {
    this.era += 1;
    const running = [...this.runs.values()].filter(which);
    for (const run of running) run.stop.abort();
    await Promise.all(running.map((run) => run.over));
  }

  /** Before accounts or conversations are deleted: whatever still works on them ends, and saves nothing afterwards. */
  async forget() {
    await this.store.reset();
    await this.end();
    conversationKeys.revokeAll();
    await this.store
      .finishReset(() => clearPrograms(true))
      .catch((error) => this.logger.warn(`The Host could not clear assistant data: ${String(error)}`));
    const open = [...this.held.keys()];
    this.held.clear();
    await Promise.all(open.map((id) => this.store.settled(id)));
  }

  async isEnabled() {
    return (await this.store.settings()).era !== null;
  }

  private readonly refreshes = new Map<string, AbortController>();
  private readonly retry = new Map<string, number>();
  private login?: { userId: number; program: string; stop: AbortController; id?: string; result?: Promise<string> };

  async available() {
    const { era, chosen } = await this.store.settings();
    return !!era && Object.values(chosen).some((one) => one.ready);
  }

  async favourite(userId: number, item: AssistantFavourite & { favourite: boolean }) {
    await this.requireEnabled();
    const { program, model, favourite } = item;
    if (favourite) {
      const { chosen } = await this.store.settings();
      if (!Object.values(chosen).some((one) => one.id === program && one.ready)) throw new BadRequestException('Choose a connected program.');
    }
    return this.store.preferences(userId, (saved) => {
      const favourites = saved.favourites.filter((one) => one.program !== program || one.model !== model);
      if (favourite) favourites.push({ program, model });
      if (favourites.length > 64) throw new BadRequestException('Remove a favourite first.');
      return { ...saved, favourites };
    });
  }

  private async catalogue(id: string, sha256: string, signal: AbortSignal) {
    const saved = await readModels(id, sha256, false, signal).catch(() => undefined);
    const models = saved?.models ?? [];
    if (!models.some((m) => m.id === 'default')) models.unshift({ id: 'default', name: 'Default', efforts: [] });
    const key = id + sha256;
    if (saved?.refresh && (this.retry.get(key) ?? 0) <= Date.now() && !this.refreshes.has(key) && !signal.aborted) {
      const stop = new AbortController();
      this.refreshes.set(key, stop);
      const active = AbortSignal.any([signal, stop.signal]);
      void readModels(id, sha256, true, active)
        .catch(() => {
          if (!active.aborted) this.retry.set(key, Date.now() + 60000);
        })
        .finally(() => this.refreshes.delete(key));
    }
    return { models, refreshing: this.refreshes.has(key) };
  }

  async manage(userId: number, kind: string, action: string) {
    await this.requireEnabled();
    const id = `${kind}:~orbis`;
    if (action === 'remove') {
      if (this.login?.program === id) this.login.stop.abort();
      await this.choose(id, false);
    }
    try {
      await manageProgram(kind, action, this.life.signal);
    } catch (error) {
      throw new ConflictException(this.words(error));
    }
    return this.status(userId);
  }

  async begin(userId: number, kind: string) {
    await this.requireEnabled();
    if (this.login) throw new ConflictException('A sign-in is already in progress.');
    const program = `${kind}:~orbis`;
    const stop = new AbortController();
    const current: NonNullable<AssistantService['login']> = { userId, program, stop };
    this.login = current;
    const signal = AbortSignal.any([stop.signal, this.life.signal, AbortSignal.timeout(360000)]);
    const flow = signIn(program, signal);
    try {
      const first = await flow.next();
      if (first.done || !('url' in first.value)) throw new HostProblem('The program did not send a sign-in link.');
      const invitation = first.value;
      current.id = invitation.id;
      current.result = (async () => {
        try {
          for await (const event of flow) {
            if ('done' in event && event.done) return '';
            if ('error' in event && event.error) return event.error;
          }
          return 'Sign-in ended. Start again.';
        } catch {
          return 'Sign-in ended. Start again.';
        }
      })();
      signal.addEventListener(
        'abort',
        () => {
          if (this.login === current) this.login = undefined;
        },
        { once: true },
      );
      return invitation;
    } catch (error) {
      stop.abort();
      this.login = undefined;
      throw new ConflictException(this.words(error));
    }
  }

  async finish(userId: number, id: string, code?: string, cancel?: boolean) {
    const login = this.login;
    if (!login || login.userId !== userId || login.id !== id || !login.result) throw new ConflictException('This sign-in has ended. Start again.');
    try {
      if (cancel) return { cancelled: true };
      if (code) await sendCode(id, code, this.life.signal);
      const problem = await login.result;
      if (problem) throw new HostProblem(problem);
      await this.choose(login.program, true);
      const status = await this.status(userId);
      if (!status.programs.some((one) => one.id === login.program && one.state === 'ready'))
        throw new HostProblem('The program could not verify sign-in. Try again.');
      return status;
    } catch (error) {
      throw new ConflictException(this.words(error));
    } finally {
      login.stop.abort();
    }
  }

  /** Off means that nobody looks for the programs, and none of them runs. */
  async status(userId: number): Promise<AssistantStatus> {
    const { signal } = this.life;
    const off: AssistantStatus = { enabled: false, program: null, programs: [] };
    const { era, chosen } = await this.store.settings();
    if (!era) return off;
    try {
      const found = (await readHostPrograms(signal)).filter((one) => Object.hasOwn(programs, one.program));
      const list = await Promise.all(
        found.map(async ({ id, program: kind, account, reason, managed, signedIn }): Promise<AssistantProgram> => {
          const known = programs[kind] ?? { name: kind, company: '' };
          const own = chosen[kind]?.id === id ? chosen[kind] : undefined;
          const { state, why, ...options } = own
            ? await this.condition(kind, own, signal)
            : {
                state:
                  managed && !signedIn
                    ? ('signed-out' as const)
                    : account
                      ? ('found' as const)
                      : reason === 'missing'
                        ? ('missing' as const)
                        : ('signed-out' as const),
                why: reason,
              };
          return {
            id,
            ...known,
            ...options,
            managed,
            account,
            state,
            chosen: own !== undefined,
            hint: managed && state !== 'blocked' ? 'Installed by Orbis.' : programHint(state, known.name, account, why),
          };
        }),
      );
      signal.throwIfAborted();
      const ready = (id: string) => list.some((one) => one.id === id && one.state === 'ready');
      const release = enterBackupMutation('assistant settings');
      if (release)
        await this.store
          .change((saved) => {
            if (
              saved.era !== era ||
              !Object.entries(saved.chosen).some(([kind, one]) => chosen[kind]?.id === one.id && !!one.ready !== ready(one.id))
            )
              return null;
            return {
              chosen: Object.fromEntries(
                Object.entries(saved.chosen).map(([kind, one]) => [kind, chosen[kind]?.id === one.id ? { ...one, ready: ready(one.id) } : one]),
              ),
            };
          })
          .finally(release);
      const prefs = await this.store.preferences(userId);
      return { enabled: true, ...prefs, program: prefs.choice && ready(prefs.choice.program) ? prefs.choice.program : null, programs: list };
    } catch (error) {
      if (signal.aborted) return off;
      return { enabled: true, program: null, programs: [], unavailable: this.words(error) };
    }
  }

  private words(error: unknown) {
    if (error instanceof HostProblem) return error.message;
    this.logger.warn(`The AI tools of this server could not be read: ${String(error)}`);
    return 'The AI tools on this server could not be read. Try again.';
  }

  private async condition(kind: string, chosen: ChosenProgram, signal: AbortSignal) {
    try {
      const sha256 = await this.approved(kind, chosen, signal);
      const { state, reason } = await checkProgram(chosen.id, sha256, signal);
      return { state, why: reason, ...(state === 'ready' ? await this.catalogue(chosen.id, sha256, signal) : {}) };
    } catch (error) {
      signal.throwIfAborted();
      return { state: 'blocked' as const, why: this.words(error) };
    }
  }

  /** The file that may answer. An update of its maker is taken over by itself, anything else in its place is not. */
  private async approved(kind: string, chosen: ChosenProgram, signal: AbortSignal) {
    const found = await identifyProgram(chosen.id, signal);
    if (found.sha256 === chosen.sha256) return found.sha256;
    await requireOrigin(kind, found, signal);
    signal.throwIfAborted();
    // Without it the same check is simply made again next time.
    const release = enterBackupMutation('assistant settings');
    if (release)
      await this.store
        .change(({ chosen: all }) => (all[kind]?.id === chosen.id ? { chosen: { ...all, [kind]: { id: chosen.id, sha256: found.sha256 } } } : null))
        .finally(release);
    return found.sha256;
  }

  async enable(enabled: boolean) {
    if (enabled)
      await this.store
        .finishReset(() => clearPrograms(true))
        .catch((error) => {
          throw new ConflictException(this.words(error));
        });
    await this.store.change(({ era }) => (enabled === (era !== null) ? null : { era: enabled ? randomUUID() : null }));
    if (enabled) return;
    await this.end();
    this.freeSpace();
  }

  /** A person allows the installation of one account. Orbis never picks one by itself. */
  async choose(id: string, use: boolean) {
    await this.requireEnabled();
    const kind = id.split(':')[0] ?? '';
    if (!Object.hasOwn(programs, kind) || !id.includes(':')) throw new BadRequestException('Choose one of the AI tools on this server.');
    const { signal } = this.life;
    try {
      const found = use ? await identifyProgram(id, signal) : undefined;
      if (found) await requireOrigin(kind, found, signal);
      signal.throwIfAborted();
      const release = enterBackupMutation('assistant settings');
      if (!release) throw new ConflictException('Orbis is finishing something. Try again shortly.');
      await this.store
        .change(({ chosen: { [kind]: current, ...rest } }) => {
          if (found) return { chosen: { ...rest, [kind]: { id, sha256: found.sha256 } } };
          return current?.id === id ? { chosen: rest } : null;
        })
        .finally(release);
    } catch (error) {
      if (signal.aborted) throw new ConflictException('This changed meanwhile. Try again.');
      if (error instanceof HostProblem) throw new ConflictException(error.message);
      throw error;
    }
    for (const [key, stop] of this.refreshes) if (key.startsWith(`${kind}:`) && (!use || !key.startsWith(id))) stop.abort();
    await this.stopAll(({ program }) => program.startsWith(`${kind}:`) && (program !== id || !use));
    if (!use) this.freeSpace();
  }

  private async requireEnabled() {
    if (!(await this.isEnabled())) throw new ConflictException('The assistant is off. Switch it on in Settings, Integrations, Orbis.');
  }

  list(userId: number) {
    return this.store.list(userId);
  }

  private async hold<T>(id: string, userId: number, work: (conversation: SavedConversation) => Promise<T> | T, fresh?: SavedConversation) {
    const entry = this.held.get(id) ?? { conversation: fresh ? Promise.resolve(fresh) : this.store.read(id, userId), users: 0 };
    this.held.set(id, entry);
    entry.users += 1;
    try {
      const conversation = await entry.conversation;
      if (conversation?.userId !== userId) throw new NotFoundException('This conversation is no longer there.');
      this.settle(conversation, (await this.store.settings()).era);
      return await work(conversation);
    } finally {
      entry.users -= 1;
      if (!entry.users && this.held.get(id) === entry) this.held.delete(id);
    }
  }

  /** Whatever says that it is running but is not was cut off by a restart. */
  private settle(conversation: SavedConversation, era: string | null) {
    for (const message of conversation.messages) {
      if (message.state === 'running' && this.runs.get(conversation.id)?.message !== message) {
        message.state = 'stopped';
        message.problem = 'Orbis restarted before this answer was finished. Ask again to continue.';
      }
      for (const part of message.parts) {
        if (part.type !== 'action') continue;
        if (part.state === 'waiting' && (part.at + suggestionLife <= Date.now() || conversation.suggestions[part.id]?.era !== era || !era))
          part.state = 'expired';
        if (part.state === 'running' && !this.deciding.has(part.id)) part.state = 'unsure';
        if (part.state !== 'waiting') delete conversation.suggestions[part.id];
      }
    }
  }

  read(id: string, userId: number): Promise<AssistantConversation> {
    return this.hold(id, userId, (conversation) => this.visible(conversation));
  }

  private visible({ id, title, createdAt, updatedAt, messages, choice }: SavedConversation): AssistantConversation {
    return { id, title, createdAt, updatedAt, messages, ...(choice && { choice }) };
  }

  remove(id: string, userId: number) {
    return this.hold(id, userId, async () => {
      await this.stop(id, userId);
      await this.store.remove(id);
      this.held.delete(id);
    });
  }

  async stop(id: string, userId: number) {
    const run = this.runs.get(id);
    if (run?.conversation.userId !== userId) return;
    run.stop.abort();
    await run.over;
  }

  /** Always sends the whole answer so far. A phone that was away continues without a gap. */
  live(id: string, userId: number): Observable<{ data: AssistantLive }> {
    return defer(() => {
      const run = this.runs.get(id);
      if (run?.conversation.userId !== userId) return of({ data: { running: false, message: null } });
      const now = () => ({ data: { running: run.message.state === 'running', message: run.message } });
      return concat(
        run.changed.pipe(auditTime(80), startWith(undefined), map(now)),
        defer(() => from([now()])),
      );
    });
  }

  async ask(userId: number, { conversation: id, program, text, model = 'default', effort = 'default' }: Asked): Promise<AssistantConversation> {
    const era = this.era;
    await this.requireEnabled();
    const kind = program.split(':')[0] ?? '';
    const known = Object.hasOwn(programs, kind) ? programs[kind] : undefined;
    const { [kind]: chosen } = (await this.store.settings()).chosen;
    if (!known || chosen?.id !== program) throw new BadRequestException('Choose in Settings, Integrations, Orbis which AI tool may answer.');
    const previous = id ? this.runs.get(id) : undefined;
    if (previous && previous.message.state !== 'running') await previous.over;
    if (id && this.runs.has(id)) throw new ConflictException('Wait for the answer, or stop it first.');
    if (this.runs.size + this.starting >= atOnce) throw new ConflictException('Two answers are being written already. Wait for one of them.');
    this.starting += 1;
    const now = Date.now();
    const title = text.replace(/\s+/g, ' ').trim().slice(0, 80);
    const fresh: SavedConversation | undefined = id
      ? undefined
      : { version: 1, id: randomUUID(), userId, title, createdAt: now, updatedAt: now, messages: [], suggestions: {} };
    try {
      return await this.hold(
        fresh?.id ?? String(id),
        userId,
        async (conversation) => {
          if (JSON.stringify(conversation).length > maximumConversation) throw new ConflictException('This conversation is full. Start a new one.');
          const choice = { program, model, effort };
          await this.store.preferences(userId, (saved) => ({ ...saved, choice }));
          if (era !== this.era || this.runs.has(conversation.id)) throw new ConflictException('This changed meanwhile. Try again.');
          conversation.choice = choice;
          const message: AssistantMessage = { id: randomUUID(), role: 'assistant', at: now, parts: [], state: 'running' };
          conversation.messages.push({ id: randomUUID(), role: 'person', at: now, parts: [{ type: 'text', text }] });
          const asked = question(conversation);
          conversation.messages.push(message);
          conversation.updatedAt = now;
          const run: Run = { program, conversation, message, changed: new Subject(), stop: new AbortController(), over: Promise.resolve() };
          this.runs.set(conversation.id, run);
          run.over = this.hold(conversation.id, userId, () => this.answer(run, kind, chosen, known.name, asked));
          return this.visible(conversation);
        },
        fresh,
      );
    } finally {
      this.starting -= 1;
    }
  }

  /** A conversation that was deleted meanwhile stays deleted. */
  private async save(conversation: SavedConversation) {
    const entry = this.held.get(conversation.id);
    if ((await entry?.conversation) === conversation && this.held.get(conversation.id) === entry) await this.store.save(conversation);
  }

  private async forgetOldest(userId: number) {
    const old = (await this.store.list(userId)).slice(maximumConversations);
    await Promise.all(old.filter(({ id }) => !this.runs.has(id)).map(({ id }) => this.store.remove(id)));
  }

  private async answer(run: Run, kind: string, chosen: ChosenProgram, name: string, asked: string) {
    const { conversation, message, stop } = run;
    const grant = conversationKeys.issue({ userId: conversation.userId, name: 'Assistant', access: 'full', rights: [], person: this.person(run) });
    stop.signal.addEventListener('abort', grant.revoke);
    let saved = Date.now();
    let size = 0;
    let finished = false;
    try {
      await this.save(conversation);
      if (conversation.messages.length === 2) await this.forgetOldest(conversation.userId);
      const sha256 = await this.approved(kind, chosen, stop.signal);
      stop.signal.throwIfAborted();
      for await (const event of askHost(
        {
          program: chosen.id,
          sha256,
          model: conversation.choice?.model ?? 'default',
          effort: conversation.choice?.effort ?? 'default',
          key: grant.key,
          rules,
          question: asked,
        },
        stop.signal,
      )) {
        if (event.fallback) {
          const choice = { program: chosen.id, model: 'default', effort: 'default' };
          const old = conversation.choice;
          conversation.choice = choice;
          message.parts.push({ type: 'text', text: 'That model or effort is no longer available. Using the default.\n\n' });
          await this.store.preferences(conversation.userId, (saved) =>
            JSON.stringify(saved.choice) === JSON.stringify(old) ? { ...saved, choice } : saved,
          );
        }
        if (event.failed) {
          if (event.failed === 'signed-out' || event.failed === 'blocked') {
            const release = enterBackupMutation('assistant settings');
            if (release)
              await this.store
                .change(({ chosen: all }) => (all[kind]?.id === chosen.id ? { chosen: { ...all, [kind]: { ...chosen, ready: false } } } : null))
                .finally(release);
          }
          message.problem = programProblem(event.failed, name, event.said);
          break;
        }
        finished ||= event.done === true;
        const last = message.parts.at(-1);
        if (event.paragraph && last?.type === 'text' && last.text) last.text += '\n\n';
        if (event.text) {
          size += event.text.length;
          if (size > maximumAnswer) {
            message.problem = 'This answer became too long and was stopped here.';
            break;
          }
          if (last?.type === 'text') last.text += event.text;
          else message.parts.push({ type: 'text', text: event.text });
        }
        run.changed.next();
        if (Date.now() - saved > saveEvery) {
          saved = Date.now();
          await this.save(conversation);
        }
      }
      if (!finished) message.problem ??= programProblem('crashed', name);
    } catch (error) {
      if (!stop.signal.aborted) {
        if (!(error instanceof HostProblem)) this.logger.error('The assistant could not answer', error);
        message.problem = error instanceof HostProblem ? error.message : programProblem('crashed', name);
      }
    } finally {
      grant.revoke();
      stop.abort();
      if (finished) message.problem = undefined;
      message.state = finished ? 'done' : message.problem ? 'failed' : 'stopped';
      conversation.updatedAt = Date.now();
      await this.save(conversation).catch((error) => {
        message.problem = 'This answer could not be saved. Check the free space of this server.';
        this.logger.error('A conversation with the assistant could not be saved', error);
      });
      this.runs.delete(conversation.id);
      run.changed.complete();
    }
  }

  /** What the program is allowed to do with its key: read, and suggest. */
  private person({ conversation, message, changed, stop }: Run) {
    const reviews = new Map<string, AssistantAction['details']>();
    return {
      used: (tool: string, input: Record<string, unknown>, value: unknown) => {
        if (tool === 'save_widget_draft') {
          const draft = draftOf(tool, value);
          if (!draft) return;
          const earlier = message.parts.findIndex((part) => part.type === 'draft' && part.id === draft.id);
          if (earlier >= 0) message.parts.splice(earlier, 1);
          message.parts.push(draft);
          changed.next();
          return;
        }
        const title = agentTools[tool]?.title ?? tool;
        if (!message.parts.some((part) => part.type === 'tool' && part.title === title)) message.parts.push({ type: 'tool', title });
        const plan = isRecord(value) ? (value.planId ?? value.reviewId) : undefined;
        if (isRecord(value) && typeof plan === 'string') reviews.set(plan, describeReview(tool, input, value));
        changed.next();
      },
      suggest: async (tool: string, input: Record<string, unknown>, plan: Plan, subject?: AssistantAction['subject']) => {
        if (stop.signal.aborted) throw new ToolError('This conversation has ended.');
        const reviewed = input.plan ?? input.review;
        const review = typeof reviewed === 'string' ? reviews.get(reviewed) : [];
        if (!review) throw new ToolError('Review this first in the same answer, then use the plan from that review.');
        const waiting = Object.values(conversation.suggestions);
        if (waiting.some((one) => one.tool === tool && JSON.stringify(one.input) === JSON.stringify(input)))
          return 'The user already sees this suggestion and has not decided yet.';
        if (message.parts.filter((part) => part.type === 'action').length >= maximumSuggestions)
          throw new ToolError(`Suggest at most ${maximumSuggestions} changes in one answer. Wait for the user.`);
        const { era } = await this.store.settings();
        if (!era || stop.signal.aborted) throw new ToolError('This conversation has ended.');
        const id = randomUUID();
        conversation.suggestions[id] = { tool, input, plan, era };
        message.parts.push({
          type: 'action',
          id,
          title: describeAction(tool, input, subject?.name),
          subject,
          details: [...review, ...plan.effects],
          destructive: agentTools[tool]?.destructive === true || tool === 'save_widget_draft',
          state: 'waiting',
          at: Date.now(),
        });
        await this.save(conversation);
        changed.next();
        return 'The user now sees this suggestion in Orbis. Nothing has been changed yet. Do not suggest it again.';
      },
    };
  }

  /** Runs a suggestion exactly as it was saved. The decision comes from the signed-in person, never from the program. */
  async decide(userId: number, port: number, id: string, actionId: string, confirm: boolean): Promise<AssistantConversation> {
    await this.requireEnabled();
    return this.hold(id, userId, async (conversation) => {
      const parts =
        conversation.messages.find((message) => message.parts.some((part) => part.type === 'action' && part.id === actionId))?.parts ?? [];
      const action = parts.find((part) => part.type === 'action' && part.id === actionId);
      const suggestion = conversation.suggestions[actionId];
      if (action?.type !== 'action') throw new NotFoundException('This suggestion is no longer there.');
      if (action.state === 'expired') throw new ConflictException('This suggestion is too old. Ask for it again.');
      if (action.state !== 'waiting' || !suggestion) throw new ConflictException('This was already decided.');
      this.deciding.add(actionId);
      const save = async () => {
        this.runs.get(id)?.changed.next();
        await this.save(conversation);
      };
      try {
        delete conversation.suggestions[actionId];
        action.state = confirm ? 'running' : 'declined';
        await save();
        if (!confirm) return this.visible(conversation);
        const answer = await this.mcp.run(suggestion.tool, suggestion.input, {
          userId,
          name: 'Assistant',
          access: 'full',
          rights: [],
          port,
          confirmed: suggestion.plan,
        });
        action.state = answer.isError ? 'failed' : 'done';
        action.result = answer.content
          .map(({ text }) => text)
          .join('\n')
          .slice(0, 4000);
        action.isTask = !answer.isError && action.result.includes(startedAsTask);
        const draft = answer.isError ? undefined : draftOf(suggestion.tool, parsed(action.result));
        if (draft) parts.splice(parts.indexOf(action) + 1, 0, draft);
        await save();
        return this.visible(conversation);
      } finally {
        this.deciding.delete(actionId);
      }
    });
  }
}
