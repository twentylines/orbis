import { usePreloadedMarkdown } from '@/components/markdown/late-markdown';
import { IconArrowUp, IconHistory, IconMessagePlus, IconPlayerStopFilled, IconSearch, IconTrash } from '@tabler/icons-react';
import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  type RefObject,
} from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { isComposingInput } from '@/lib/keyboard-input';
import { AskCall } from '@/modules/ask/ask-call';
import { type Asking, useWatched } from '@/modules/ask/ask-watch';
import type { useResumes } from '@/modules/ask/use-resumes';
import { useSteady } from '@/modules/ask/ask-activity';
import { AskChat } from '@/modules/ask/ask-chat';
import { AskContext } from '@/modules/ask/ask-context';
import { AskDoing } from '@/modules/ask/ask-doing';
import { AskList } from '@/modules/ask/ask-list';
import { AskResults } from '@/modules/ask/ask-results';
import { MovingRing } from '@/modules/ask/moving-ring';
import { ChargedRing } from '@/modules/ask/charged-ring';
import { AskMark } from '@/modules/ask/ask-mark';
import { AskModelButton, AskModels } from '@/modules/ask/ask-picker';
import { AskRing } from '@/modules/ask/ask-ring';
import { useAsk } from '@/modules/ask/use-ask';
import { useAppContext } from '@/context/app-context';
import { dropConversation, keepConversation } from '@/modules/ask/ask-kept';
import '@/modules/ask/ask.css';
import { UninstallDialog } from '@/modules/app/components/dialogs/uninstall-dialog/uninstall-dialog';
import type { AskNews, AskWish } from './ask-bar';
import { type CardPlace, drawCard, measureCard } from './bar/ask-card';
import { isApple } from './bar/bar-field-face';
import { OrbisLogo } from '@/components/orbis-logo/orbis-logo';
import './ask-bar.css';
import './bar/ask-card.css';
import { Follow } from './ask-follow';
import { prefersReducedMotion } from './motion-setting';
import { clamp, frameSeconds, mix, Spring } from './spring';

const gap = 8;
type Place = {
  left: number;
  top: number;
  width: number;
  height: number;
  radius: number;
  /** The room for the panel, down to the bottom menu or the keyboard. */
  room: number;
  /** The small field at rest, measured from the edges of the bar. */
  field: { left: number; right: number; top: number; height: number; radius: number; icon: number; label: number | null };
  /** The mark of Orbis at rest. A bar without one shows it only while it is open. */
  mark: { left: number; size: number; seen: boolean };
  card?: CardPlace;
};

/** What the card adds to the height of the panel, beyond the field it grew out of. */
const around = (card: CardPlace | undefined, hasFoot: boolean) => (card ? card.head + (hasFoot ? card.foot : 0) - card.from.height : 0);

type Aside = { style: CSSStyleDeclaration; side: -1 | 0 | 1 };
/** What the bar holds steps aside, each side with its own edge of the growing field. The glass in the middle stretches. */
const asideIn = (bar: HTMLElement) =>
  (
    [
      [':scope > .desktop-brand > :not(.orbis-logo), :scope > .desktop-current', -1],
      [':scope > .desktop-system-material', 0],
      ['.desktop-system-actions > :not(.desktop-toolbar-action), .desktop-toolbar-content > *', 1],
    ] as const
  ).flatMap(([selector, side]) => [...bar.querySelectorAll<HTMLElement>(selector)].map(({ style }): Aside => ({ style, side })));

function measure(trigger: HTMLElement, isCard: boolean): Place | null {
  const bar = trigger.closest<HTMLElement>('.desktop-system-bar');
  if (!bar) return null;
  const box = bar.getBoundingClientRect();
  const field = trigger.getBoundingClientRect();
  const icon = trigger.querySelector('svg')?.getBoundingClientRect();
  const label = trigger.querySelector(':scope > span:not(.ask-mark)')?.getBoundingClientRect();
  const logo = bar.querySelector('.desktop-brand .orbis-logo')?.getBoundingClientRect();
  const dock = document.querySelector('.desktop-dock')?.getBoundingClientRect();
  const view = window.visualViewport;
  const floor = Math.min(
    dock && dock.height > 0 && dock.top > window.innerHeight / 2 ? dock.top : window.innerHeight,
    view ? view.offsetTop + view.height : window.innerHeight,
  );
  const seen = Boolean(logo?.width);
  const radius = Number.parseFloat(getComputedStyle(trigger).borderTopLeftRadius) || 11;
  const card = isCard ? measureCard(field, box, radius) : undefined;
  return {
    left: box.left,
    top: box.top,
    width: box.width,
    height: box.height,
    radius: Number.parseFloat(getComputedStyle(bar).borderTopLeftRadius) || 18,
    card,
    room: Math.max(120, card ? floor - card.top - card.head - card.foot - gap * 2 : floor - box.bottom - gap * 2),
    field: {
      left: field.left - box.left,
      right: box.right - field.right,
      top: field.top - box.top,
      height: field.height,
      radius,
      icon: icon ? icon.left - box.left : field.left - box.left + 10,
      label: label?.width ? label.left - box.left : null,
    },
    mark: { left: seen && logo ? logo.left - box.left : 15, size: 28, seen },
  };
}

const none: readonly Asking[] = [];

type PickerPlace = { right: number; top: number; isUp: boolean; room: number };
const pickerHeight = 350;

/** Where the model picker opens: up when there is too little room below, and never taller than the room it got, so it scrolls instead of leaving the screen. */
export function pickerPlace(
  button: { top: number; bottom: number; right: number },
  { isPhone, right, width, top, bottom }: { isPhone: boolean; right: number; width: number; top: number; bottom: number },
): PickerPlace {
  const gap = isPhone ? 22 : 8;
  const above = button.top - 8 - (top + 8);
  const below = bottom - 8 - (button.bottom + gap);
  const isUp = (!isPhone && button.top - 8 >= pickerHeight) || (below < pickerHeight && above > below);
  return { right: width - right, top: isUp ? button.top - 8 : button.bottom + gap, isUp, room: Math.max(0, Math.floor(isUp ? above : below)) };
}

/** The question on its way from the field to its place in the conversation. */
type Flight = { ghost: HTMLElement; bubble: HTMLElement; from: DOMRect; size: number; x: Spring; y: Spring };

export function AskBarLayer({
  trigger,
  wish,
  first,
  resumes,
  early,
  open,
  onOpen,
  onClose,
  onNews,
  card,
  one = false,
}: {
  trigger: RefObject<HTMLButtonElement | null>;
  wish: AskWish;
  /** The page was loaded again while this conversation was open. */
  first: string | undefined;
  resumes: ReturnType<typeof useResumes>;
  /** What was typed while this was still loading. */
  early: RefObject<string>;
  open: boolean;
  onOpen: () => void;
  onClose: () => void;
  /** Tells the small field what goes on while the bar is closed. */
  onNews: (news: AskNews | undefined) => void;
  /** The bar and the panel are one piece of glass. */
  one?: boolean;
  /** The field grows into a card: where its ring of light rests, and what it shows. */
  card?: { seat: RefObject<HTMLElement | null>; face: ReactNode; isResting: boolean };
}) {
  const isCard = card !== undefined;
  usePreloadedMarkdown();
  const id = useId();
  const [shown, setShown] = useState(false);
  const [place, setPlace] = useState<Place | null>(null);
  const [picking, setPicking] = useState<'open' | 'closing' | false>(false);
  const [counting, setCounting] = useState(false);
  const [byKey, setByKey] = useState(false);
  const layer = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const dim = useRef<HTMLDivElement>(null);
  const whole = useRef<HTMLElement>(null);
  const aside = useRef<Aside[]>([]);
  const panel = useRef<HTMLDivElement>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const pick = useRef<HTMLButtonElement>(null);
  const seat = useRef<HTMLSpanElement>(null);
  const ring = useRef<MovingRing>(undefined);
  const piece = useRef<HTMLSpanElement>(null);
  const charge = useRef<ChargedRing>(undefined);
  const [pickAt, setPickAt] = useState<PickerPlace>();
  const [enters, setEnters] = useState(true);
  const returnTo = useRef<HTMLElement | null>(null);
  const [end] = useState(() => new Follow());
  /** The height this conversation already had. */
  const reached = useRef(0);
  const flight = useRef<Flight>(undefined);
  const ask = useAsk({ open: open && shown, scope: wish.scope, onLeave: onClose, first, resumes: resumes.first, card: isCard });
  const { working, waits, step, view } = ask;
  const { t } = useTranslation();
  const [asking, setAsking] = useState(false);
  const { watchers, asking: elsewhere } = useWatched(
    resumes.all.filter((one) => one !== ask.current),
    resumes.checked,
  );
  const waitingFor: Asking[] = [
    ...(waits && ask.current
      ? [
          {
            conversation: ask.current,
            waiting: ask.waiting,
            problem: ask.problem,
            deciding: ask.deciding,
            onDecide: ask.decide,
            onClaim: ask.claim,
            onAnswer: ask.answer,
          },
        ]
      : []),
    ...elsewhere,
  ];
  const [asked] = waitingFor.flatMap(({ waiting }) => waiting);
  const call = !asking && asked ? asked.title : t(asked?.type === 'request' ? 'ASK_CALL_ANSWER' : 'ASK_CALL_OK');
  const answer = asked !== undefined && !asking;
  const steady = useSteady(step ?? 'Thinking');
  const news = open
    ? undefined
    : asked
      ? call
      : view !== 'chat' || !ask.isLoaded
        ? undefined
        : working
          ? isCard
            ? steady
            : (step ?? 'Working on it')
          : 'Answer ready';
  const isWorking = working && asked === undefined;
  const [since, setSince] = useState<number>();
  if (working && since === undefined) setSince(ask.since ?? Date.now());
  if (!working && since !== undefined) setSince(undefined);
  const side = isCard && answer ? t('ASK_CALL_REPLY') : undefined;
  useEffect(() => onNews(news ? { text: news, working: isWorking, answer, side, since } : undefined), [news, isWorking, answer, side, since, onNews]);
  const { user } = useAppContext();
  const looked = open && view === 'chat' ? ask.current : null;
  useEffect(() => {
    if (!looked) return;
    keepConversation('open', user.id, looked);
    return () => dropConversation('open', user.id, looked);
  }, [looked, user.id]);
  /** What a reload interrupted stands there at once, it does not open again. */
  const stands = useRef(first !== undefined);
  const isResting = card?.isResting === true && !ask.text && view === 'search' && wish.scope === 'all';
  const fieldSeat = card?.seat;
  const current = useRef({ ask, open, place, isResting });
  current.current = { ask, open, place, isResting };

  const springs = useRef<{ left: Spring; right: Spring; height: Spring; scroll: Spring; frame: number; last: number }>(null);
  springs.current ??= {
    left: new Spring(0, 430, 29),
    right: new Spring(0, 300, 25),
    height: new Spring(0, 430, 29),
    scroll: new Spring(0, 260, 32),
    frame: 0,
    last: 0,
  };

  const draw = useCallback(() => {
    const motion = springs.current;
    const { place: at, open: wanted } = current.current;
    const element = layer.current;
    if (!motion || !at || !element) return;
    // Opening may overshoot by a few pixels, closing ends flat.
    const left = Math.max(0, motion.left.value);
    const right = Math.max(0, motion.right.value);
    const over = wanted ? 1 + (Math.max(0, left - 1) + Math.max(0, right - 1)) * 0.12 : 1;
    const { field: from } = at;
    const pixels = (value: number) => `${value.toFixed(2)}px`;
    // Only what moves gets the values. On the whole layer they would restyle every row in every frame.
    if (dim.current) dim.current.style.opacity = String(clamp(left));
    const style = whole.current?.style;
    if (!style || !whole.current) return;
    const { card: box } = at;
    const chrome = around(box, current.current.ask.ai);
    if (box) {
      const isSame = current.current.isResting && !box.isPhone;
      whole.current.toggleAttribute('data-same', isSame);
      const radius = drawCard(whole.current, box, left, motion.height.value, { closing: !wanted, same: isSame });
      ring.current?.draw(radius);
    } else {
      style.setProperty('--ask-left', left.toFixed(4));
      if (!piece.current) style.scale = `${over.toFixed(5)} 1`;
      style.setProperty('--glide-left', pixels(Math.max(0, mix(from.left, 0, left))));
      style.setProperty('--glide-right', pixels(Math.max(0, mix(from.right, 0, right))));
      style.setProperty('--glide-top', pixels(Math.max(0, mix(from.top, 0, Math.min(1, left)))));
      style.setProperty('--glide-radius', pixels(mix(from.radius, at.radius, clamp(left))));
      for (const { style: item, side } of aside.current) {
        if (!side) {
          item.scale = `${over.toFixed(5)} 1`;
          continue;
        }
        const gone = side < 0 ? left : right;
        item.opacity = clamp(1 - gone * 2.6).toFixed(3);
        item.translate = `${(gone * side * 46).toFixed(2)}px`;
      }
    }
    if (piece.current) {
      const wider = (over - 1) * 60;
      const height = at.height + Math.max(0, motion.height.value);
      piece.current.style.insetInline = pixels(-wider);
      piece.current.style.height = pixels(height);
      charge.current?.shape({ left: -wider, top: 0, width: at.width + wider * 2, height, radius: at.radius });
    }
    if (panel.current) {
      const height = Math.max(0, motion.height.value - chrome);
      panel.current.style.height = pixels(height);
      if (!box) panel.current.style.opacity = String(clamp(height / 18));
      panel.current.style.visibility = height < 0.5 ? 'hidden' : 'visible';
      const room = scroller.current;
      const inner = content.current;
      if (room && inner) {
        const tall = Math.max(height, motion.height.target - chrome);
        room.style.height = pixels(tall);
        if (end.on && !end.isHeld(performance.now()) && current.current.ask.view === 'chat') {
          // Where the end cannot be scrolled to yet, because the panel is still changing, the rest is only drawn there.
          const reach = clamp(motion.scroll.value, 0, Math.max(0, inner.offsetHeight - tall));
          room.scrollTop = reach;
          end.put(room.scrollTop);
          const rest = motion.scroll.value - reach;
          inner.style.translate = Math.abs(rest) < 0.5 ? '' : `0 ${pixels(-rest)}`;
        }
      }
    }
    const flying = flight.current;
    if (flying) {
      const to = flying.bubble.getBoundingClientRect();
      const across = flying.x.value / 100;
      const down = flying.y.value / 100;
      flying.ghost.style.transform = `translate(${pixels(mix(flying.from.left, to.left, across))}, ${pixels(mix(flying.from.top, to.top, down))}) scale(${mix(flying.size, 1, clamp(down)).toFixed(4)})`;
      flying.ghost.style.setProperty('--ask-body', clamp(down * 1.6).toFixed(3));
      flying.ghost.style.setProperty('--ask-under', clamp(down * (1 - down) * 6).toFixed(3));
    }
  }, [end]);

  const land = useCallback(() => {
    const flying = flight.current;
    if (!flying) return;
    flight.current = undefined;
    flying.bubble.style.opacity = '';
    flying.ghost.remove();
  }, []);

  const settle = useCallback(() => {
    if (current.current.open) return;
    const bar = trigger.current?.closest<HTMLElement>('.desktop-system-bar');
    if (bar) {
      bar.removeAttribute('data-ask');
      bar.inert = false;
      for (const { style } of aside.current) for (const name of ['opacity', 'translate', 'scale']) style.removeProperty(name);
      aside.current = [];
    }
    const { activeElement } = document;
    const inside = !activeElement || activeElement === document.body || layer.current?.contains(activeElement);
    // The small field is back already, and both at once would light up for a frame.
    if (whole.current) whole.current.style.visibility = 'hidden';
    if (fieldSeat && trigger.current)
      ring.current?.seat(fieldSeat.current, Number.parseFloat(getComputedStyle(trigger.current).borderTopLeftRadius) || 12);
    setShown(false);
    setPicking(false);
    setCounting(false);
    reached.current = 0;
    end.on = true;
    current.current.ask.closed();
    if (!inside) return;
    const back = returnTo.current;
    (back?.isConnected && !back.closest('[inert], [hidden]') ? back : trigger.current)?.focus({ preventScroll: true });
  }, [trigger, fieldSeat, end]);

  const wake = useCallback(() => {
    const motion = springs.current;
    if (!motion || motion.frame) return;
    motion.last = performance.now();
    const tick = (now: number) => {
      const seconds = frameSeconds(now, motion.last);
      motion.last = now;
      const still = prefersReducedMotion();
      let busy = false;
      for (const spring of [motion.left, motion.right, motion.height]) busy = spring.step(seconds, still) || busy;
      if (end.on && end.isHeld(now)) {
        // It goes on from wherever it was left.
        const { target } = motion.scroll;
        motion.scroll.snap(scroller.current?.scrollTop ?? 0);
        motion.scroll.target = target;
        busy ||= Math.abs(target - motion.scroll.value) >= 0.5;
      } else busy = motion.scroll.step(seconds, still) || busy;
      const flying = flight.current;
      if (flying) {
        const across = flying.x.step(seconds, still);
        if (flying.y.step(seconds, still) || across) busy = true;
        else land();
      }
      draw();
      const flat = !current.current.open && motion.left.value < 0.004 && motion.right.value < 0.004 && motion.height.value < 0.5;
      motion.frame = busy && !flat ? requestAnimationFrame(tick) : 0;
      if (!motion.frame && !current.current.open) {
        for (const spring of [motion.left, motion.right, motion.height, motion.scroll]) spring.snap(0);
        land();
        settle();
      }
    };
    motion.frame = requestAnimationFrame(tick);
  }, [draw, land, settle, end]);

  /** Lets the panel grow with the conversation, and keeps the end of it in sight. */
  const fit = useCallback(() => {
    const motion = springs.current;
    const { ask: now, open: wanted, place: at } = current.current;
    const inner = content.current;
    if (!motion || !inner) return;
    const chrome = around(at?.card, now.ai);
    const chat = now.view === 'chat';
    const question = [...inner.querySelectorAll<HTMLElement>('.ask-question:not([data-waits])')].at(-1);
    // The buttons are 32 px high and stand on the line that the first line of the question stands on.
    if (!at?.card) {
      const beside = `${question ? question.offsetTop + (Math.min(question.offsetHeight, 40) - 32) / 2 : 16}px`;
      const before = inner.style.getPropertyValue('--ask-tools');
      if (before !== beside) {
        inner.style.setProperty('--ask-tools', beside);
        if (before && !prefersReducedMotion())
          inner
            .querySelector('.ask-tools')
            ?.animate?.({ opacity: [0, 1], scale: ['0.8', '1'] }, { duration: 230, easing: 'cubic-bezier(.16,1,.3,1)' });
      }
    }
    if (!chat) {
      reached.current = 0;
      end.on = true;
    } else if (wanted && at && !now.loading) reached.current = Math.max(reached.current, Math.min(at.room, inner.offsetHeight));
    const least = chat ? (now.loading ? motion.height.target - chrome : reached.current) : 0;
    const height = wanted && at ? Math.min(at.room, Math.max(least, inner.offsetHeight)) : 0;
    // What waits for an answer stays where it can be pressed, whatever is still written below it.
    const asks = [...inner.querySelectorAll<HTMLElement>('.ask-permission[data-asks], .ask-asks:has(> .ask-request)')].find(
      ({ offsetTop }) => !question || offsetTop > question.offsetTop,
    );
    if (!asks) end.isMoved = false;
    const last = Math.max(0, inner.offsetHeight - height);
    const pinned = asks && !end.isMoved ? Math.max(motion.scroll.target, asks.offsetTop + asks.offsetHeight + 20 - height) : last;
    const scroll = wanted && chat ? Math.min(last, pinned) : 0;
    if (stands.current && now.loading) return;
    const changes = Math.abs(motion.height.target - height - chrome) >= 0.5 || Math.abs(motion.scroll.target - scroll) >= 0.5;
    if (!changes) return;
    if (wanted) {
      motion.height.target = height + chrome;
      motion.scroll.target = scroll;
      // A conversation that was opened starts at its end. Only what is added to it glides.
      const glides = motion.height.value > chrome + 1 && inner.querySelector('.ask-question[data-new]');
      if (end.on && end.isCut(scroll)) {
        motion.scroll.snap(end.top);
        motion.scroll.target = scroll;
      } else if (!glides || !end.on) motion.scroll.snap(end.on ? scroll : (scroller.current?.scrollTop ?? 0));
      if (stands.current) motion.height.snap(height + chrome);
      stands.current = false;
    } else motion.height.target = 0;
    draw();
    wake();
  }, [draw, wake, end]);

  /** Somebody takes hold of it, so what was only drawn elsewhere is really scrolled there. */
  const grasp = () => {
    const drawn = Number.parseFloat(content.current?.style.translate.split(' ')[1] ?? '');
    if (!drawn || !content.current || !scroller.current) return;
    content.current.style.translate = '';
    scroller.current.scrollTop -= drawn;
    end.put(scroller.current.scrollTop);
  };

  /** Somebody looks back, so nothing moves by itself. */
  const look = (grows = false) => {
    if (!content.current || (!grows && content.current.offsetHeight <= (springs.current?.height.target ?? 0) - around(place?.card, ask.ai) + 0.5))
      return;
    end.on = false;
    grasp();
  };

  const { write, report } = ask;
  // biome-ignore lint/correctness/useExhaustiveDependencies: Each wish opens the bar once.
  useLayoutEffect(() => {
    if (!open || !trigger.current) return;
    if (!shown) {
      const active = document.activeElement;
      returnTo.current = active instanceof HTMLElement && active !== document.body && !layer.current?.contains(active) ? active : null;
      const at = measure(trigger.current, isCard);
      if (!at) return;
      setPlace(at);
      setShown(true);
      const bar = trigger.current.closest<HTMLElement>('.desktop-system-bar');
      if (bar) {
        aside.current = isCard ? [] : asideIn(bar);
        bar.setAttribute('data-ask', one ? 'one' : '');
        bar.inert = true;
      }
    }
    const text = wish.text || early.current;
    early.current = '';
    if (wish.report) report(wish.text, wish.report);
    else if (text) write(text);
    // The small field said that another conversation waits.
    else if (!shown && !waits && elsewhere[0]) ask.openConversation(elsewhere[0].conversation);
  }, [wish, open]);

  useLayoutEffect(() => {
    const motion = springs.current;
    if (!shown || !motion) return;
    if (isCard) {
      motion.height.stiffness = open ? 330 : 430;
      motion.height.damping = open ? 26 : 42;
      motion.left.damping = open ? 29 : 37;
      ring.current?.seat(seat.current, 12);
    }
    if (one) {
      motion.height.stiffness = open ? 340 : 430;
      motion.height.damping = open ? 24 : 38;
      motion.right.stiffness = 380;
      motion.right.damping = 28;
    }
    if (open) {
      draw();
      input.current?.focus({ preventScroll: true });
      motion.left.target = 1;
      if (stands.current) for (const spring of [motion.left, motion.right]) spring.snap(1);
      // The right edge sets off one frame later.
      const later = requestAnimationFrame(() => {
        motion.right.target = 1;
        wake();
      });
      fit();
      wake();
      return () => cancelAnimationFrame(later);
    }
    stands.current = false;
    input.current?.blur();
    setPicking((now) => (now ? 'closing' : now));
    for (const spring of [motion.left, motion.right, motion.height]) spring.target = 0;
    wake();
  }, [open, shown, isCard, one, draw, fit, wake]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: What is shown decides the height.
  useLayoutEffect(() => {
    if (shown) fit();
  }, [shown, ask.view, ask.loading, ask.ai, place, fit]);

  const isLit = ask.lit && (open || !asked);
  const glows = shown && place !== null;
  useLayoutEffect(() => {
    if (!one || !glows || !place || !whole.current) return;
    charge.current ??= new ChargedRing();
    const light = charge.current;
    if (light.element.parentElement !== whole.current) whole.current.append(light.element);
    light.resize(place.width + 24, place.height + place.room + 80);
    draw();
  }, [one, glows, place, draw]);
  useEffect(() => {
    if (!glows) return;
    charge.current?.shine(open ? (ask.lit ? 'work' : 'rest') : 'off');
  }, [glows, open, ask.lit]);
  const typed = useRef('');
  useEffect(() => {
    if (ask.text && ask.text !== typed.current) charge.current?.kick(0.26);
    typed.current = ask.text;
  }, [ask.text]);
  useEffect(() => {
    if (ask.sent) charge.current?.kick(1.3);
  }, [ask.sent]);
  useEffect(() => {
    if (!fieldSeat) return;
    if (isLit && !ring.current) {
      ring.current = new MovingRing();
      ring.current.seat(seat.current ?? fieldSeat.current, 12);
      draw();
    }
    ring.current?.shine(isLit ? (open ? 0.6 : 0.46) : 0);
  }, [isLit, open, fieldSeat, draw]);
  useEffect(
    () => () => {
      ring.current?.dispose();
      ring.current = undefined;
      charge.current?.dispose();
      charge.current = undefined;
    },
    [],
  );
  // The rows rise one after another while the card opens, and never again while somebody types.
  useEffect(() => {
    if (!shown) return setEnters(true);
    const timer = window.setTimeout(() => setEnters(false), 600);
    return () => window.clearTimeout(timer);
  }, [shown]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: Each question that is sent flies once.
  useLayoutEffect(() => {
    const bubble = [...(content.current?.querySelectorAll<HTMLElement>('.ask-question[data-new]') ?? [])].at(-1);
    const from = input.current;
    if (!ask.sent || !bubble || !from || !layer.current) return;
    land();
    end.on = true;
    end.isMoved = false;
    fit();
    if (prefersReducedMotion()) return;
    const ghost = bubble.cloneNode(true) as HTMLElement;
    const { width, height } = bubble.getBoundingClientRect();
    const field = from.getBoundingClientRect();
    const style = getComputedStyle(bubble);
    const size = Number.parseFloat(getComputedStyle(from).fontSize) / Number.parseFloat(style.fontSize);
    const line = Number.parseFloat(style.lineHeight) || Number.parseFloat(style.fontSize) * 1.5;
    ghost.classList.add('ask-flight');
    ghost.setAttribute('aria-hidden', 'true');
    ghost.style.setProperty('--chat-said', style.getPropertyValue('--chat-said'));
    ghost.style.width = `${width}px`;
    ghost.style.height = `${height}px`;
    layer.current.append(ghost);
    bubble.style.opacity = '0';
    const x = new Spring(0, 190, 24);
    const y = new Spring(0, 240, 25);
    x.target = 100;
    y.target = 100;
    flight.current = {
      ghost,
      bubble,
      from: new DOMRect(
        field.left - Number.parseFloat(style.paddingLeft) * size,
        field.top + field.height / 2 - (Number.parseFloat(style.paddingTop) + line / 2) * size,
      ),
      size,
      x,
      y,
    };
    draw();
    wake();
  }, [ask.sent]);
  useEffect(() => {
    if (!shown || !content.current) return;
    const watch = new ResizeObserver(fit);
    watch.observe(content.current);
    const resize = () => {
      const at = trigger.current && measure(trigger.current, isCard);
      if (at) setPlace(at);
      draw();
    };
    window.addEventListener('resize', resize);
    window.visualViewport?.addEventListener('resize', resize);
    window.visualViewport?.addEventListener('scroll', resize);
    return () => {
      watch.disconnect();
      window.removeEventListener('resize', resize);
      window.visualViewport?.removeEventListener('resize', resize);
      window.visualViewport?.removeEventListener('scroll', resize);
    };
  }, [shown, fit, draw, trigger, isCard]);
  useEffect(
    () => () => {
      if (springs.current) cancelAnimationFrame(springs.current.frame);
      land();
      const bar = document.querySelector<HTMLElement>('.desktop-system-bar[data-ask]');
      if (!bar) return;
      bar.removeAttribute('data-ask');
      bar.inert = false;
    },
    [land],
  );

  const away = useRef(onClose);
  away.current = onClose;
  useEffect(() => {
    if (!open || !shown) return;
    // The document hears a key before the window, where Escape would leave the page.
    const dismiss = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || isComposingInput(event)) return;
      if (event.target instanceof Element && event.target.closest('[role="dialog"]:not(.ask-models)')) return;
      event.preventDefault();
      const { ask: now } = current.current;
      if (layer.current?.querySelector('.ask-models[data-open]')) {
        setPicking('closing');
        input.current?.focus({ preventScroll: true });
      } else if (!((now.doing?.stage === 'asking' || now.deleting) && now.back())) away.current();
    };
    const still = (event: WheelEvent | TouchEvent) => {
      if (event.ctrlKey || ('touches' in event && event.touches.length > 1)) return;
      if (event.target instanceof Element && event.target.closest('.ask-scroll, .ask-model-list, [role="menu"], [role="dialog"]:not(.ask-models)'))
        return;
      const room = event.target instanceof Element ? event.target.closest('.ask-card-models .ask-models-body') : null;
      if (room && room.scrollHeight > room.clientHeight) return;
      event.preventDefault();
    };
    const options = { capture: true, passive: false };
    document.addEventListener('keydown', dismiss);
    window.addEventListener('wheel', still, options);
    window.addEventListener('touchmove', still, options);
    return () => {
      document.removeEventListener('keydown', dismiss);
      window.removeEventListener('wheel', still, true);
      window.removeEventListener('touchmove', still, true);
    };
  }, [open, shown]);

  const keys = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (isComposingInput(event.nativeEvent)) return;
    if (event.key === 'Enter') {
      event.preventDefault();
      if (event.repeat) return;
      if (event.metaKey || event.ctrlKey) {
        if (ask.ai) ask.askNow();
      } else ask.enter();
    } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      if (ask.view === 'chat') return;
      event.preventDefault();
      ask.move(event.key === 'ArrowDown' ? 1 : -1);
    } else if (event.key === 'Backspace' && !event.currentTarget.value && !event.repeat && ask.view === 'earlier') {
      event.preventDefault();
      ask.fresh();
    }
  };
  useEffect(() => {
    if (ask.view !== 'chat') document.getElementById(`${id}-rows-${ask.selected}`)?.scrollIntoView({ block: 'nearest' });
  }, [ask.selected, ask.view, id]);

  const isPicking = picking !== false;
  useLayoutEffect(() => {
    const box = whole.current?.getBoundingClientRect();
    const button = pick.current?.getBoundingClientRect();
    if (!isPicking || !place?.card || !box || !button) return;
    const view = window.visualViewport;
    const top = view?.offsetTop ?? 0;
    setPickAt(
      pickerPlace(button, {
        isPhone: place.card.isPhone,
        right: place.card.isPhone ? place.card.left + place.card.width : button.right,
        width: window.innerWidth,
        top,
        bottom: top + (view?.height ?? window.innerHeight),
      }),
    );
  }, [isPicking, place]);

  const removal = ask.removing ? (
    <UninstallDialog anchor={trigger} menuItem={trigger} info={ask.removing} isOpen={!shown} onClose={ask.removed} />
  ) : null;
  if (!shown || !place)
    return (
      <>
        {watchers}
        {removal}
        <AskCall field={trigger} asking={open ? none : waitingFor} onOpen={onOpen} onShow={setAsking} />
      </>
    );

  const listed = ask.view !== 'chat' && !ask.doing;
  const models = picking !== false && ask.choice;
  const problem = ask.view === 'chat' ? undefined : (ask.problem ?? (ask.usesAi ? ask.missing : undefined));
  const { mark, field } = place;
  const said = ask.doing
    ? `${ask.doing.label}. ${ask.doing.detail}${ask.doing.stage === 'asking' ? `. Press Enter to ${ask.doing.yes.toLowerCase()}, Escape to go back.` : ''}`
    : listed && ask.text.trim()
      ? ask.rows.length
        ? `${ask.rows.length} ${ask.rows.length === 1 ? 'result' : 'results'}. ${ask.rows[ask.selected]?.label ?? ''}`
        : ask.empty
      : ask.view === 'chat' && ask.lit
        ? 'Orbis is working on an answer'
        : '';
  const query = (
    <input
      ref={input}
      value={ask.text}
      role="combobox"
      aria-label={ask.ai ? 'Search or ask' : 'Search Orbis'}
      aria-expanded={listed && ask.rows.length > 0}
      aria-controls={`${id}-rows`}
      aria-autocomplete="list"
      data-focus-surface="parent"
      aria-activedescendant={listed && ask.rows.length ? `${id}-rows-${ask.selected}` : undefined}
      placeholder={
        ask.working && !isCard
          ? (ask.step ?? (ask.waits ? 'Waiting for you' : 'Working on it'))
          : ask.view === 'chat'
            ? 'Ask something else'
            : wish.scope === 'apps'
              ? 'Search apps'
              : ask.ai
                ? 'Search or ask'
                : 'Search'
      }
      maxLength={8000}
      autoComplete="off"
      autoCorrect="off"
      autoCapitalize="none"
      spellCheck={false}
      enterKeyHint={ask.usesAi ? 'send' : 'go'}
      onChange={(event) => ask.write(event.target.value)}
      onKeyDown={keys}
    />
  );
  const contextButton = ask.context ? (
    <AskContext context={ask.context} open={counting} busy={ask.working} onOpen={setCounting} compacting={ask.compacting} onCompact={ask.compact} />
  ) : null;
  const modelButton = ask.ai ? (
    <AskModelButton
      choice={ask.shown}
      mode={ask.mode}
      open={picking === 'open'}
      disabled={!ask.choice}
      buttonRef={pick}
      onOpen={(next, key) => {
        setByKey(key);
        setPicking(next ? 'open' : 'closing');
      }}
    />
  ) : null;
  const goButton =
    ask.working && !ask.text.trim() ? (
      <button
        type="button"
        className="ask-go"
        aria-label="Stop"
        disabled={ask.stopping}
        onMouseDown={(event) => event.preventDefault()}
        onClick={ask.stop}
      >
        <IconPlayerStopFilled size={20} aria-hidden="true" />
      </button>
    ) : (
      <button
        type="button"
        className="ask-go"
        aria-label="Send"
        data-on={(ask.usesAi && ask.text.trim() !== '') || undefined}
        onMouseDown={(event) => event.preventDefault()}
        onClick={ask.askNow}
      >
        <IconArrowUp size={20} stroke={2.4} aria-hidden="true" />
      </button>
    );
  const tools = (
    <div className="ask-tools">
      <button type="button" aria-label="New question" onMouseDown={(event) => event.preventDefault()} onClick={ask.fresh}>
        <IconMessagePlus size={18} aria-hidden="true" />
      </button>
      {ask.hasEarlier ? (
        <button type="button" aria-label="Earlier questions" onMouseDown={(event) => event.preventDefault()} onClick={ask.earlier}>
          <IconHistory size={18} aria-hidden="true" />
        </button>
      ) : null}
    </div>
  );
  const askRow = isCard && ask.view === 'search' && ask.rows.at(-1)?.act.kind === 'ask' ? ask.rows.at(-1) : undefined;
  const listRows = askRow ? ask.rows.slice(0, -1) : ask.rows;
  const panelBody = (
    <div ref={panel} className="ask-panel" data-piece="body">
      {/* biome-ignore lint/a11y/noStaticElementInteractions: It only notices that somebody looks back. */}
      <div
        ref={scroller}
        className="ask-scroll"
        onWheel={({ deltaY, ctrlKey, currentTarget }) => {
          if (ctrlKey) return;
          // At the end there is nothing left to scroll, however long the momentum still runs.
          if (deltaY < 0 || currentTarget.scrollHeight - currentTarget.scrollTop - currentTarget.clientHeight >= 1) {
            end.touch(performance.now());
            grasp();
          }
          if (deltaY < 0) look();
        }}
        onTouchMove={() => look()}
        onPointerMove={({ target, pointerType }) =>
          end.aim(pointerType === 'mouse' && target instanceof Element ? target.closest<HTMLButtonElement>('.ask-answers button') : null)
        }
        onPointerLeave={() => end.aim(null)}
        onPointerDown={({ target, currentTarget }) => target === currentTarget && look()}
        onClickCapture={({ target }) => {
          const folds = target instanceof Element && target.closest('[aria-expanded]');
          if (!folds) return;
          // What somebody folds away gives its room back.
          reached.current = 0;
          if (folds.ariaExpanded === 'false') look(!ask.working);
        }}
        onKeyDown={({ key }) => /^(?:ArrowUp|PageUp|Home)$/.test(key) && look()}
        onScroll={({ currentTarget }) => {
          const motion = springs.current;
          const { scrollTop, scrollHeight, clientHeight } = currentTarget;
          const followed = end.on;
          if (!end.scrolled(scrollTop, scrollHeight - scrollTop - clientHeight, performance.now()) || !motion) return;
          grasp();
          if (!followed || !end.on) motion.scroll.snap(scrollTop);
          if (end.on) fit();
        }}
      >
        <div ref={content} className="ask-content">
          {ask.view === 'chat' && !isCard ? tools : null}
          {ask.doing ? (
            <AskDoing doing={ask.doing} onYes={ask.yes} onNo={ask.no} />
          ) : ask.deleting ? (
            <AskDoing
              doing={{
                stage: 'asking',
                label: `Delete “${ask.deleting.title}”?`,
                detail: ask.deleteProblem ?? 'It is deleted from this server. The AI company may keep what was sent to it.',
                icon: <IconTrash size={20} aria-hidden="true" />,
                yes: 'Delete',
              }}
              onYes={ask.deleteYes}
              onNo={ask.deleteNo}
            />
          ) : ask.view === 'chat' ? (
            <AskChat
              messages={ask.messages}
              queued={ask.queued}
              running={ask.working}
              sent={ask.sent || undefined}
              from={ask.from}
              deciding={ask.deciding}
              problem={ask.problem}
              nameOf={ask.nameOf}
              names={ask.names}
              openerOf={ask.openerOf}
              onPage={ask.openPage}
              onDecide={ask.decide}
              onClaim={ask.claim}
              onAnswer={ask.answer}
              onSend={ask.sendNow}
              onSteer={ask.steer}
              onReply={ask.send}
              onTakeBack={ask.takeBack}
              reveal={ask.reveal}
            />
          ) : isCard && listRows.length ? (
            <AskResults
              id={`${id}-rows`}
              label={ask.view === 'earlier' ? 'Earlier questions' : 'Results'}
              rows={listRows}
              selected={ask.selected}
              hasBest={ask.view === 'search' && ask.text.trim() !== ''}
              heading={ask.view === 'earlier' ? 'Earlier questions' : !ask.text.trim() && listRows[0]?.short ? 'Recent' : undefined}
              owns={askRow ? `${id}-rows-${listRows.length}` : undefined}
              onRun={ask.run}
              onAct={ask.act}
            />
          ) : !isCard && ask.rows.length ? (
            <AskList
              id={`${id}-rows`}
              label={ask.view === 'earlier' ? 'Earlier questions' : 'Results'}
              rows={ask.rows}
              selected={ask.selected}
              hint={ask.text.trim() ? 'ask' : undefined}
              onRun={ask.run}
            />
          ) : (
            <p className="ask-empty">{ask.empty}</p>
          )}
          {problem ? (
            <div className="ask-missing">
              <p role="alert">{problem}</p>
              <button type="button" onClick={ask.openSettings}>
                Open settings
              </button>
            </div>
          ) : null}
        </div>
      </div>
    </div>
  );
  const modelMenu = models ? (
    <AskModels
      programs={ask.programs}
      choice={models}
      mode={ask.mode}
      allowsFull={ask.allowsFull}
      allowsUnattended={ask.allowsUnattended}
      paired={ask.paired}
      favourites={ask.favourites}
      open={picking === 'open'}
      byKey={byKey}
      button={pick}
      onChoose={ask.choose}
      onMode={ask.chooseMode}
      onFavourite={ask.favour}
      onClose={() => {
        setPicking('closing');
        input.current?.focus({ preventScroll: true });
      }}
      onGone={() => setPicking(false)}
    />
  ) : null;
  return createPortal(
    // biome-ignore lint/a11y/noStaticElementInteractions: It only notices that the focus or a press went elsewhere.
    <div
      ref={layer}
      className="ask-layer"
      data-card={isCard || undefined}
      data-one={one || undefined}
      data-enters={(isCard && enters) || undefined}
      data-open={open || undefined}
      data-ai={ask.ai || undefined}
      data-local={(ask.text.trim() !== '' && !ask.usesAi) || undefined}
      data-working={ask.lit || undefined}
      style={
        {
          '--bar-left': `${place.left}px`,
          '--bar-top': `${place.top}px`,
          '--bar-width': `${place.width}px`,
          '--bar-height': `${place.height}px`,
          '--bar-round': `${place.radius}px`,
          '--ask-room': `${place.room}px`,
          '--mark-left': `${mark.left}px`,
          '--mark-size': `${mark.size}px`,
          '--field-icon': `${field.icon}px`,
          '--field-label': `${field.label ?? 0}px`,
          ...(place.card && {
            '--card-width': `${place.card.width}px`,
            '--card-inset': `${place.card.inset}px`,
            '--card-edge': `${place.card.edge}px`,
            '--card-title': place.card.isPhone ? '18px' : '24px',
            '--card-hero': place.card.isPhone ? '52px' : '64px',
            '--field-height': `${place.card.from.height}px`,
            '--models-width': place.card.isPhone ? `${place.card.width}px` : '500px',
          }),
        } as CSSProperties
      }
      onBlur={(event) => {
        const next = event.relatedTarget;
        if (
          !open ||
          !(next instanceof Element) ||
          layer.current?.contains(next) ||
          next.closest('[role="dialog"], [role="menu"], .orbis-notifications')
        )
          return;
        onClose();
      }}
      onPointerDownCapture={(event) => {
        if (picking === 'open' && event.target instanceof Element && !event.target.closest('.ask-models, .ask-pick, .ask-context'))
          setPicking('closing');
      }}
    >
      <div
        ref={dim}
        className="ask-dim"
        aria-hidden="true"
        style={
          place.card || one
            ? undefined
            : {
                clipPath: `path(evenodd, "M0 0H${window.innerWidth}V${window.innerHeight}H0ZM${place.left + place.radius} ${place.top}h${place.width - 2 * place.radius}a${place.radius} ${place.radius} 0 0 1 ${place.radius} ${place.radius}v${place.height - 2 * place.radius}a${place.radius} ${place.radius} 0 0 1 ${-place.radius} ${place.radius}h${2 * place.radius - place.width}a${place.radius} ${place.radius} 0 0 1 ${-place.radius} ${-place.radius}v${2 * place.radius - place.height}a${place.radius} ${place.radius} 0 0 1 ${place.radius} ${-place.radius}z")`,
              }
        }
        onPointerDown={(event) => {
          event.preventDefault();
          onClose();
        }}
      />
      {place.card ? (
        <search ref={whole} className="ask-card">
          <span className="ask-card-shade" data-piece="shade" aria-hidden="true" />
          <span className="workspace-widget-material bar-glass" data-piece="glass" aria-hidden="true" />
          <span className="ask-card-chip" data-piece="chip" aria-hidden="true" />
          <span className="ask-card-face" data-piece="face" data-phone={place.card.isPhone || undefined} aria-hidden="true">
            {card?.face}
          </span>
          <div className="ask-card-clip">
            <span className="ask-card-lens" data-piece="lens" aria-hidden="true">
              <IconSearch size={20} />
            </span>
            <div className="ask-card-title" data-piece="title">
              {query}
            </div>
            <div className="ask-card-end" data-piece="end">
              {ask.ai && (ask.view === 'chat' || ask.working) ? (
                goButton
              ) : (
                <button type="button" className="bar-cap" aria-label="Close" onMouseDown={(event) => event.preventDefault()} onClick={onClose}>
                  esc
                </button>
              )}
            </div>
            {panelBody}
            <footer className="ask-card-foot" data-piece="foot">
              {ask.ai ? (
                <>
                  {askRow ? (
                    <button
                      id={`${id}-rows-${listRows.length}`}
                      type="button"
                      role="option"
                      tabIndex={-1}
                      className="ask-card-question"
                      aria-selected={ask.selected === listRows.length}
                      aria-label={ask.text.trim() ? `Ask Orbis about “${ask.text.trim()}”` : `Ask Orbis: ${ask.suggestion}`}
                      onMouseDown={(event) => event.preventDefault()}
                      onClick={() => ask.run(listRows.length)}
                    >
                      <span className="ask-card-tile">
                        <OrbisLogo size={20} plain />
                      </span>
                      <span>
                        {ask.text.trim() ? (
                          `Ask Orbis about “${ask.text.trim()}”`
                        ) : (
                          <>
                            Ask Orbis<em>{ask.suggestion}</em>
                          </>
                        )}
                      </span>
                    </button>
                  ) : (
                    tools
                  )}
                  <span className="ask-card-more">
                    {askRow ? (
                      ask.hasEarlier ? (
                        <button
                          type="button"
                          className="ask-card-history"
                          aria-label="Earlier questions"
                          onMouseDown={(event) => event.preventDefault()}
                          onClick={ask.earlier}
                        >
                          <IconHistory size={18} aria-hidden="true" />
                        </button>
                      ) : null
                    ) : (
                      contextButton
                    )}
                    {modelButton}
                    {askRow && !place.card.isPhone ? <kbd className="bar-cap">{isApple ? '⌘↵' : 'Ctrl ↵'}</kbd> : null}
                  </span>
                </>
              ) : null}
            </footer>
          </div>
          <span className="ask-card-edge" data-piece="edge" aria-hidden="true" />
          <span ref={seat} className="bar-ring-seat" aria-hidden="true" />
        </search>
      ) : (
        <search ref={whole} className="ask-bar">
          {one ? <span ref={piece} className="ask-piece" aria-hidden="true" /> : null}
          <span className="ask-glide" aria-hidden="true" />
          {one ? null : <AskRing on={ask.lit && open} radius={place.radius} />}
          <span className="ask-rest" aria-hidden="true">
            <IconSearch size={20} />
            {field.label === null ? null : <span>{ask.ai ? 'Search or ask' : 'Search'}</span>}
          </span>
          <span className="ask-bar-mark" data-new={!mark.seen || undefined}>
            <AskMark size={mark.size} lit={ask.lit} />
          </span>
          <div className="ask-field">
            <span className="ask-query">{query}</span>
            {contextButton}
            {modelButton}
            {ask.ai ? goButton : null}
          </div>
        </search>
      )}
      {isCard ? null : panelBody}
      {modelMenu && isCard && pickAt ? (
        <div
          className="ask-card-models"
          data-up={pickAt.isUp || undefined}
          style={{ right: pickAt.right, top: pickAt.top, '--models-room': `${pickAt.room}px` } as CSSProperties}
        >
          {modelMenu}
        </div>
      ) : isCard ? null : (
        modelMenu
      )}
      <output className="visually-hidden" aria-live="polite">
        {said}
      </output>
    </div>,
    document.body,
  );
}
