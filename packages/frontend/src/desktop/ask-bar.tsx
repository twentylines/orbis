import { IconSearch } from '@tabler/icons-react';
import type { AssistantReport } from '@runtipi/common/schemas/assistant';
import { Suspense, useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useAppContext } from '@/context/app-context';
import { createLazy } from '@/lib/lazy-component';
import { useIdlePreload } from '@/lib/idle-preload';
import { keptConversation } from '@/modules/ask/ask-kept';
import { AskMark } from '@/modules/ask/ask-mark';
import { useResumes } from '@/modules/ask/use-resumes';
import { assistantEvent, assistantQuestion, assistantReport } from '@/modules/assistant/assistant-access';
import { BarFieldFace, useFieldFace } from './bar/bar-field-face';
import { commandSearchEvent, commandSearchScope } from './command-search-event';

const layer = createLazy(
  () => import('./ask-bar-layer'),
  (module) => module.AskBarLayer,
);

/** What the bar was opened for. The number tells two equal wishes apart. */
export type AskWish = { count: number; scope: 'all' | 'apps'; text: string; report?: AssistantReport };

const unasked: AskWish = { count: 0, scope: 'all', text: '' };

export type AskNews = {
  text: string;
  working: boolean;
  /** What it asks waits out of sight. */
  answer?: boolean;
  /** A word at the end of the field. */
  side?: string;
  /** When the answer that is being written began. */
  since?: number;
};

/** The small search field in the top bar. Everything it grows into is loaded on demand. */
export function AskBar({
  card = false,
  one = false,
}: {
  /** The field grows into a card of its own instead of filling the bar. */
  card?: boolean;
  /** The bar and what grows out of it are one piece of glass with one ring of light. */
  one?: boolean;
}) {
  const { user, assistantReady } = useAppContext();
  const { t } = useTranslation();
  const trigger = useRef<HTMLButtonElement>(null);
  const seat = useRef<HTMLSpanElement>(null);
  // A reload of the page leaves the bar as it was.
  const [first] = useState(() => (assistantReady && user.operator ? keptConversation('open', user.id) : undefined));
  const resumes = useResumes();
  const [wished, setWish] = useState<AskWish>();
  const wish = wished ?? (first || resumes.first ? unasked : undefined);
  const [open, setOpen] = useState(first !== undefined);
  const [news, setNews] = useState<AskNews>();
  const early = useRef('');
  useIdlePreload(layer.preload, !wish);

  const show = useCallback((scope: AskWish['scope'], text = '', report?: AssistantReport) => {
    setWish((before) => ({ count: (before?.count ?? 0) + 1, scope, text, report }));
    setOpen(true);
  }, []);
  const close = useCallback(() => setOpen(false), []);
  useEffect(() => {
    const search = (event: Event) => show(commandSearchScope(event) === 'apps' ? 'apps' : 'all');
    const ask = (event: Event) => show('all', assistantQuestion(event), assistantReport(event));
    const shortcut = (event: KeyboardEvent) => {
      if (!(event.metaKey || event.ctrlKey) || event.key.toLowerCase() !== 'k') return;
      event.preventDefault();
      if (open) close();
      else show('all');
    };
    window.addEventListener(commandSearchEvent, search);
    window.addEventListener(assistantEvent, ask);
    window.addEventListener('keydown', shortcut);
    return () => {
      window.removeEventListener(commandSearchEvent, search);
      window.removeEventListener(assistantEvent, ask);
      window.removeEventListener('keydown', shortcut);
    };
  }, [open, show, close]);

  const rest = assistantReady && user.operator ? 'Search or ask' : 'Search';
  const face = useFieldFace(news, open, rest);
  const Layer = layer.Component;
  return (
    <>
      <button
        ref={trigger}
        type="button"
        className={card ? 'bar-field' : 'desktop-search-trigger'}
        aria-label={card ? (face.mark ? `Orbis: ${face.text}` : 'Search Orbis') : news ? `Orbis: ${news.text}` : 'Search Orbis'}
        data-news={news ? (news.working ? 'working' : 'waiting') : undefined}
        aria-expanded={open}
        onPointerEnter={layer.preload}
        onFocus={layer.preload}
        onClick={() => show('all')}
      >
        {card ? (
          <>
            <BarFieldFace {...face} />
            <span ref={seat} className="bar-ring-seat" />
          </>
        ) : (
          <>
            {news ? <AskMark size={20} lit={news.working} /> : <IconSearch size={20} aria-hidden="true" />}
            <span>{news ? news.text : rest}</span>
            {news?.answer ? <b className="ask-answer">{t('ASK_CALL_REPLY')}</b> : null}
            <kbd>⌘/Ctrl K</kbd>
          </>
        )}
      </button>
      {wish ? (
        <Suspense
          fallback={
            // A phone only shows its keyboard for a field that got the focus inside the tap itself.
            open && wished ? (
              <input
                ref={(field) => field?.focus({ preventScroll: true })}
                className="visually-hidden"
                aria-label="Search Orbis"
                onChange={(event) => {
                  early.current = event.target.value;
                }}
              />
            ) : null
          }
        >
          <Layer
            trigger={trigger}
            wish={wish}
            first={first}
            resumes={resumes}
            early={early}
            open={open}
            onOpen={() => show('all')}
            onClose={close}
            onNews={setNews}
            one={one}
            card={card ? { seat, face: <BarFieldFace {...face} />, isResting: !face.mark } : undefined}
          />
        </Suspense>
      ) : null}
    </>
  );
}
