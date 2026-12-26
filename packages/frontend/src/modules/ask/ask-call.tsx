import { IconChevronRight } from '@tabler/icons-react';
import type { AssistantAction, AssistantRequest } from '@runtipi/common/schemas/assistant';
import { useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import toast, { useToasterStore } from 'react-hot-toast';
import { useTranslation } from 'react-i18next';
import { prefersReducedMotion } from '@/desktop/motion-setting';
import { clamp } from '@/desktop/spring';
import { Decision, type DecisionProps } from './ask-chat';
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
  const wide = Math.min(width, bar.width);
  const top = bar.bottom + 8;
  const middle = left + own / 2;
  const at = clamp(middle - wide / 2, bar.left, bar.right - wide);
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
  const [place, setPlace] = useState(() => (field.current ? placeUnder(field.current) : undefined));
  const latest = useRef({ onLater, onGone });
  latest.current = { onLater, onGone };
  useEffect(() => {
    const follow = () => setPlace(field.current ? placeUnder(field.current) : undefined);
    const targets = [window, window.visualViewport];
    for (const target of targets) target?.addEventListener('resize', follow);
    return () => {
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

/** Asks for an approval or an answer while nobody looks at the conversation: out of the small field, or as a notification without one. */
export function AskCall({
  field,
  waiting,
  problem,
  deciding,
  onDecide,
  onAnswer,
  onOpen,
  onShow,
}: {
  field?: Field;
  waiting: readonly (AssistantAction | AssistantRequest)[];
  problem?: string;
  deciding: ReadonlySet<string>;
  onDecide: DecisionProps['onDecide'];
  onAnswer: DecisionProps['onAnswer'];
  onOpen: () => void;
  /** Whether the card itself is in sight. */
  onShow?: (shown: boolean) => void;
}) {
  const { t } = useTranslation();
  const [, setPutAside] = useState(0);
  const asked = waiting.filter(({ id }) => !later.has(id));
  const asks = asked.length > 0;
  const inReach = useReach(field, asks);
  const [wanted, setWanted] = useState<string>();
  const reach = asks && asked[0]?.id === wanted ? true : inReach;
  const kept = useRef(asked);
  if (asks) kept.current = asked;
  const isOut = asks && reach === true;
  const isNotice = asks && reach === false;
  const [popup, popupGone] = useStay(isOut);
  const [notice, noticeGone] = useStay(isNotice);
  useEffect(() => onShow?.(isOut), [onShow, isOut]);
  const [first] = kept.current;
  if (!first || !(popup || notice)) return null;

  const title = t(first.type === 'action' ? 'ASK_CALL_OK' : 'ASK_CALL_ANSWER');
  const putAside = () => {
    for (const { id } of waiting) later.add(id);
    setPutAside((count) => count + 1);
  };
  const shell = { label: `${title}: ${first.title}`, onLater: putAside };
  const count = kept.current.length;
  const more = count > 1 ? <span className="ask-call-count">{t('ASK_CALL_COUNT', { number: count })}</span> : null;
  const card = (
    <>
      <Decision key={first.id} part={first} isBare pending={deciding.has(first.id)} onDecide={onDecide} onAnswer={onAnswer} />
      {problem ? (
        <p part="chat.note" className="ask-note" role="alert">
          {problem}
        </p>
      ) : null}
    </>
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
                <button type="button" aria-label={`${title}. ${t('ASK_CALL_OPEN')}`} onClick={onOpen}>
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
