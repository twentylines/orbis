import { IconChevronRight } from '@tabler/icons-react';
import { useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode, type RefObject, type SyntheticEvent } from 'react';
import { createPortal } from 'react-dom';
import toast, { useToasterStore } from 'react-hot-toast';
import { useTranslation } from 'react-i18next';
import { prefersReducedMotion } from '@/desktop/motion-setting';
import { clamp } from '@/desktop/spring';
import { Decision } from './ask-chat';
import type { Asking } from './ask-watch';
import './ask.css';
import './ask-call.css';

type Field = RefObject<HTMLButtonElement | null>;
const width = 460;
/** What somebody wants to answer later. It stays quiet until the page is loaded again. */
const later = new Set<string>();

function placeUnder(field: HTMLElement) {
  const bar = (field.closest('.desktop-system-bar') ?? field).getBoundingClientRect();
  const { left, width: own } = field.getBoundingClientRect();
  const dock = document.querySelector('.desktop-dock')?.getBoundingClientRect();
  const view = window.visualViewport;
  const floor = Math.min(
    dock && dock.height > 0 && dock.top > window.innerHeight / 2 ? dock.top : window.innerHeight,
    view ? view.offsetTop + view.height : window.innerHeight,
  );
  const margin = Number.parseFloat(getComputedStyle(field).getPropertyValue('--desktop-inset')) || 10;
  const page = document.documentElement.clientWidth || window.innerWidth;
  const wide = Math.min(width, page - margin * 2);
  const top = bar.bottom + 8;
  const middle = left + own / 2;
  const at = clamp(middle - wide / 2, margin, page - margin - wide);
  return { top, left: at, width: wide, maxHeight: Math.max(160, floor - top - 8), '--ask-from': `${middle - at}px` } as CSSProperties;
}

const isInReach = (field: HTMLElement | null | undefined) => {
  const box = field?.getBoundingClientRect();
  if (!field || !box?.width) return false;
  const top = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
  return top !== null && field.contains(top);
};

/** Whether somebody sees the field, or an app in full screen lies over it. Unknown until it was looked at twice. */
function useReach(field: Field | undefined, asks: boolean) {
  const [reach, setReach] = useState<boolean>();
  useLayoutEffect(() => {
    if (!asks) return setReach(undefined);
    if (!field) return setReach(false);
    if (isInReach(field.current)) setReach(true);
    const timer = window.setInterval(() => setReach(isInReach(field.current)), 700);
    return () => window.clearInterval(timer);
  }, [field, asks]);
  return reach;
}

/** Keeps something until it has left. */
function useStay(open: boolean) {
  const [stays, setStays] = useState(open);
  if (open && !stays) setStays(true);
  return [open || stays, () => setStays(false)] as const;
}

type Shell = { open: boolean; label: string; children: ReactNode; onLater: () => void; onGone: () => void };

function Popup({ field, open, label, children, onLater, onGone }: Shell & { field: Field }) {
  const body = useRef<HTMLElement>(null);
  const [place, setPlace] = useState<CSSProperties>();
  const latest = useRef({ onLater, onGone });
  latest.current = { onLater, onGone };
  useLayoutEffect(() => {
    // The field says something else as soon as the popup is there. Only what comes later is worth a movement.
    const start = performance.now();
    const follow = () =>
      setPlace(field.current ? { ...placeUnder(field.current), transition: performance.now() - start < 480 ? 'none' : undefined } : undefined);
    follow();
    const targets = [window, window.visualViewport];
    for (const target of targets) target?.addEventListener('resize', follow);
    // The field changes its width with what it says, and the middle of the popup stays on the middle of the field.
    const watcher = typeof ResizeObserver === 'function' ? new ResizeObserver(follow) : undefined;
    if (field.current) watcher?.observe(field.current);
    return () => {
      watcher?.disconnect();
      for (const target of targets) target?.removeEventListener('resize', follow);
    };
  }, [field]);
  useEffect(() => {
    if (!open) return;
    const fold = (event: Event) => {
      const { target } = event;
      if (event instanceof KeyboardEvent) {
        if (event.key !== 'Escape' || event.defaultPrevented) return;
        event.preventDefault();
      } else if (
        !(target instanceof Element) ||
        body.current?.contains(target) ||
        target.closest('[role="dialog"], .orbis-notifications') ||
        [...(body.current?.querySelectorAll('input') ?? [])].some(({ type, value }) => type !== 'checkbox' && value)
      )
        return;
      latest.current.onLater();
    };
    document.addEventListener('keydown', fold);
    document.addEventListener('pointerdown', fold);
    return () => {
      document.removeEventListener('keydown', fold);
      document.removeEventListener('pointerdown', fold);
    };
  }, [open]);
  useLayoutEffect(() => {
    if (open) return;
    if (body.current?.contains(document.activeElement)) field.current?.focus({ preventScroll: true });
    if (prefersReducedMotion()) latest.current.onGone();
  }, [open, field]);
  if (!place) return null;
  return createPortal(
    <>
      <section
        ref={body}
        aria-label={label}
        className="ask-call orbis-theme"
        data-state={open ? 'open' : 'closed'}
        style={place}
        inert={!open}
        onAnimationEnd={({ target, currentTarget }) => target === currentTarget && !open && onGone()}
      >
        {children}
      </section>
      <span className="visually-hidden" role="alert">
        {label}
      </span>
    </>,
    document.body,
  );
}

/** The card stands in an ordinary notification, but keeps its place in the page that asked. */
function Notice({ open, children, onLater, onGone }: Shell) {
  const id = `orbis-ask-call-${useId()}`;
  const [slot, setSlot] = useState<HTMLElement | null>(null);
  const { toasts } = useToasterStore();
  const own = toasts.find((one) => one.id === id);
  const latest = useRef({ onLater, onGone });
  latest.current = { onLater, onGone };
  useEffect(() => {
    toast(<div ref={setSlot} className="ask-call-note" />, { id, duration: Number.POSITIVE_INFINITY });
    return () => toast.dismiss(id);
  }, [id]);
  useEffect(() => {
    if (!open) toast.dismiss(id);
  }, [open, id]);
  const isPutAside = open && own?.visible === false;
  useEffect(() => {
    if (isPutAside) latest.current.onLater();
  }, [isPutAside]);
  const isGone = !open && !own;
  useEffect(() => {
    if (isGone) latest.current.onGone();
  }, [isGone]);
  return slot && createPortal(children, slot);
}

const settling = 600;
/** Whether a button of the mouse, a finger or a key is down, and since when nothing is. */
function usePressed() {
  const pressed = useRef({ down: false, since: 0 });
  useEffect(() => {
    const press = (event: Event) => {
      if (event instanceof KeyboardEvent && event.key !== 'Enter' && event.key !== ' ') return;
      pressed.current = { down: true, since: 0 };
    };
    const release = () => {
      pressed.current = { down: false, since: performance.now() };
    };
    const [presses, releases] = [
      ['pointerdown', 'keydown'],
      ['pointerup', 'pointercancel', 'keyup', 'blur'],
    ];
    for (const kind of presses) window.addEventListener(kind, press, true);
    for (const kind of releases) window.addEventListener(kind, release, true);
    return () => {
      for (const kind of presses) window.removeEventListener(kind, press, true);
      for (const kind of releases) window.removeEventListener(kind, release, true);
    };
  }, []);
  return pressed;
}

/** One card takes the place of another under the same finger, so a new one first waits until the last press is over. */
function Settling({ pressed, children }: { pressed: ReturnType<typeof usePressed>; children: ReactNode }) {
  const isSettled = useRef(false);
  useEffect(() => {
    const start = performance.now();
    let timer = window.setTimeout(function look() {
      const { down, since } = pressed.current;
      const now = performance.now();
      if (!down && now - start >= settling && now - since >= 100) isSettled.current = true;
      else timer = window.setTimeout(look, 50);
    }, settling);
    return () => window.clearTimeout(timer);
  }, [pressed]);
  const hold = (event: SyntheticEvent) => {
    if (isSettled.current) return;
    event.preventDefault();
    event.stopPropagation();
  };
  return (
    <div
      className="ask-call-card"
      onClickCapture={hold}
      onSubmitCapture={hold}
      onKeyDownCapture={(event) => (event.key === 'Enter' || event.key === ' ') && hold(event)}
    >
      {children}
    </div>
  );
}

/** Asks for an approval or an answer while nobody looks at the conversation: out of the small field, or as a notification without one. */
export function AskCall({
  field,
  asking,
  onOpen,
  onShow,
}: {
  field?: Field;
  /** Conversations that wait for the person. They are asked about one after the other. */
  asking: readonly Asking[];
  onOpen: (conversation: string) => void;
  /** Whether the card itself is in sight. */
  onShow?: (shown: boolean) => void;
}) {
  const { t } = useTranslation();
  const pressed = usePressed();
  const [, setPutAside] = useState(0);
  const waiting = asking.flatMap((from) => from.waiting.map((part) => ({ part, from })));
  const asked = waiting.filter(({ part }) => !later.has(part.id));
  const asks = asked.length > 0;
  const shown = useRef<string>(undefined);
  // What is asked in another conversation meanwhile does not take the place of the card somebody reads.
  const next = asked.find(({ part }) => part.id === shown.current) ?? asked[0];
  const inReach = useReach(field, asks);
  const [wanted, setWanted] = useState<string>();
  const reach = next && next.part.id === wanted ? true : inReach;
  const kept = useRef({ first: next, count: asked.length });
  if (next) kept.current = { first: next, count: asked.length };
  const isOut = asks && reach === true;
  const isNotice = asks && reach === false;
  const [popup, popupGone] = useStay(isOut);
  const [notice, noticeGone] = useStay(isNotice);
  useLayoutEffect(() => onShow?.(isOut), [onShow, isOut]);
  const { first: last, count } = kept.current;
  const first = last?.part;
  useEffect(() => {
    shown.current = first?.id;
  }, [first?.id]);
  if (!last || !first || !(popup || notice)) return null;

  const { conversation, problem, deciding, onDecide, onClaim, onAnswer } = last.from;
  const title = t(first.type === 'action' ? 'ASK_CALL_OK' : 'ASK_CALL_ANSWER');
  const putAside = () => {
    for (const { part } of waiting) later.add(part.id);
    setPutAside((times) => times + 1);
  };
  const shell = { label: `${title}: ${first.title}`, onLater: putAside };
  const more = count > 1 ? <span className="ask-call-count">{t('ASK_CALL_COUNT', { number: count })}</span> : null;
  const card = (
    <Settling key={first.id} pressed={pressed}>
      <Decision part={first} isBare pending={deciding.has(first.id)} onDecide={onDecide} onClaim={onClaim} onAnswer={onAnswer} onLater={putAside} />
      {problem ? (
        <p part="chat.note" className="ask-note" role="alert">
          {problem}
        </p>
      ) : null}
    </Settling>
  );
  return (
    <>
      {popup && field ? (
        <Popup {...shell} field={field} open={isOut} onGone={popupGone}>
          {more}
          {card}
        </Popup>
      ) : null}
      {notice ? (
        <Notice {...shell} open={isNotice} onGone={noticeGone}>
          {field ? (
            <>
              <strong>{first.title}</strong>
              <span>{title}</span>
              <span part="notification.actions" className="orbis-notification-actions">
                <button type="button" className="orbis-notification-action" onClick={() => setWanted(first.id)}>
                  {t('ASK_CALL_REPLY')}
                </button>
              </span>
            </>
          ) : (
            <>
              <div className="ask-call-top">
                <button type="button" aria-label={`${title}. ${t('ASK_CALL_OPEN')}`} onClick={() => onOpen(conversation)}>
                  <b part="notification.title">{title}</b>
                  <IconChevronRight size={16} stroke={2.4} aria-hidden="true" />
                </button>
                {more}
              </div>
              {card}
            </>
          )}
        </Notice>
      ) : null}
    </>
  );
}
