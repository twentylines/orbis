import {
  IconAlertTriangle,
  IconArrowUpRight,
  IconCheck,
  IconChevronDown,
  IconEye,
  IconFileText,
  IconPointFilled,
  IconSettings,
  IconTerminal2,
  IconWorld,
  IconArrowsLeftRight,
  type Icon,
} from '@tabler/icons-react';
import type { AssistantLook, AssistantMessage, AssistantPage, AssistantPart } from '@runtipi/common/schemas/assistant';
import { useEffect, useId, useRef, useState } from 'react';
import { AppLogo } from '@/components/app-logo/app-logo';
import { ErrorDetails } from '@/components/error-details/error-details';
import { prefersReducedMotion } from '@/desktop/motion-setting';
import { AskSpinner } from './ask-doing';
import { AskMark } from './ask-mark';
import { AskThinks } from './ask-thinks';
import {
  endings,
  type Kind,
  kindOf,
  lineOf,
  type NameOf,
  outcomes,
  phaseWords,
  resultOf,
  type Seen,
  tookWords,
  wasRepeated,
  wentWrong,
  wordsOf,
} from './ask-words';

const glyphs: Record<Kind, Icon> = {
  read: IconEye,
  web: IconWorld,
  command: IconTerminal2,
  request: IconArrowsLeftRight,
  file: IconFileText,
  change: IconSettings,
};

function Step({ step, single, isRepeated, nameOf }: { step: Seen; single: boolean; isRepeated: boolean; nameOf?: NameOf }) {
  const id = useId();
  const [shown, setShown] = useState(single);
  const did = step.type === 'action' ? step : undefined;
  const words = wordsOf(step, nameOf);
  const bad = did && wentWrong(did.state) ? did.state : undefined;
  const code = did?.code ?? '';
  const result = did?.state === 'running' ? '' : resultOf(step);
  const open = single || shown;
  const hasMore = Boolean(code || result);
  const face = (
    <>
      {did?.state === 'running' ? (
        <AskSpinner size={18} />
      ) : bad ? (
        <IconAlertTriangle size={18} data-bad={isRepeated ? undefined : ''} aria-hidden="true" />
      ) : did?.state === 'declined' ? (
        <IconPointFilled size={18} aria-hidden="true" />
      ) : (
        <IconCheck size={18} stroke={2.8} data-good="" aria-hidden="true" />
      )}
      <span className="ask-step-text">
        <b>{words}</b>
        {code && !open ? <code>{code.split('\n', 1)}</code> : null}
      </span>
      {did ? <span className="visually-hidden">, {outcomes[did.state]}</span> : null}
      <small>{tookWords(step.took)}</small>
    </>
  );
  return (
    <li>
      {single || !hasMore ? (
        <div className="ask-step">{face}</div>
      ) : (
        <button type="button" className="ask-step" aria-expanded={open} aria-controls={id} onClick={() => setShown(!shown)}>
          {face}
          <IconChevronDown size={14} stroke={2.6} aria-hidden="true" />
        </button>
      )}
      {open && hasMore ? (
        <div id={id} className="ask-step-more">
          {code ? (
            // biome-ignore lint/a11y/noNoninteractiveTabindex: Long commands need keyboard scrolling.
            <pre tabIndex={0}>{code}</pre>
          ) : null}
          {bad ? (
            <ErrorDetails error={result || endings[bad]} />
          ) : result ? (
            // biome-ignore lint/a11y/noNoninteractiveTabindex: Long results need keyboard scrolling.
            <pre tabIndex={0} data-result="">
              {result}
            </pre>
          ) : null}
        </div>
      ) : null}
    </li>
  );
}

/** What was looked at or done without a question: one small line for each kind. A press shows every step of it. */
export function Looks({
  looks,
  parts = looks,
  isOpen,
  nameOf,
  onPage,
}: {
  looks: readonly Seen[];
  /** The whole answer. */
  parts?: readonly AssistantPart[];
  isOpen?: boolean;
  nameOf?: NameOf;
  onPage?: (page: AssistantPage) => void;
}) {
  const id = useId();
  const [shown, setShown] = useState(isOpen && looks[0] ? kindOf(looks[0]) : undefined);
  const groups = new Map<Kind, Seen[]>();
  const pages: AssistantLook[] = [];
  for (const one of looks) {
    if (one.type === 'tool' && one.pageRequest) pages.push(one);
    else if (one.type === 'tool' || one.state !== 'running') groups.set(kindOf(one), [...(groups.get(kindOf(one)) ?? []), one]);
  }
  const open = shown && groups.get(shown);
  if (!groups.size && !pages.length) return null;
  return (
    <div className="ask-looks">
      <div>
        {[...groups].map(([kind, steps]) => {
          const [first] = steps;
          const line = lineOf(kind, steps, nameOf);
          const isBad = steps.some((one) => one.type === 'action' && wentWrong(one.state) && !wasRepeated(one, parts));
          const app = first?.subject?.app;
          const Glyph = glyphs[kind];
          const hasMore = steps.length > 1 || (first && (resultOf(first) !== '' || (first.type === 'action' && first.code)));
          return (
            <button
              key={kind}
              part="chat.source"
              type="button"
              disabled={!hasMore}
              aria-label={steps.length === 1 && first?.type === 'action' ? `${line}, ${outcomes[first.state]}` : undefined}
              aria-expanded={hasMore ? shown === kind : undefined}
              aria-controls={hasMore ? id : undefined}
              onClick={() => setShown(shown === kind ? undefined : kind)}
            >
              {isBad ? (
                <IconAlertTriangle size={18} data-bad="" aria-hidden="true" />
              ) : app && steps.every(({ subject }) => subject?.app === app) ? (
                <AppLogo urn={app} size={20} alt="" />
              ) : (
                <Glyph size={18} aria-hidden="true" />
              )}
              <span>{line}</span>
              {hasMore ? <IconChevronDown size={14} stroke={2.6} aria-hidden="true" /> : null}
            </button>
          );
        })}
        {pages.map(({ title, pageRequest }) => (
          <button key={pageRequest?.id} part="chat.source" type="button" onClick={() => pageRequest && onPage?.(pageRequest.page)}>
            <IconArrowUpRight size={18} aria-hidden="true" />
            <span>{title}</span>
          </button>
        ))}
      </div>
      {open ? (
        <section part="chat.reading" id={id} key={shown} aria-label="Details">
          <ul>
            {open.map((one) => (
              <Step key={looks.indexOf(one)} step={one} single={open.length === 1} isRepeated={wasRepeated(one, parts)} nameOf={nameOf} />
            ))}
          </ul>
        </section>
      ) : null}
    </div>
  );
}

const readable = 700;
/** Keeps a sentence long enough to be read when the next one follows at once. */
function useSteady(words: string) {
  const [shown, setShown] = useState(words);
  const since = useRef(0);
  useEffect(() => {
    if (words === shown) return;
    const timer = window.setTimeout(
      () => {
        since.current = performance.now();
        setShown(words);
      },
      Math.max(0, since.current + readable - performance.now()),
    );
    return () => window.clearTimeout(timer);
  }, [words, shown]);
  return shown;
}

/** The step that is worked on, or nothing while an answer is thought out. */
export function currentStep({ parts, now }: AssistantMessage, nameOf?: NameOf) {
  const doing = [...parts].reverse().find((part) => part.type === 'action' && part.isAutomatic && part.state === 'running');
  if (doing?.type === 'action') {
    const phase = doing.progress?.phase;
    return `${wordsOf(doing, nameOf)}${phase ? `: ${phaseWords(phase).toLowerCase()}` : ''}`;
  }
  if (!now) return undefined;
  const words = wordsOf(now, nameOf);
  return `Reading ${now.subject ? words : words.charAt(0).toLowerCase() + words.slice(1)}`;
}

/** When a finished step takes its place, the line glides down with the growing panel instead of dropping below its edge at once. */
function useGlide() {
  const line = useRef<HTMLParagraphElement>(null);
  useEffect(() => {
    const element = line.current;
    const answer = element?.parentElement;
    if (!element?.animate || !answer) return;
    let top = element.offsetTop;
    const watch = new ResizeObserver(() => {
      const moved = element.offsetTop - top;
      top = element.offsetTop;
      if (!moved || prefersReducedMotion() || document.documentElement.dataset.orbisTheme) return;
      const style = getComputedStyle(element);
      const rest = Number.parseFloat(style.translate.split(' ')[1] ?? '0') || 0;
      const easing = style.getPropertyValue('--ask-bounce').trim() || 'ease-out';
      element.animate({ translate: [`0 ${rest - moved}px`, '0 0'] }, { duration: 520, easing });
    });
    watch.observe(answer);
    return () => watch.disconnect();
  }, []);
  return line;
}

/** What happens at this moment. Themes keep the small copy of the bar with the light running round it. */
export function Now({ step }: { step?: string }) {
  const words = useSteady(step ?? 'Thinking');
  const line = useGlide();
  if (!document.documentElement.dataset.orbisTheme) return <AskThinks line={line} words={words} />;
  return (
    <p ref={line} part="chat.note" className="ask-now">
      <svg aria-hidden="true" focusable="false">
        {['groove', 'glow', 'light', 'head'].map((layer) => (
          <rect key={layer} data-layer={layer} width="100%" height="100%" pathLength={100} />
        ))}
      </svg>
      <AskMark size={18} lit={false} />
      <span key={words}>{words}</span>
    </p>
  );
}
