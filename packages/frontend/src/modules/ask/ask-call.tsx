import { IconChevronRight, IconX } from '@tabler/icons-react';
import type { AssistantAction, AssistantRequest } from '@runtipi/common/schemas/assistant';
import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import toast, { useToasterStore } from 'react-hot-toast';
import { useTranslation } from 'react-i18next';
import { clamp } from '@/desktop/spring';
import { Decision, type DecisionProps } from './ask-chat';
import { AskMark } from './ask-mark';
import { usePour } from './use-pour';
import './ask.css';
import './ask-call.css';

type Field = RefObject<HTMLButtonElement | null>;
const width = 420;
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
  return { top, left: clamp(left + own / 2 - wide / 2, bar.left, bar.right - wide), width: wide, maxHeight: Math.max(160, floor - top - 8) };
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
  const [place, setPlace] = useState(() => field.current && placeUnder(field.current));
  usePour(open, body, field, onGone);
  useEffect(() => {
    const follow = () => setPlace(field.current && placeUnder(field.current));
    const targets = [window, window.visualViewport];
    for (const target of targets) target?.addEventListener('resize', follow);
    return () => {
      for (const target of targets) target?.removeEventListener('resize', follow);
    };
  }, [field]);
  useLayoutEffect(() => {
    if (!open && body.current?.contains(document.activeElement)) field.current?.focus({ preventScroll: true });
  }, [open, field]);
  if (!place) return null;
  const { maxHeight, ...at } = place;
  return createPortal(
    <div className="ask-call orbis-theme" style={at} inert={!open}>
      <section
        ref={body}
        aria-label={label}
        style={{ maxHeight }}
        onKeyDown={(event) => {
          if (event.key !== 'Escape') return;
          event.preventDefault();
          event.stopPropagation();
          onLater();
        }}
      >
        {children}
      </section>
      <span className="visually-hidden" role="alert">
        {label}
      </span>
    </div>,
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
}: {
  field?: Field;
  waiting: readonly (AssistantAction | AssistantRequest)[];
  problem?: string;
  deciding: ReadonlySet<string>;
  onDecide: DecisionProps['onDecide'];
  onAnswer: DecisionProps['onAnswer'];
  onOpen: () => void;
}) {
  const { t } = useTranslation();
  const [, setPutAside] = useState(0);
  const asked = waiting.filter(({ id }) => !later.has(id));
  const asks = asked.length > 0;
  const reach = useReach(field, asks);
  const kept = useRef(asked);
  if (asks) kept.current = asked;
  const [popup, popupGone] = useStay(asks && reach === true);
  const [notice, noticeGone] = useStay(asks && reach === false);
  const [first] = kept.current;
  if (!first || !(popup || notice)) return null;

  const title = t(first.type === 'action' ? 'ASK_CALL_OK' : 'ASK_CALL_ANSWER');
  const putAside = () => {
    for (const { id } of waiting) later.add(id);
    setPutAside((count) => count + 1);
  };
  const shell = { label: `${title}: ${first.title}`, onLater: putAside };
  const count = kept.current.length;
  const content = (isPopup: boolean) => (
    <>
      <div className="ask-call-top">
        {isPopup ? <AskMark size={20} lit={false} /> : null}
        <button type="button" className="ask-call-open" aria-label={`${title}. ${t('ASK_CALL_OPEN')}`} onClick={onOpen}>
          <b part="notification.title">{title}</b>
          <IconChevronRight size={16} stroke={2.4} aria-hidden="true" />
        </button>
        {count > 1 ? <span>{t('ASK_CALL_COUNT', { number: count })}</span> : null}
        {isPopup ? (
          <button type="button" className="ask-call-later" aria-label={t('ASK_CALL_LATER')} onClick={putAside}>
            <IconX size={18} aria-hidden="true" />
          </button>
        ) : null}
      </div>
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
        <Popup {...shell} field={field} open={asks && reach === true} onGone={popupGone}>
          {content(true)}
        </Popup>
      ) : null}
      {notice ? (
        <Notice {...shell} open={asks && reach === false} onGone={noticeGone}>
          {content(false)}
        </Notice>
      ) : null}
    </>
  );
}
