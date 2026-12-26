import { IconAlertTriangle, IconChevronDown, IconFold, IconX } from '@tabler/icons-react';
import type { AssistantCompaction, AssistantContext, AssistantQueued } from '@runtipi/common/schemas/assistant';
import { useEffect, useId, useRef, useState, type RefObject } from 'react';
import { Markdown } from '@/components/markdown/markdown';
import { withoutSecrets } from './ask-agent';
import { AskSpinner } from './ask-doing';
import { usePour } from './ask-picker';

const tokens = (count: number) =>
  count < 1000
    ? String(Math.round(count))
    : count < 999_500
      ? `${Math.round(count / 1000)}k`
      : `${(count / 1_000_000).toFixed(1).replace('.0', '')}M`;
const shareOf = ({ used, size }: AssistantContext) => Math.min(1, size > 0 ? used / size : 0);
export const contextShare = (context: AssistantContext) => `${Math.round(shareOf(context) * 100)}%`;
export const contextWords = (context: AssistantContext) =>
  `${context.isEstimate ? 'About ' : ''}${tokens(context.used)} of ${tokens(context.size)} tokens`;
export const compactWords = 'The AI gets a short summary instead of the older messages. You still see everything.';

/** How full the context window is. It opens the box that explains it. */
export function AskContextButton({
  context,
  open,
  buttonRef,
  onOpen,
}: {
  context: AssistantContext;
  open: boolean;
  buttonRef: RefObject<HTMLButtonElement | null>;
  onOpen: (open: boolean) => void;
}) {
  return (
    <button
      ref={buttonRef}
      type="button"
      className="ask-context"
      aria-haspopup="dialog"
      aria-expanded={open}
      aria-label={`Context window: ${contextShare(context)} full`}
      onMouseDown={(event) => event.preventDefault()}
      onClick={() => onOpen(!open)}
    >
      <svg width="20" height="20" viewBox="0 0 20 20" fill="none" strokeWidth="3" aria-hidden="true">
        <circle cx="10" cy="10" r="7.5" />
        <circle cx="10" cy="10" r="7.5" pathLength="1" strokeDasharray={`${Math.max(0.02, shareOf(context))} 1`} transform="rotate(-90 10 10)" />
      </svg>
    </button>
  );
}

export function AskContextBox({
  context,
  open,
  button,
  busy,
  onCompact,
  onGone,
}: {
  context: AssistantContext;
  open: boolean;
  button: RefObject<HTMLButtonElement | null>;
  /** An answer is being written, so nothing can be summarised now. */
  busy: boolean;
  onCompact: () => void;
  onGone: () => void;
}) {
  const body = useRef<HTMLDivElement>(null);
  usePour(open, body, button, onGone);
  const { compactsAt, size } = context;
  return (
    <div className="ask-models ask-context-box" role="dialog" aria-label="Context window" data-open={open || undefined} inert={!open}>
      <div ref={body} className="ask-models-body">
        <div className="ask-context-top">
          <b>Context window</b>
          <span>{contextShare(context)}</span>
        </div>
        <div className="ask-context-bar" aria-hidden="true">
          <i style={{ width: contextShare(context) }} />
          {compactsAt < size ? <em style={{ left: `${(compactsAt / size) * 100}%` }} /> : null}
        </div>
        <p>
          {contextWords(context)}. Orbis compacts it by itself at {tokens(compactsAt)}.
        </p>
        <p>{compactWords}</p>
        <div className="ask-answers">
          <button type="button" data-yes="" disabled={busy} onClick={onCompact}>
            Compact now
          </button>
        </div>
      </div>
    </div>
  );
}

/** The line in the conversation from which on the AI only knows a summary of what is above. */
export function Compaction({ state, before, after, summary, problem }: AssistantCompaction) {
  const [open, setOpen] = useState(false);
  const id = useId();
  if (state === 'running')
    return (
      <output part="chat.note" className="ask-compaction">
        <AskSpinner size={16} />
        Compacting the conversation
      </output>
    );
  if (state === 'failed')
    return (
      <p part="chat.note" className="ask-note">
        <IconAlertTriangle size={18} aria-hidden="true" />
        The conversation could not be compacted.{problem ? ` ${problem}` : ''}
      </p>
    );
  const words = `Conversation compacted${before && after ? `, ${tokens(before)} to ${tokens(after)}` : ''}`;
  return (
    <div className="ask-compaction">
      {summary ? (
        <button type="button" part="chat.note" aria-expanded={open} aria-controls={id} onClick={() => setOpen(!open)}>
          <IconFold size={16} aria-hidden="true" />
          {words}
          <IconChevronDown size={14} stroke={2.6} aria-hidden="true" />
        </button>
      ) : (
        <span part="chat.note">
          <IconFold size={16} aria-hidden="true" />
          {words}
        </span>
      )}
      {summary && open ? (
        <section id={id} aria-label="What the AI still knows">
          <Markdown className="ask-text" content={withoutSecrets(summary)} isPassive />
        </section>
      ) : null}
    </div>
  );
}

export function Waiting({
  message,
  runs,
  pending,
  onSend,
  onTakeBack,
}: {
  message: AssistantQueued;
  /** An answer is still being written, and this goes out when it ends. */
  runs: boolean;
  pending: boolean;
  onSend: (message: AssistantQueued) => void;
  onTakeBack: (message: AssistantQueued) => void;
}) {
  // Between the end of an answer and the next question is a short moment in which nobody has to do anything.
  const [isLeft, setLeft] = useState(false);
  useEffect(() => {
    if (runs) return setLeft(false);
    const timer = window.setTimeout(() => setLeft(true), 2000);
    return () => window.clearTimeout(timer);
  }, [runs]);
  return (
    <div className="ask-waiting">
      <span part="chat.note">{isLeft ? 'Not sent yet' : 'Sent when this is done'}</span>
      {isLeft ? (
        <button part="button" type="button" disabled={pending} onClick={() => onSend(message)}>
          Send
        </button>
      ) : null}
      <button
        part="button"
        type="button"
        data-icon=""
        aria-label={`Take back: ${message.text}`}
        disabled={pending}
        onClick={() => onTakeBack(message)}
      >
        <IconX size={16} aria-hidden="true" />
      </button>
    </div>
  );
}
