import { RootCommands } from '../assistant/root-commands';
import {
  IconActivity,
  IconAlertTriangle,
  IconApps,
  IconArchive,
  IconArrowUpRight,
  IconCheck,
  IconDatabase,
  IconDownload,
  IconFileText,
  IconLink,
  IconListCheck,
  IconPalette,
  IconPointFilled,
  IconServer,
  IconShoppingBag,
  type Icon,
} from '@tabler/icons-react';
import type {
  AssistantAction,
  AssistantLook,
  AssistantMessage,
  AssistantPage,
  AssistantPart,
  AssistantQueued,
  AssistantRequest,
} from '@runtipi/common/schemas/assistant';
import { Fragment, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { AppLogo } from '@/components/app-logo/app-logo';
import { ErrorDetails } from '@/components/error-details/error-details';
import { readErrorQuestion } from '@/components/error-details/error-question';
import { LateMarkdown } from '@/components/markdown/late-markdown';
import { AppearanceReview, AssistantDraft } from '../assistant/assistant-draft';
import { Plan, Request, Secret, secretsIn, Thinking, withoutSecrets, type RequestAnswer } from './ask-agent';
import { Compaction, Waiting } from './ask-context';
import { AskSpinner } from './ask-doing';
import { ApprovalPreview, hasPreview } from './ask-preview';
import { AskView } from './ask-view';
import { waitingIn } from './ask-waiting';

export type NameOf = (app: string) => string | undefined;
type OpenerOf = (app: string) => (() => void) | undefined;
type OpenPage = (page: AssistantPage) => void;
type Decide = (action: AssistantAction, confirm: boolean, always?: boolean) => void;
type Given = (request: AssistantRequest, answer: RequestAnswer) => Promise<void>;
/** Says no when another window is applying the same review, or it is over. */
type Claim = (action: AssistantAction) => Promise<void>;
type Seen = AssistantLook | AssistantAction;

const glyphs: [RegExp, Icon][] = [
  [/log/, IconFileText],
  [/backup|back_up|restore/, IconArchive],
  [/update/, IconDownload],
  [/theme|widget|look|colour|preferences/, IconPalette],
  [/store|search_apps|install/, IconShoppingBag],
  [/task/, IconListCheck],
  [/link/, IconLink],
  [/disk|storage|drive/, IconDatabase],
  [/server/, IconServer],
  [/read|monitor|history|reading/, IconActivity],
];
const glyphOf = (words: string) => glyphs.find(([about]) => about.test(words))?.[1] ?? IconApps;

const phaseWords = (phase: string) => {
  const plain = phase.replaceAll('_', ' ');
  return plain.charAt(0).toUpperCase() + plain.slice(1);
};
const wentWrong = (state: AssistantAction['state']) => state === 'failed' || state === 'unsure' || state === 'expired';
function resultOf(action: AssistantAction) {
  const { result } = action;
  if (!result || action.approval?.tool !== 'run_on_server') return result;
  try {
    const value = JSON.parse(result);
    if (typeof value?.exit !== 'number' || typeof value.output !== 'string') return result;
    return [
      value.exit < 0 ? 'Exit status unknown' : `Exit status ${value.exit}`,
      typeof value.hint === 'string' && value.hint,
      typeof value.backup === 'string' && value.backup && `Saved copy at ${value.backup}`,
      value.cut && !value.output.includes('[Middle of output omitted]') && 'Some output was omitted.',
      value.output,
    ]
      .filter(Boolean)
      .join('\n');
  } catch {
    return result;
  }
}

const saidOf = (one: Seen) =>
  one.type === 'tool' ? one.read : [one.code, wentWrong(one.state) ? endings[one.state as 'failed'] : '', resultOf(one)].filter(Boolean).join('\n\n');

/** The assistant did the same thing again, and then it worked. */
const wasRepeated = (one: Seen, parts: readonly AssistantPart[]) =>
  one.type === 'action' &&
  wentWrong(one.state) &&
  parts
    .slice(parts.indexOf(one) + 1)
    .some((next) => next.type === 'action' && next.state === 'done' && next.title === one.title && next.server?.id === one.server?.id);

/** What was looked at or done without a question, as small tiles. A press shows the details. */
function Looks({
  looks,
  parts = [],
  busy,
  nameOf,
  onPage,
}: {
  looks: readonly Seen[];
  /** The whole answer. */
  parts?: readonly AssistantPart[];
  busy: boolean;
  nameOf?: NameOf;
  onPage?: OpenPage;
}) {
  const [shown, setShown] = useState<number>();
  const id = useId();
  const open = shown === undefined ? undefined : looks[shown];
  const read = open && saidOf(open);
  return (
    <div className="ask-looks">
      <div>
        {looks.map((one, index) => {
          const { title, subject } = one;
          const did = one.type === 'action' ? one : undefined;
          const page = one.type === 'tool' ? one.pageRequest?.page : undefined;
          const tool = one.type === 'action' ? one.approval?.tool : one.tool;
          const text = saidOf(one);
          const reading = did ? did.state === 'running' : !page && busy && index === looks.length - 1;
          const about = subject && ((subject.app && nameOf?.(subject.app)) ?? subject.name);
          const name = !did && about ? (/log/i.test(title) ? `${about} log` : about) : did?.server ? `${title} on ${did.server.name}` : title;
          const phase = did?.state === 'running' && did.progress?.phase;
          const Glyph = glyphOf(`${tool ?? ''} ${title}`.toLowerCase());
          return (
            <button
              part="chat.source"
              // biome-ignore lint/suspicious/noArrayIndexKey: Tiles are only ever added at the end.
              key={index}
              type="button"
              disabled={!text && !page}
              aria-busy={reading || undefined}
              aria-expanded={text ? shown === index : undefined}
              aria-controls={text ? id : undefined}
              aria-label={
                did
                  ? `${title}. ${reading ? 'Running' : endings[did.state as 'done']}`
                  : reading
                    ? `Reading ${name}`
                    : subject
                      ? `${name}, ${title}`
                      : name
              }
              onClick={() => (page ? onPage?.(page) : setShown(shown === index ? undefined : index))}
            >
              {reading ? (
                <AskSpinner size={18} />
              ) : did && wentWrong(did.state) ? (
                <IconAlertTriangle size={18} data-bad={wasRepeated(one, parts) ? undefined : ''} aria-hidden="true" />
              ) : did ? (
                <IconCheck size={18} stroke={2.8} data-good="" aria-hidden="true" />
              ) : page ? (
                <IconArrowUpRight size={18} aria-hidden="true" />
              ) : subject?.app ? (
                <AppLogo urn={subject.app} size={20} alt="" />
              ) : (
                <Glyph size={18} aria-hidden="true" />
              )}
              <span>{name}</span>
              {phase ? <small>{phaseWords(phase)}</small> : null}
            </button>
          );
        })}
      </div>
      {read ? (
        // biome-ignore lint/a11y/noNoninteractiveTabindex: Long readings need keyboard scrolling.
        <section part="chat.reading" id={id} tabIndex={0} aria-label="Details">
          <pre>{read}</pre>
        </section>
      ) : null}
    </div>
  );
}

const endings: Record<Exclude<AssistantAction['state'], 'waiting' | 'running'>, string> = {
  done: 'Done',
  failed: 'This did not work',
  declined: 'Declined. Nothing was changed.',
  expired: 'Too old to allow. Ask for it again.',
  unsure: 'Orbis cannot tell how this ended. Check it before you try again.',
};

const verbs: Record<string, string> = {
  install_app: 'Install',
  update_app: 'Update',
  uninstall_app: 'Uninstall',
  reset_app: 'Reset',
  restore_app_backup: 'Restore',
  run_on_server: 'Run',
  run_in_app: 'Run',
};

/** The steps Orbis reported so far. The last one is still going on. */
function Steps({ action }: { action: AssistantAction }) {
  const { state, progress } = action;
  const phase = progress?.phase ?? '';
  const [passed, setPassed] = useState<string[]>([]);
  useEffect(() => {
    if (phase) setPassed((before) => (before.at(-1) === phase ? before : [...before, phase]));
  }, [phase]);
  const running = state === 'running';
  const steps = running ? passed.slice(0, -1) : [];
  return (
    <output className="ask-steps">
      {steps.map((step) => (
        <span key={step}>
          <IconCheck size={18} stroke={2.8} data-good="" aria-hidden="true" />
          {phaseWords(step)}
        </span>
      ))}
      <span>
        {running ? (
          <AskSpinner size={18} />
        ) : state === 'done' ? (
          <IconCheck size={18} stroke={2.8} data-good="" aria-hidden="true" />
        ) : state === 'declined' || state === 'expired' ? (
          <IconPointFilled size={18} aria-hidden="true" />
        ) : (
          <IconAlertTriangle size={18} data-bad="" aria-hidden="true" />
        )}
        {running
          ? progress?.status === 'queued'
            ? 'Waits for another operation'
            : phase
              ? phaseWords(phase)
              : 'Orbis is doing this now'
          : state === 'waiting'
            ? ''
            : endings[state]}
      </span>
    </output>
  );
}

/** Facts from Orbis about one change, and the two answers. Nothing in here was written by the AI except the title. */
function Permission({
  action,
  isBare,
  pending,
  onDecide,
  onClaim,
  onOpen,
}: {
  action: AssistantAction;
  isBare?: boolean;
  pending: boolean;
  onDecide: Decide;
  onClaim: Claim;
  onOpen?: () => void;
}) {
  const { title, subject, details, approval, state } = action;
  const target = approval?.target;
  const app = subject?.app;
  const Glyph = glyphOf(`${approval?.tool ?? ''} ${target?.kind ?? ''}`);
  const [always, setAlways] = useState(false);
  const access = approval ? [...approval.access.network, ...approval.access.folders, ...approval.access.addresses] : [];
  const effects = approval?.effects.warnings ?? [];
  const open = state === 'waiting' || action.reviewing;
  const isDrawn = hasPreview(approval?.look);
  const verb = isDrawn ? 'Apply' : (verbs[approval?.tool ?? ''] ?? 'Allow');
  const no = isDrawn ? 'Cancel' : 'Decline';
  const changes = approval?.changes.filter(({ drawn }) => !isDrawn || !drawn) ?? [];
  const allow = (
    <button
      part="button"
      type="button"
      data-yes=""
      disabled={pending}
      aria-label={`${verb}: ${title}`}
      onClick={() => onDecide(action, true, always)}
    >
      {verb}
    </button>
  );
  return (
    <section
      part={isBare ? undefined : 'chat.permission'}
      className="ask-permission"
      data-preview={isDrawn || undefined}
      aria-label={action.server ? `${title} on ${action.server.name}` : title}
    >
      <div className="ask-permission-top">
        <span className="ask-icon">{app ? <AppLogo urn={app} size={32} alt="" /> : <Glyph size={20} aria-hidden="true" />}</span>
        <b part="chat.permission.title">{title}</b>
        {action.server ? <span>On {action.server.name}</span> : null}
      </div>
      {approval?.look && isDrawn ? <ApprovalPreview look={approval.look} state={state} /> : null}
      {open && (!isDrawn || changes.length > 0 || access.length > 0 || effects.length > 0) ? (
        <dl part="facts chat.permission.facts">
          {changes.length || isDrawn
            ? changes.map(({ label, before, after }) => (
                <div key={label}>
                  <dt part="facts.name">{label}</dt>
                  <dd part="facts.value">
                    {before === null ? null : (
                      <>
                        <del>{before || 'Empty'}</del> to{' '}
                      </>
                    )}
                    <ins>{after || 'Empty'}</ins>
                  </dd>
                </div>
              ))
            : details.map(({ label, value }, index) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: The rows of a suggestion never change, and two can have the same label.
                <div key={index}>
                  <dt part="facts.name">{label}</dt>
                  <dd part="facts.value" tabIndex={value.length > 400 ? 0 : undefined}>
                    {value}
                  </dd>
                </div>
              ))}
          {access.length ? (
            <div>
              <dt part="facts.name">Access</dt>
              <dd part="facts.value">
                {access.join(', ')}
                {approval?.access.complete === false ? ', and maybe more' : ''}
              </dd>
            </div>
          ) : null}
          {effects.length ? (
            <div>
              <dt part="facts.name">Effect</dt>
              <dd part="facts.value">{effects.map((effect) => effect.replace(/\.$/, '')).join('. ')}.</dd>
            </div>
          ) : null}
        </dl>
      ) : null}
      {open && action.code ? (
        // biome-ignore lint/a11y/noNoninteractiveTabindex: Long commands need keyboard scrolling.
        <pre part="code" className="ask-code" tabIndex={0}>
          {action.code}
        </pre>
      ) : null}
      {action.reviewing ? (
        <AppearanceReview action={action} pending={pending} onClaim={() => onClaim(action)} onDone={(confirm) => onDecide(action, confirm)} />
      ) : state === 'waiting' ? (
        <div part="chat.permission.actions" className="ask-answers">
          {action.rootCommand ? <RootCommands>{allow}</RootCommands> : allow}
          <button part="button" type="button" disabled={pending} aria-label={`${no}: ${title}`} onClick={() => onDecide(action, false)}>
            {no}
          </button>
          {action.similar ? (
            <label>
              <input part="checkbox" type="checkbox" checked={always} disabled={pending} onChange={(event) => setAlways(event.target.checked)} />
              Always allow {action.similar} here
            </label>
          ) : null}
        </div>
      ) : approval?.tool === 'run_on_server' && action.result && state !== 'running' ? (
        <Looks looks={[{ ...action, title: 'Command result' }]} busy={false} />
      ) : (
        <Steps action={action} />
      )}
      {action.result && (state === 'failed' || state === 'unsure') && !action.reviewing ? (
        <div className="ask-reason">
          <ErrorDetails error={action.result} />
        </div>
      ) : null}
      {onOpen ? (
        <div part="chat.permission.actions" className="ask-answers">
          <button part="button" type="button" data-yes="" aria-label={`Open ${subject?.name}`} onClick={onOpen}>
            Open
          </button>
        </div>
      ) : null}
    </section>
  );
}

export type DecisionProps = {
  part: AssistantAction | AssistantRequest;
  /** Something around it is the card already. */
  isBare?: boolean;
  pending: boolean;
  onDecide: Decide;
  onClaim: Claim;
  onAnswer: Given;
  /** Opens the app this installed. */
  onOpen?: () => void;
  /** Puts a question with fields aside. */
  onLater?: () => void;
};

/** What the person has to allow or answer, in the conversation and wherever else Orbis asks for it. */
export function Decision({ part, isBare, pending, onDecide, onClaim, onAnswer, onOpen, onLater }: DecisionProps) {
  return part.type === 'action' ? (
    <Permission action={part} isBare={isBare} pending={pending} onDecide={onDecide} onClaim={onClaim} onOpen={onOpen} />
  ) : (
    <Request request={part} isBare={isBare} pending={pending} onAnswer={onAnswer} onLater={onLater} />
  );
}

type Block = { looks: Seen[] } | Exclude<AssistantPart, AssistantLook>;
const isQuiet = (part: AssistantPart): part is Seen => part.type === 'tool' || (part.type === 'action' && part.isAutomatic === true);
const blocksOf = (parts: readonly AssistantPart[]) =>
  parts.reduce<Block[]>((blocks, part) => {
    const last = blocks.at(-1);
    if (!isQuiet(part)) blocks.push(part);
    else if (last && 'looks' in last) last.looks.push(part);
    else blocks.push({ looks: [part] });
    return blocks;
  }, []);
export const stepOf = (message: AssistantMessage | undefined) =>
  message?.parts.flatMap((part) => (part.type === 'steps' ? part.steps : [])).find(({ state }) => state === 'doing')?.text;

function Answer({
  message,
  deciding,
  nameOf,
  openerOf,
  onPage,
  onDecide,
  onClaim,
  onAnswer,
  onReply,
  reveal,
}: {
  message: AssistantMessage;
  deciding: ReadonlySet<string>;
  nameOf: NameOf;
  openerOf: OpenerOf;
  onPage: OpenPage;
  onDecide: Decide;
  onClaim: Claim;
  onAnswer: Given;
  onReply: (text: string) => Promise<boolean>;
  reveal: (name: string) => Promise<string>;
}) {
  const { parts, state, problem } = message;
  const running = state === 'running';
  // Only words that arrive while somebody looks appear one by one.
  const live = useRef(running);
  const blocks = blocksOf(parts);
  const isBusy =
    parts.at(-1)?.type === 'text' ||
    stepOf(message) !== undefined ||
    waitingIn(message).length > 0 ||
    parts.some((part) => (part.type === 'action' || part.type === 'compaction') && part.state === 'running');
  const secrets = running ? [] : secretsIn(parts.map((part) => (part.type === 'text' ? part.text : '')).join('\n'));
  return (
    <article part="chat.answer" aria-label="Answer" aria-busy={running}>
      {blocks.map((block, index) =>
        'looks' in block ? (
          // biome-ignore lint/suspicious/noArrayIndexKey: Parts are only ever added at the end.
          <Looks key={index} looks={block.looks} parts={parts} busy={running && index === blocks.length - 1} nameOf={nameOf} onPage={onPage} />
        ) : block.type === 'action' && wasRepeated(block, parts) ? (
          <p key={block.id} part="chat.note" className="ask-note">
            {block.title}: this did not work the first time
          </p>
        ) : block.type === 'action' || block.type === 'request' ? (
          <Decision
            key={block.id}
            part={block}
            pending={deciding.has(block.id)}
            onDecide={onDecide}
            onClaim={onClaim}
            onAnswer={onAnswer}
            onOpen={
              block.type === 'action' &&
              !running &&
              !block.server &&
              block.state === 'done' &&
              block.approval?.tool === 'install_app' &&
              block.subject?.app
                ? openerOf(block.subject.app)
                : undefined
            }
          />
        ) : block.type === 'steps' ? (
          // biome-ignore lint/suspicious/noArrayIndexKey: Parts are only ever added at the end.
          <Plan key={index} {...block} />
        ) : block.type === 'compaction' ? (
          // biome-ignore lint/suspicious/noArrayIndexKey: Parts are only ever added at the end.
          <Compaction key={index} {...block} />
        ) : block.type === 'view' ? (
          <AskView key={block.id} view={block} onReply={onReply} />
        ) : block.type === 'draft' ? (
          <AssistantDraft
            key={`${block.kind}:${block.id}`}
            draft={block}
            hasReview={parts.some(
              (one) => one.type === 'action' && one.approval?.tool === 'approve_widget' && one.appearance?.digest === block.digest,
            )}
          />
        ) : block.text ? (
          // biome-ignore lint/suspicious/noArrayIndexKey: Parts are only ever added at the end.
          <LateMarkdown key={index} className="ask-text" content={withoutSecrets(block.text)} isPassive hasWords={live.current} />
        ) : null,
      )}
      {secrets.map((name) => (
        <Secret key={name} name={name} reveal={reveal} />
      ))}
      {running && !isBusy ? <Thinking /> : null}
      {state === 'stopped' && !problem ? (
        <p part="chat.note" className="ask-note">
          Stopped
        </p>
      ) : null}
      {problem ? (
        <p part="chat.note" className="ask-note" role="alert">
          <IconAlertTriangle size={18} aria-hidden="true" />
          {problem}
        </p>
      ) : null}
    </article>
  );
}

/** An error that was handed over with one press keeps its raw text folded. */
function Asked({ text }: { text: string }) {
  const handed = readErrorQuestion(text);
  return handed ? <ErrorDetails {...handed} /> : text;
}

/** A question that waited goes to its place in the conversation once it was read, and the ones behind it close up. */
function useJoining(messages: readonly AssistantMessage[], queued: readonly AssistantQueued[]) {
  const chat = useRef<HTMLDivElement>(null);
  const before = useRef({ known: new Set<string>(), waiting: new Map<string, { text: string; top: number }>() });
  useLayoutEffect(() => {
    const { known, waiting } = before.current;
    const bubbles = [...(chat.current?.querySelectorAll<HTMLElement>('[data-id]') ?? [])];
    const place = (id: string) => bubbles.find(({ dataset }) => dataset.id === id);
    const move = (id: string, top: number, kind: 'joins' | 'follows') => {
      const bubble = place(id);
      if (!bubble) return;
      const row = bubble.nextElementSibling;
      for (const one of kind === 'follows' && row instanceof HTMLElement ? [bubble, row] : [bubble]) {
        one.style.setProperty('--ask-from', `${top - bubble.offsetTop}px`);
        one.dataset.moves = kind;
      }
    };
    const fresh = messages.filter(({ id, role }) => role === 'person' && !known.has(id));
    let joined = false;
    for (const [id, { text, top }] of waiting) {
      if (queued.some((one) => one.id === id)) continue;
      const at = fresh.findIndex(({ parts }) => parts.some((part) => part.type === 'text' && part.text === text));
      const [read] = at < 0 ? [] : fresh.splice(at, 1);
      if (!read) continue;
      move(read.id, top, 'joins');
      joined = true;
    }
    if (joined) for (const { id } of queued) move(id, waiting.get(id)?.top ?? place(id)?.offsetTop ?? 0, 'follows');
    before.current = {
      known: new Set(messages.map(({ id }) => id)),
      waiting: new Map(queued.map(({ id, text }) => [id, { text, top: place(id)?.offsetTop ?? 0 }])),
    };
  }, [messages, queued]);
  return chat;
}

export function AskChat({
  messages,
  queued,
  sent,
  from,
  running,
  deciding,
  problem,
  nameOf,
  openerOf,
  onPage,
  onDecide,
  onClaim,
  onAnswer,
  onSend,
  onSteer,
  onReply,
  onTakeBack,
  reveal,
}: {
  messages: readonly AssistantMessage[];
  /** Questions that wait for the end of the answer. */
  queued: readonly AssistantQueued[];
  running: boolean;
  /** Questions from this place on were just asked, so they come out of the bar. */
  from: number;
  /** A question on its way to the server. */
  sent?: string;
  deciding: ReadonlySet<string>;
  problem?: string;
  nameOf: NameOf;
  openerOf: OpenerOf;
  onPage: OpenPage;
  onDecide: Decide;
  onClaim: Claim;
  onAnswer: Given;
  onSend: (message: AssistantQueued) => void;
  /** Missing while the answer that is being written takes nothing in. */
  onSteer?: (message: AssistantQueued) => void;
  /** A button in something the assistant drew says this. */
  onReply: (text: string) => Promise<boolean>;
  onTakeBack: (message: AssistantQueued) => void;
  reveal: (name: string) => Promise<string>;
}) {
  const chat = useJoining(messages, queued);
  return (
    <div ref={chat} part="chat" className="ask-chat" role="log" aria-label="Conversation">
      {/* The place in the conversation is the key, so a question stays the same element when the server answers. */}
      {[...messages, ...queued, ...(sent ? [sent] : [])].map((message, index) => {
        if (typeof message !== 'string' && 'role' in message && message.role === 'assistant')
          return (
            <Answer
              key={message.id}
              message={message}
              deciding={deciding}
              nameOf={nameOf}
              openerOf={openerOf}
              onPage={onPage}
              onDecide={onDecide}
              onClaim={onClaim}
              onAnswer={onAnswer}
              onReply={onReply}
              reveal={reveal}
            />
          );
        const waits = typeof message !== 'string' && 'text' in message ? message : undefined;
        const isHeld = waits || (typeof message === 'string' && messages.at(-1)?.state === 'running');
        return (
          // biome-ignore lint/suspicious/noArrayIndexKey: Messages are only ever added at the end.
          <Fragment key={`message-${index}`}>
            <div
              part="chat.question"
              className="ask-question"
              data-id={typeof message === 'string' ? undefined : message.id}
              data-new={index >= from || undefined}
              data-waits={isHeld ? '' : undefined}
            >
              <Asked
                text={
                  typeof message === 'string'
                    ? message
                    : 'role' in message
                      ? message.parts.map((part) => (part.type === 'text' ? part.text : '')).join('')
                      : message.text
                }
              />
            </div>
            {waits ? (
              <Waiting message={waits} runs={running} pending={deciding.has(waits.id)} onSend={onSend} onSteer={onSteer} onTakeBack={onTakeBack} />
            ) : null}
          </Fragment>
        );
      })}
      {problem ? (
        <p part="chat.note" className="ask-note" role="alert">
          <IconAlertTriangle size={18} aria-hidden="true" />
          {problem}
        </p>
      ) : null}
    </div>
  );
}
