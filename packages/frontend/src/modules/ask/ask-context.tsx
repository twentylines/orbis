import { IconAlertTriangle, IconChevronDown, IconFold, IconX } from '@tabler/icons-react';
import type { AssistantCompaction, AssistantContext, AssistantQueued } from '@runtipi/common/schemas/assistant';
import { useEffect, useId, useState } from 'react';
import { Markdown } from '@/components/markdown/markdown';
import { withoutSecrets } from './ask-agent';
import { AskSpinner } from './ask-doing';

const tokens = (count: number) =>
  count < 1000
    ? String(Math.round(count))
    : count < 999_500
      ? `${Math.round(count / 1000)}k`
      : `${(count / 1_000_000).toFixed(1).replace('.0', '')}M`;
const shareOf = ({ used, size }: AssistantContext) => Math.min(1, size > 0 ? used / size : 0);
export const contextShare = (context: AssistantContext) => `${Math.round(shareOf(context) * 100)}%`;
export const contextWords = (context: AssistantContext) => `${context.isEstimate ? '~' : ''}${tokens(context.used)} of ${tokens(context.size)}`;

/** How full the context window is. A press unfolds the numbers and the button beside it. */
export function AskContext({
  context,
  open,
  busy,
  onOpen,
  onCompact,
}: {
  context: AssistantContext;
  open: boolean;
  /** An answer is being written, so nothing can be summarised now. */
  busy: boolean;
  onOpen: (open: boolean) => void;
  onCompact: () => void;
}) {
  return (
    <span className="ask-context" data-open={open || undefined}>
      <button
        type="button"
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
      <span className="ask-context-more" inert={!open}>
        <span>
          <span>{contextWords(context)}</span>
          <small>{contextShare(context)}</small>
          <button type="button" disabled={busy} onMouseDown={(event) => event.preventDefault()} onClick={onCompact}>
            Compact
          </button>
        </span>
      </span>
    </span>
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
