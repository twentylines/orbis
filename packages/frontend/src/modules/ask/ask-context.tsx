import { IconAlertTriangle, IconChevronDown, IconFold } from '@tabler/icons-react';
import type { AssistantCompaction, AssistantContext, AssistantQueued } from '@runtipi/common/schemas/assistant';
import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { LateMarkdown } from '@/components/markdown/late-markdown';
import { prefersReducedMotion } from '@/desktop/motion-setting';
import { frameSeconds, Spring } from '@/desktop/spring';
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

/** Runs from the number before to the new one, and rests while `held`. */
function useCount(target: number, held: boolean) {
  const [value, setValue] = useState(target);
  const shown = useRef(target);
  useLayoutEffect(() => {
    if (held || shown.current === target) return;
    const start = shown.current;
    const spring = new Spring(0, 60, 15);
    spring.target = 1;
    let last = performance.now();
    let frame = requestAnimationFrame(function step(now) {
      const goes = spring.step(frameSeconds(now, last), prefersReducedMotion());
      last = now;
      shown.current = goes ? start + (target - start) * spring.value : target;
      setValue(shown.current);
      if (goes) frame = requestAnimationFrame(step);
    });
    return () => cancelAnimationFrame(frame);
  }, [target, held]);
  return value;
}

/** How full the context window is. A press unfolds the button beside it. */
export function AskContext({
  context,
  open,
  busy,
  compacting,
  onOpen,
  onCompact,
}: {
  context: AssistantContext;
  open: boolean;
  /** An answer is being written, so nothing can be summarised now. */
  busy: boolean;
  compacting: boolean;
  onOpen: (open: boolean) => void;
  onCompact: () => void;
}) {
  // The ring finishes its turn, then the number runs down, and the button only comes back once the box is closed.
  const [stage, setStage] = useState<'rest' | 'turn' | 'count'>(compacting ? 'turn' : 'rest');
  if (compacting && stage !== 'turn') setStage('turn');
  const turning = stage === 'turn';
  const used = useCount(context.used, turning);
  const now = { ...context, used };
  const close = useRef(onOpen);
  close.current = onOpen;
  useEffect(() => {
    if (compacting || stage === 'rest') return;
    if (stage === 'turn') {
      const timer = window.setTimeout(() => setStage('count'), prefersReducedMotion() ? 0 : 1000);
      return () => window.clearTimeout(timer);
    }
    const closes = window.setTimeout(() => close.current(false), 1500);
    const rests = window.setTimeout(() => setStage('rest'), 2000);
    return () => {
      window.clearTimeout(closes);
      window.clearTimeout(rests);
    };
  }, [compacting, stage]);
  return (
    <span className="ask-context" data-open={open || undefined} data-compacting={turning || undefined} data-folded={stage !== 'rest' || undefined}>
      <button
        type="button"
        aria-expanded={open}
        aria-label={`Context window: ${contextShare(context)} full`}
        onMouseDown={(event) => event.preventDefault()}
        onClick={() => onOpen(!open)}
      >
        <svg
          width="18"
          height="18"
          viewBox="1 1 18 18"
          fill="none"
          strokeWidth="3"
          aria-hidden="true"
          onAnimationIteration={() => !compacting && setStage('count')}
        >
          <circle cx="10" cy="10" r="7.5" />
          <circle
            cx="10"
            cy="10"
            r="7.5"
            pathLength="1"
            strokeDasharray={`${turning ? 0.3 : Math.max(0.02, shareOf(context))} 1`}
            transform="rotate(-90 10 10)"
          />
        </svg>
        <span>{contextWords(now)}</span>
      </button>
      <span className="ask-context-more" inert={!open}>
        <span>
          <small>{contextShare(now)}</small>
          <span className="ask-context-press" inert={stage !== 'rest'}>
            <button type="button" disabled={busy && !turning} onMouseDown={(event) => event.preventDefault()} onClick={onCompact}>
              Compact
            </button>
          </span>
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
          <LateMarkdown className="ask-text" content={withoutSecrets(summary)} waiting={withoutSecrets(summary)} isPassive />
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
  onSteer,
  onTakeBack,
}: {
  message: AssistantQueued;
  /** An answer is still being written, and this goes out when it ends. */
  runs: boolean;
  pending: boolean;
  onSend: (message: AssistantQueued) => void;
  onSteer?: (message: AssistantQueued) => void;
  onTakeBack: (message: AssistantQueued) => void;
}) {
  // Between the end of an answer and the next question is a short moment in which nobody has to do anything.
  const [isLeft, setLeft] = useState(false);
  const [isSending, setSending] = useState(false);
  const { t } = useTranslation();
  const go = isLeft ? onSend : runs ? onSteer : undefined;
  const goes = isLeft ? t('ASK_QUEUED_SEND') : t('ASK_QUEUED_STEER');
  useEffect(() => {
    if (runs) return setLeft(false);
    const timer = window.setTimeout(() => setLeft(true), 2000);
    return () => window.clearTimeout(timer);
  }, [runs]);
  return (
    <div className="ask-waiting">
      <span part="chat.note">{pending && isSending ? t('ASK_QUEUED_SENDING') : isLeft ? t('ASK_QUEUED_LEFT') : t('ASK_QUEUED')}</span>
      {go ? (
        <button
          part="button"
          type="button"
          data-yes=""
          aria-label={`${goes}: ${message.text}`}
          disabled={pending}
          onClick={() => {
            setSending(true);
            go(message);
          }}
        >
          {goes}
        </button>
      ) : null}
      <button
        part="button"
        type="button"
        aria-label={`${t('ASK_QUEUED_REMOVE')}: ${message.text}`}
        disabled={pending}
        onClick={() => {
          setSending(false);
          onTakeBack(message);
        }}
      >
        {t('ASK_QUEUED_REMOVE')}
      </button>
    </div>
  );
}
