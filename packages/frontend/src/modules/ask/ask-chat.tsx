import {
  IconActivity,
  IconAlertTriangle,
  IconApps,
  IconArchive,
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
import type { AssistantAction, AssistantLook, AssistantMessage, AssistantPart } from '@runtipi/common/schemas/assistant';
import { useEffect, useId, useRef, useState } from 'react';
import { AppLogo } from '@/components/app-logo/app-logo';
import { Markdown } from '@/components/markdown/markdown';
import { AppearanceReview, AssistantDraft } from '../assistant/assistant-draft';
import { AskSpinner } from './ask-doing';

export type NameOf = (app: string) => string | undefined;
type Decide = (action: AssistantAction, confirm: boolean) => void;

const glyphs: [RegExp, Icon][] = [
  [/log/, IconFileText],
  [/backup|back_up|restore/, IconArchive],
  [/update/, IconDownload],
  [/theme|widget/, IconPalette],
  [/store|search_apps|install/, IconShoppingBag],
  [/task/, IconListCheck],
  [/link/, IconLink],
  [/disk|storage|drive/, IconDatabase],
  [/server/, IconServer],
  [/read|monitor|history|reading/, IconActivity],
];
const glyphOf = (words: string) => glyphs.find(([about]) => about.test(words))?.[1] ?? IconApps;

/** What was looked at, as small tiles. A press shows what was read there. */
function Looks({ looks, busy, nameOf }: { looks: readonly AssistantLook[]; busy: boolean; nameOf: NameOf }) {
  const [shown, setShown] = useState<number>();
  const id = useId();
  const read = shown === undefined ? undefined : looks[shown]?.read;
  return (
    <div className="ask-looks">
      <div>
        {looks.map(({ title, tool = '', subject, read: text }, index) => {
          const reading = busy && index === looks.length - 1;
          const about = subject && ((subject.app && nameOf(subject.app)) ?? subject.name);
          const name = about ? (/log/i.test(title) ? `${about} log` : about) : title;
          const Glyph = glyphOf(`${tool} ${title}`.toLowerCase());
          return (
            <button
              part="chat.source"
              // biome-ignore lint/suspicious/noArrayIndexKey: Tiles are only ever added at the end.
              key={index}
              type="button"
              disabled={!text}
              aria-busy={reading || undefined}
              aria-expanded={text ? shown === index : undefined}
              aria-controls={text ? id : undefined}
              aria-label={reading ? `Reading ${name}` : subject ? `${name}, ${title}` : name}
              onClick={() => setShown(shown === index ? undefined : index)}
            >
              {reading ? (
                <AskSpinner size={18} />
              ) : subject?.app ? (
                <AppLogo urn={subject.app} size={20} alt="" />
              ) : (
                <Glyph size={18} aria-hidden="true" />
              )}
              {name}
            </button>
          );
        })}
      </div>
      {read ? (
        // biome-ignore lint/a11y/noNoninteractiveTabindex: Long readings need keyboard scrolling.
        <section part="chat.reading" id={id} tabIndex={0} aria-label="What was read">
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
const phaseWords = (phase: string) => {
  const plain = phase.replaceAll('_', ' ');
  return plain.charAt(0).toUpperCase() + plain.slice(1);
};

/** The steps Orbis reported so far. The last one is still going on. */
function Steps({ action }: { action: AssistantAction }) {
  const { state, progress, result } = action;
  const phase = progress?.phase ?? '';
  const [passed, setPassed] = useState<string[]>([]);
  useEffect(() => {
    if (phase) setPassed((before) => (before.at(-1) === phase ? before : [...before, phase]));
  }, [phase]);
  const running = state === 'running';
  const steps = running ? passed.slice(0, -1) : state === 'done' ? passed : [];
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
      {result && (state === 'failed' || state === 'unsure') ? <span data-said="">{result}</span> : null}
    </output>
  );
}

/** Facts from Orbis about one change, and the two answers. Nothing in here was written by the AI except the title. */
function Permission({ action, pending, onDecide }: { action: AssistantAction; pending: boolean; onDecide: Decide }) {
  const { title, subject, details, approval, state } = action;
  const target = approval?.target;
  const app = subject?.app;
  const Glyph = glyphOf(`${approval?.tool ?? ''} ${target?.kind ?? ''}`);
  const access = approval ? [...approval.access.network, ...approval.access.folders, ...approval.access.addresses] : [];
  const effects = approval?.effects.warnings ?? [];
  const open = state === 'waiting' || action.reviewing;
  return (
    <section part="chat.permission" className="ask-permission" aria-label={title}>
      <div className="ask-permission-top">
        <span className="ask-icon">{app ? <AppLogo urn={app} size={32} alt="" /> : <Glyph size={20} aria-hidden="true" />}</span>
        <b part="chat.permission.title">{title}</b>
      </div>
      {open ? (
        <dl part="facts chat.permission.facts">
          {approval?.changes.length
            ? approval.changes.map(({ label, before, after }) => (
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
      {action.reviewing ? (
        <AppearanceReview action={action} pending={pending} onDone={(confirm) => onDecide(action, confirm)} />
      ) : state === 'waiting' ? (
        <div part="chat.permission.actions" className="ask-answers">
          <button part="button" type="button" data-yes="" disabled={pending} aria-label={`Allow: ${title}`} onClick={() => onDecide(action, true)}>
            Allow
          </button>
          <button part="button" type="button" disabled={pending} aria-label={`Decline: ${title}`} onClick={() => onDecide(action, false)}>
            Decline
          </button>
        </div>
      ) : (
        <Steps action={action} />
      )}
    </section>
  );
}

type Block = { looks: AssistantLook[] } | Exclude<AssistantPart, AssistantLook>;
const blocksOf = (parts: readonly AssistantPart[]) =>
  parts.reduce<Block[]>((blocks, part) => {
    const last = blocks.at(-1);
    if (part.type !== 'tool') blocks.push(part);
    else if (last && 'looks' in last) last.looks.push(part);
    else blocks.push({ looks: [part] });
    return blocks;
  }, []);

function Answer({
  message,
  deciding,
  nameOf,
  onDecide,
}: {
  message: AssistantMessage;
  deciding: ReadonlySet<string>;
  nameOf: NameOf;
  onDecide: Decide;
}) {
  const { parts, state, problem } = message;
  const running = state === 'running';
  // Only words that arrive while somebody looks appear one by one.
  const live = useRef(running);
  const blocks = blocksOf(parts);
  return (
    <article part="chat.answer" aria-label="Answer" aria-busy={running}>
      {blocks.map((block, index) =>
        'looks' in block ? (
          // biome-ignore lint/suspicious/noArrayIndexKey: Parts are only ever added at the end.
          <Looks key={index} looks={block.looks} busy={running && index === blocks.length - 1} nameOf={nameOf} />
        ) : block.type === 'action' ? (
          <Permission key={block.id} action={block} pending={deciding.has(block.id)} onDecide={onDecide} />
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
          <Markdown key={index} className="ask-text" content={block.text} isPassive hasWords={live.current} />
        ) : null,
      )}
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

export function AskChat({
  messages,
  sent,
  from,
  deciding,
  problem,
  nameOf,
  onDecide,
}: {
  messages: readonly AssistantMessage[];
  /** Questions from this place on were just asked, so they fall out of the bar. */
  from: number;
  /** A question on its way to the server. */
  sent?: string;
  deciding: ReadonlySet<string>;
  problem?: string;
  nameOf: NameOf;
  onDecide: Decide;
}) {
  return (
    <div part="chat" className="ask-chat" role="log" aria-label="Conversation">
      {/* The place in the conversation is the key, so a question stays the same element when the server answers. */}
      {[...messages, ...(sent ? [sent] : [])].map((message, index) =>
        typeof message === 'string' || message.role === 'person' ? (
          // biome-ignore lint/suspicious/noArrayIndexKey: Messages are only ever added at the end.
          <p part="chat.question" key={`message-${index}`} className="ask-question" data-new={index >= from || undefined}>
            {typeof message === 'string' ? message : message.parts.map((part) => (part.type === 'text' ? part.text : ''))}
          </p>
        ) : (
          <Answer key={message.id} message={message} deciding={deciding} nameOf={nameOf} onDecide={onDecide} />
        ),
      )}
      {problem ? (
        <p part="chat.note" className="ask-note" role="alert">
          <IconAlertTriangle size={18} aria-hidden="true" />
          {problem}
        </p>
      ) : null}
    </div>
  );
}
