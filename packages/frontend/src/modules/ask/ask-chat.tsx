import { sureInAnyTheme } from '../themes/loader/plain-question';
import { accessRows } from './access-rows';
import { RootCommands } from '../assistant/root-commands';
import {
  IconActivity,
  IconAlertTriangle,
  IconArrowNarrowRight,
  IconApps,
  IconArchive,
  IconCheck,
  IconChevronDown,
  IconDatabase,
  IconDownload,
  IconFileText,
  IconFolder,
  IconLink,
  IconListCheck,
  IconPalette,
  IconServer,
  IconShoppingBag,
  type Icon,
} from '@tabler/icons-react';
import type {
  AssistantAction,
  AssistantApproval,
  AssistantLook,
  AssistantMessage,
  AssistantPage,
  AssistantPart,
  AssistantQueued,
  AssistantRequest,
} from '@runtipi/common/schemas/assistant';
import { Fragment, memo, type ReactNode, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { AppLogo } from '@/components/app-logo/app-logo';
import { prefersReducedMotion } from '@/desktop/motion-setting';
import { ErrorDetails } from '@/components/error-details/error-details';
import { readErrorQuestion } from '@/components/error-details/error-question';
import { useUnfold } from '@/components/error-details/use-unfold';
import { Grow } from '@/components/ui/Grow/Grow';
import { LateMarkdown } from '@/components/markdown/late-markdown';
import { AppearanceReview, AssistantDraft } from '../assistant/assistant-draft';
import { currentStep, Looks, Now } from './ask-activity';
import { Plan, Request, Secret, secretsIn, withoutSecrets, type RequestAnswer } from './ask-agent';
import { Compaction, Waiting } from './ask-context';
import { AskSpinner } from './ask-doing';
import { Download, SentFiles } from './ask-files';
import { ApprovalPreview, hasPreview } from './ask-preview';
import { AskView } from './ask-view';
import { Written } from './views/pieces';
import './ask-conversation.css';
import { waitingIn } from './ask-waiting';
import type { PickedFile } from './use-ask-files';
import { type NameOf, phaseWords, type Seen, wasRepeated, wentWrong, withoutEmoji } from './ask-words';

export type { NameOf };

type OpenerOf = (app: string) => (() => void) | undefined;
type OpenPage = (page: AssistantPage) => void;
type Decide = (action: AssistantAction, confirm: boolean, always?: boolean) => void;
type Given = (request: AssistantRequest, answer: RequestAnswer) => Promise<void>;
/** Says no when another window is applying the same review, or it is over. */
type Claim = (action: AssistantAction) => Promise<void>;

const glyphs: [RegExp, Icon][] = [
  [/download/, IconDownload],
  [/file/, IconFolder],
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

const verbs: Record<string, string> = {
  install_app: 'Install',
  update_app: 'Update',
  uninstall_app: 'Uninstall',
  reset_app: 'Reset',
  restore_app_backup: 'Restore',
  run_on_server: 'Run',
  run_in_app: 'Run',
};

/** How it goes or went, at the end of the first line of the card. */
function Outcome({ action: { state, progress } }: { action: AssistantAction }) {
  if (state === 'waiting') return null;
  const phase = progress?.phase ?? '';
  const words =
    state === 'running'
      ? progress?.status === 'queued'
        ? 'Waiting'
        : phase
          ? phaseWords(phase)
          : 'Working'
      : { done: 'Done', declined: 'Declined', failed: 'Failed', expired: 'Too old', unsure: 'Not sure' }[state];
  return (
    <output className="ask-outcome" data-state={state}>
      {state === 'running' ? (
        <AskSpinner size={18} />
      ) : state === 'done' ? (
        <IconCheck size={18} stroke={2.8} aria-hidden="true" />
      ) : state === 'declined' || state === 'expired' ? null : (
        <IconAlertTriangle size={18} aria-hidden="true" />
      )}
      <span key={words}>{words}</span>
    </output>
  );
}

const deletes = ['uninstall_app', 'reset_app', 'delete_app_backup', 'remove_docker_app'];
/** Every warning of Orbis, the usual ones in fewer words. */
const effectWords = ({ tool, effects: { restart, warnings } }: AssistantApproval) =>
  warnings.map((warning) => {
    const away = restart ? /^(.+) is not available for a moment\.$/.exec(warning)?.[1] : undefined;
    if (away) return `Restarts ${away}.`;
    if (warning === 'Data will be deleted or replaced.') return deletes.includes(tool) ? 'Deletes data.' : 'Deletes or replaces data.';
    if (warning === 'Orbis cannot undo this automatically.') return 'Cannot be undone.';
    return warning.replace(/\.?$/, '.');
  });

/** What to do about an end that needs somebody. */
const adviceOf = ({ state, subject }: AssistantAction) =>
  state === 'unsure'
    ? `Orbis cannot tell how this ended. Check ${subject?.name ?? 'it'} before you try again.`
    : state === 'expired'
      ? 'Nothing was changed. Ask for it again.'
      : undefined;

/** What a row counts, folded away under its sentence. */
function Counted({ text, names }: { text: string; names: string[] }) {
  const { open, press } = useUnfold();
  const last = text.lastIndexOf(' ') + 1;
  return (
    <button {...press} className="ask-counted">
      <span className="ask-counted-text">
        {text.slice(0, last)}
        <span className="ask-counted-last">
          {text.slice(last)}
          <IconChevronDown size={14} stroke={2.6} aria-hidden="true" />
        </span>
      </span>
      {open ? <span className="ask-counted-names">{names.join('\n')}</span> : null}
    </button>
  );
}

function Changes({ changes, children }: { changes: AssistantApproval['changes']; children?: ReactNode }) {
  return (
    <dl part="facts chat.permission.facts" className="ask-diff" data-plain={changes.every(({ before }) => before === null) || undefined}>
      {changes.map(({ label, before, after, names }) => {
        const value = names?.length ? <Counted text={after} names={names} /> : <Written value={after || 'Empty'} />;
        return (
          <div key={label}>
            <dt part="facts.name">{label}</dt>
            {before === null ? null : (
              <>
                <dd part="facts.value" data-side="before">
                  <del>
                    <Written value={before || 'Empty'} />
                  </del>
                </dd>
                <dd data-side="to">
                  <IconArrowNarrowRight size={18} aria-hidden="true" />
                  <span className="visually-hidden"> to </span>
                </dd>
              </>
            )}
            <dd part="facts.value" data-side="after">
              {before === null ? value : <ins>{value}</ins>}
            </dd>
          </div>
        );
      })}
      {children}
    </dl>
  );
}

/** What was asked fades while the card folds, instead of leaving an empty card behind at once. */
function useFold(asks: boolean) {
  const [fold, setFold] = useState<'open' | 'leaves' | 'gone'>(asks ? 'open' : 'gone');
  if (asks && fold !== 'open') setFold('open');
  if (!asks && fold === 'open') setFold(prefersReducedMotion() || document.documentElement.dataset.orbisTheme ? 'gone' : 'leaves');
  useEffect(() => {
    if (fold !== 'leaves') return;
    const timer = window.setTimeout(() => setFold('gone'), 200);
    return () => window.clearTimeout(timer);
  }, [fold]);
  return fold;
}

/** Facts from Orbis about one change, and the two answers. Nothing in here was written by the AI except the title. */
function Permission({
  action,
  isBare,
  isNew,
  pending,
  onDecide,
  onClaim,
  onOpen,
}: {
  action: AssistantAction;
  isBare?: boolean;
  isNew?: boolean;
  pending: boolean;
  onDecide: Decide;
  onClaim: Claim;
  onOpen?: () => void;
}) {
  const { title, subject, details, approval, state } = action;
  const [first] = useState(isNew ? undefined : state);
  const heading = action.server && !title.startsWith(`On ${action.server.name} · `) ? `On ${action.server.name} · ${title}` : title;
  const target = approval?.target;
  const app = subject?.app;
  const Glyph = glyphOf(`${approval?.tool ?? ''} ${target?.kind ?? ''}`);
  const [always, setAlways] = useState(false);
  const access = approval ? accessRows(approval.access) : [];
  const effects = approval?.effects.warnings ?? [];
  const isGrave = approval && (approval.effects.dataLoss || approval.effects.irreversible || !approval.access.complete || action.rootCommand);
  const effect =
    approval && effects.length ? (
      <p part="chat.permission.facts" className="ask-effect" data-grave={isGrave || undefined}>
        {isGrave ? <IconAlertTriangle size={18} aria-hidden="true" /> : null}
        <span>{effectWords(approval).join(' ')}</span>
      </p>
    ) : null;
  const advice = action.reviewing ? undefined : adviceOf(action);
  const [shown, setShown] = useState(false);
  const id = useId();
  const fold = useFold(state === 'waiting' && !action.reviewing);
  const open = state === 'waiting' || action.reviewing;
  const isSeen = open || fold === 'leaves';
  const isDrawn = hasPreview(approval?.look);
  const verb = isDrawn ? 'Apply' : (verbs[approval?.tool ?? ''] ?? 'Allow');
  const no = isDrawn ? 'Cancel' : 'Decline';
  const changes = approval?.tool === 'run_on_server' ? [] : (approval?.changes.filter(({ drawn }) => !isDrawn || !drawn) ?? []);
  const made = !open && (state === 'done' || state === 'unsure') && approval?.tool !== 'run_on_server' ? (approval?.changes ?? []) : [];
  const rows = isDrawn || changes.length ? [] : details;
  const ran = approval?.tool === 'run_on_server' && action.result && !open && state !== 'running';
  const allow = (
    <button
      part="button"
      type="button"
      data-yes=""
      disabled={pending}
      aria-label={`${verb}: ${heading}`}
      onClick={async () => {
        const isSerious = action.isSerious || action.destructive || Boolean(action.code);
        const facts = (changes.length ? changes.map(({ label, after }) => ({ label, value: after || 'Empty' })) : details).slice(0, 12);
        if (isSerious && !(await sureInAnyTheme({ title: heading, facts, code: action.code, warnings: effects, yes: verb }))) return;
        onDecide(action, true, always);
      }}
    >
      {verb}
    </button>
  );
  return (
    <section
      part={isBare ? undefined : 'chat.permission'}
      className="ask-permission"
      data-preview={isDrawn || undefined}
      data-asks={open || undefined}
      data-ended={state !== first && (state === 'done' || state === 'failed') ? state : undefined}
      aria-label={heading}
    >
      <Grow step="" className="ask-permission-grow">
        <div className="ask-permission-top">
          <span className="ask-icon">{app ? <AppLogo urn={app} size={36} alt="" /> : <Glyph size={20} aria-hidden="true" />}</span>
          <b part="chat.permission.title">{heading}</b>
          <Outcome action={action} />
          {made.length ? (
            <button
              type="button"
              className="ask-made"
              aria-label={`What changed: ${heading}`}
              aria-expanded={shown}
              aria-controls={shown ? id : undefined}
              onClick={() => setShown(!shown)}
            >
              <IconChevronDown size={14} stroke={2.6} aria-hidden="true" />
            </button>
          ) : null}
        </div>
        {approval?.look && isDrawn ? <ApprovalPreview look={approval.look} state={state} /> : null}
        {made.length && shown ? (
          <div id={id} className="ask-made-rows">
            <Changes changes={made} />
          </div>
        ) : null}
        <div
          className="ask-permission-rest"
          data-leaves={fold === 'leaves' || undefined}
          aria-hidden={fold === 'leaves' || undefined}
          inert={fold === 'leaves'}
        >
          {isSeen && (changes.length > 0 || access.length > 0 || rows.length > 0) ? (
            <Changes changes={changes}>
              {rows.map(({ label, value }, index) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: The rows of a suggestion never change, and two can have the same label.
                <div key={index}>
                  <dt part="facts.name">{label}</dt>
                  <dd part="facts.value" data-side="after" tabIndex={value.length > 400 ? 0 : undefined}>
                    {value}
                  </dd>
                </div>
              ))}
              {access.length ? (
                <div data-wide="">
                  <dt part="facts.name">Can use</dt>
                  <dd part="facts.value" data-side="after" className="ask-access">
                    {access.map(({ text, names, warning }) =>
                      warning ? (
                        <strong key={text}>{text}</strong>
                      ) : names.length ? (
                        <Counted key={text} text={text} names={names} />
                      ) : (
                        <span key={text}>{text}</span>
                      ),
                    )}
                  </dd>
                </div>
              ) : null}
            </Changes>
          ) : null}
          {isSeen && action.code ? (
            // biome-ignore lint/a11y/noNoninteractiveTabindex: Long commands need keyboard scrolling.
            <pre part="code" className="ask-code" tabIndex={0}>
              {action.code}
            </pre>
          ) : null}
          {isSeen && (action.reviewing || action.similar) ? effect : null}
          {action.reviewing ? (
            <AppearanceReview action={action} pending={pending} onClaim={() => onClaim(action)} onDone={(confirm) => onDecide(action, confirm)} />
          ) : isSeen ? (
            <div part="chat.permission.actions" className="ask-answers">
              {action.similar ? (
                <label>
                  <input
                    part="checkbox"
                    type="checkbox"
                    checked={always}
                    disabled={pending || !open}
                    onChange={(event) => setAlways(event.target.checked)}
                  />
                  Always allow {action.similar} here
                </label>
              ) : (
                effect
              )}
              <button
                part="button"
                type="button"
                disabled={pending || !open}
                aria-label={`${no}: ${heading}`}
                onClick={() => onDecide(action, false)}
              >
                {no}
              </button>
              {action.rootCommand && !action.server ? <RootCommands>{allow}</RootCommands> : allow}
            </div>
          ) : null}
        </div>
        {ran ? <Looks looks={[action]} isOpen={wentWrong(state)} /> : null}
        {action.result && !ran && (state === 'failed' || state === 'unsure') && !action.reviewing ? (
          <div className="ask-reason">
            <ErrorDetails error={action.result} />
          </div>
        ) : null}
        {advice ? <p className="ask-advice">{advice}</p> : null}
        {onOpen ? (
          <div part="chat.permission.actions" className="ask-answers">
            <button part="button" type="button" data-yes="" aria-label={`Open ${subject?.name}`} onClick={onOpen}>
              Open
            </button>
          </div>
        ) : null}
      </Grow>
    </section>
  );
}

export type DecisionProps = {
  part: AssistantAction | AssistantRequest;
  /** Something around it is the card already. */
  isBare?: boolean;
  /** It came while somebody was looking. */
  isNew?: boolean;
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
export function Decision({ part, isBare, isNew, pending, onDecide, onClaim, onAnswer, onOpen, onLater }: DecisionProps) {
  return part.type === 'action' ? (
    <Permission action={part} isBare={isBare} isNew={isNew} pending={pending} onDecide={onDecide} onClaim={onClaim} onOpen={onOpen} />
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

/** An answer that is over is not drawn again while the next one is written. */
const Answer = memo(function Answer({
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
  /** What nameOf and openerOf answer, so that a new answer draws the answer again. */
  names: string;
}) {
  const { parts, state, problem } = message;
  const running = state === 'running';
  // Only words that arrive while somebody looks appear one by one.
  const live = useRef(running);
  const [known] = useState(() => new Set(parts.map((part) => ('id' in part ? part.id : ''))));
  const blocks = blocksOf(parts);
  const isElsewhere =
    parts.at(-1)?.type === 'text' ||
    parts.at(-1)?.type === 'view' ||
    stepOf(message) !== undefined ||
    waitingIn(message).length > 0 ||
    parts.some(
      (part) =>
        ((part.type === 'compaction' || part.type === 'action') && part.state === 'running') || (part.type === 'download' && part.state === 'making'),
    );
  const step = waitingIn(message).length ? undefined : currentStep(message, nameOf);
  // An installation can go on after the answer that started it.
  const steps = running
    ? step || !isElsewhere
      ? [step]
      : []
    : parts
        .filter((part) => part.type === 'action' && part.isAutomatic && part.state === 'running')
        .map((part) => currentStep({ ...message, parts: [part] }, nameOf));
  const secrets = running ? [] : secretsIn(parts.map((part) => (part.type === 'text' ? part.text : '')).join('\n'));
  return (
    <article part="chat.answer" aria-label="Answer" aria-busy={running} data-live={live.current || undefined}>
      {blocks.map((block, index) =>
        'looks' in block ? (
          // biome-ignore lint/suspicious/noArrayIndexKey: Parts are only ever added at the end.
          <Looks key={index} looks={block.looks} parts={parts} nameOf={nameOf} onPage={onPage} />
        ) : block.type === 'action' && wasRepeated(block, parts) ? (
          <p key={block.id} part="chat.note" className="ask-note">
            {block.title}: this did not work the first time
          </p>
        ) : block.type === 'action' || block.type === 'request' ? (
          <Decision
            key={block.id}
            part={block}
            isNew={!known.has(block.id)}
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
          <Plan key={index} {...block} isOver={!running} />
        ) : block.type === 'compaction' ? (
          // biome-ignore lint/suspicious/noArrayIndexKey: Parts are only ever added at the end.
          <Compaction key={index} {...block} />
        ) : block.type === 'view' ? (
          <AskView key={block.id} view={block} onReply={onReply} />
        ) : block.type === 'download' ? (
          <Download key={block.id} part={block} />
        ) : block.type === 'upload' ? null : block.type === 'draft' ? (
          <AssistantDraft
            key={`${block.kind}:${block.id}`}
            draft={block}
            hasReview={parts.some(
              (one) => one.type === 'action' && one.approval?.tool === 'approve_widget' && one.appearance?.digest === block.digest,
            )}
          />
        ) : block.text ? (
          // biome-ignore lint/suspicious/noArrayIndexKey: Parts are only ever added at the end.
          <LateMarkdown key={index} className="ask-text" content={withoutEmoji(withoutSecrets(block.text))} isPassive hasWords={live.current} />
        ) : null,
      )}
      {secrets.map((name) => (
        <Secret key={name} name={name} reveal={reveal} />
      ))}
      {steps.map((step, index) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: The line stays the same element when the answer ends.
        <Now key={index} step={step} />
      ))}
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
});

function Handed({ summary, error }: { summary: string; error: string }) {
  const { open, press } = useUnfold();
  return (
    <button {...press} className="ask-handed">
      <span>
        <IconAlertTriangle size={18} aria-hidden="true" />
        <b>{summary}</b>
        <IconChevronDown size={14} stroke={2.6} aria-hidden="true" />
      </span>
      {open ? <code>{error}</code> : null}
    </button>
  );
}

/** An error that was handed over with one press keeps its raw text folded. */
function Asked({ text }: { text: string }) {
  const handed = readErrorQuestion(text);
  return handed ? <Handed {...handed} /> : text;
}

/** A question on its way to the server. */
export type SentQuestion = { text: string; files: readonly PickedFile[] };
const isKept = (message: AssistantMessage | AssistantQueued | SentQuestion): message is AssistantMessage | AssistantQueued => 'id' in message;
const wordsIn = (message: AssistantMessage | AssistantQueued | SentQuestion) =>
  'role' in message ? message.parts.map((part) => (part.type === 'text' ? part.text : '')).join('') : message.text;
const filesIn = (message: AssistantMessage | AssistantQueued | SentQuestion) =>
  'role' in message ? message.parts.filter((part) => part.type === 'upload') : (message.files ?? []);
const isHanded = (message: AssistantMessage | AssistantQueued | SentQuestion) =>
  'role' in message && message.parts.some((part) => part.type === 'text' && readErrorQuestion(part.text) !== undefined);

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
  names = '',
}: {
  messages: readonly AssistantMessage[];
  /** Questions that wait for the end of the answer. */
  queued: readonly AssistantQueued[];
  running: boolean;
  /** Questions from this place on were just asked, so they come out of the bar. */
  from: number;
  sent?: SentQuestion;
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
  /** Changes whenever what nameOf and openerOf answer may change. */
  names?: string;
}) {
  const chat = useJoining(messages, queued);
  const latest = useRef({ nameOf, openerOf, onPage, onDecide, onClaim, onAnswer, onReply, reveal });
  latest.current = { nameOf, openerOf, onPage, onDecide, onClaim, onAnswer, onReply, reveal };
  const calls = useMemo(
    () => ({
      nameOf: (app: string) => latest.current.nameOf(app),
      openerOf: (app: string) => latest.current.openerOf(app),
      onPage: (page: AssistantPage) => latest.current.onPage(page),
      onDecide: (action: AssistantAction, confirm: boolean, always?: boolean) => latest.current.onDecide(action, confirm, always),
      onClaim: (action: AssistantAction) => latest.current.onClaim(action),
      onAnswer: (request: AssistantRequest, answer: RequestAnswer) => latest.current.onAnswer(request, answer),
      onReply: (text: string) => latest.current.onReply(text),
      reveal: (name: string) => latest.current.reveal(name),
    }),
    [],
  );
  return (
    <div ref={chat} part="chat" className="ask-chat" role="log" aria-label="Conversation">
      {/* The place in the conversation is the key, so a question stays the same element when the server answers. */}
      {[...messages, ...queued, ...(sent ? [sent] : [])].map((message, index) => {
        if ('role' in message && message.role === 'assistant')
          return <Answer key={message.id} message={message} deciding={deciding} names={names} {...calls} />;
        const waits = isKept(message) && !('role' in message) ? message : undefined;
        const isHeld = Boolean(waits) || (!isKept(message) && messages.at(-1)?.state === 'running');
        const words = wordsIn(message);
        return (
          // biome-ignore lint/suspicious/noArrayIndexKey: Messages are only ever added at the end.
          <Fragment key={`message-${index}`}>
            <SentFiles files={filesIn(message)} waits={isHeld} />
            {words ? (
              <div
                part="chat.question"
                className="ask-question"
                data-error={isHanded(message) || undefined}
                data-id={isKept(message) ? message.id : undefined}
                data-new={index >= from || undefined}
                data-waits={isHeld ? '' : undefined}
              >
                <Asked text={words} />
              </div>
            ) : null}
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
