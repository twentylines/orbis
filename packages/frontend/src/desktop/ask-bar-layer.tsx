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
  type RefObject,
} from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { isComposingInput } from '@/lib/keyboard-input';
import { AskCall } from '@/modules/ask/ask-call';
import { type Asking, useWatched } from '@/modules/ask/ask-watch';
import type { useResumes } from '@/modules/ask/use-resumes';
import { AskChat } from '@/modules/ask/ask-chat';
import { AskContext } from '@/modules/ask/ask-context';
import { AskDoing } from '@/modules/ask/ask-doing';
import { AskFileStrip, AttachGlyph, useFileDrop, useFilePicker } from '@/modules/ask/ask-files';
import { AskList } from '@/modules/ask/ask-list';
import { AskMark } from '@/modules/ask/ask-mark';
import { AskModelButton, AskModels } from '@/modules/ask/ask-picker';
import { AskRing } from '@/modules/ask/ask-ring';
import { Turning } from '@/modules/ask/ask-turning';
import { useAsk } from '@/modules/ask/use-ask';
import { useAppContext } from '@/context/app-context';
import { dropConversation, keepConversation } from '@/modules/ask/ask-kept';
import '@/modules/ask/ask.css';
import { UninstallDialog } from '@/modules/app/components/dialogs/uninstall-dialog/uninstall-dialog';
import type { AskNews, AskWish } from './ask-bar';
import { useOptionalBar } from './bar-context';
import { roomBetweenBars, themeBars } from './bar-room';
import './ask-bar.css';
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
  field: { left: number; right: number; top: number; radius: number; icon: number; label: number | null };
  /** The whole bar, which stays bright. */
  bar: { left: number; top: number; width: number; height: number; radius: number };
  /** The bar of a theme can be anything, so it opens on glass of its own. */
  apart?: true;
  /** The mark of Orbis at rest. A bar without one shows it only while it is open. */
  mark: { left: number; size: number; seen: boolean };
};

type Aside = { style: CSSStyleDeclaration; side: -1 | 0 | 1 | 'fades' };
/** What the bar holds steps aside, each side with its own edge of the growing field. The glass in the middle stretches. */
const asideIn = (bar: HTMLElement) =>
  (
    [
      [':scope > .desktop-brand > :not(.orbis-logo), :scope > .desktop-current', -1],
      [':scope > .desktop-system-material', 0],
      [':scope > .bar-dots', 'fades'],
      [
        // The field itself is drawn by the layer until it is back in its place.
        '.desktop-system-actions > :not(.desktop-toolbar-action), .desktop-toolbar-content:not(:has(> .desktop-search-trigger)) > *',
        1,
      ],
    ] as const
  ).flatMap(([selector, side]) => [...bar.querySelectorAll<HTMLElement>(selector)].map(({ style }): Aside => ({ style, side })));

const softest = 10;
/** What goes loses its edges as well, so nothing sharp stands behind the field that passes over it. */
function soften(item: CSSStyleDeclaration, gone: number) {
  const away = clamp(gone);
  item.opacity = (1 - away).toFixed(3);
  item.filter = away && document.documentElement.dataset.orbisEffects !== 'low' ? `blur(${(away * softest).toFixed(2)}px)` : '';
}

const widest = 640;
const barOf = (trigger: HTMLElement | null) => trigger?.closest<HTMLElement>(`.desktop-system-bar, ${themeBars}`) ?? null;
const floorOf = (inside: HTMLElement) => {
  const view = window.visualViewport;
  return Math.min(roomBetweenBars(inside).bottom, view ? view.offsetTop + view.height : window.innerHeight);
};

/** Over the field where it stands near the top, otherwise in the upper part of the screen. */
function measureApart(trigger: HTMLElement): Place {
  const field = trigger.getBoundingClientRect();
  const { innerWidth, innerHeight } = window;
  const seen = field.width > 0 && field.height > 0;
  const here = seen && field.top >= 0 && field.top + field.height / 2 < innerHeight / 3;
  const edge = innerWidth <= 760 ? 10 : 12;
  const width = Math.min(widest, innerWidth - edge * 2);
  const height = 52;
  const left = clamp(here ? field.left + field.width / 2 - width / 2 : (innerWidth - width) / 2, edge, innerWidth - edge - width);
  const top = here ? Math.max(8, field.top + (field.height - height) / 2) : Math.round(Math.max(16, innerHeight * 0.14));
  const own = here ? field : new DOMRect(left + width * 0.3, top, width * 0.4, height);
  const box = { left, top, width, height, radius: 16 };
  const icon = seen && here ? trigger.querySelector('svg')?.getBoundingClientRect() : undefined;
  return {
    ...box,
    bar: box,
    apart: true,
    room: Math.max(120, floorOf(trigger) - top - height - gap * 2),
    field: {
      left: Math.max(0, own.left - left),
      right: Math.max(0, left + width - own.right),
      top: Math.max(0, own.top - top),
      radius: Number.parseFloat(getComputedStyle(trigger).borderTopLeftRadius) || 12,
      icon: (icon?.width ? icon.left : own.left + 12) - left,
      label: null,
    },
    mark: { left: 15, size: 26, seen: false },
  };
}

function measure(trigger: HTMLElement): Place | null {
  const bar = trigger.closest<HTMLElement>('.desktop-system-bar');
  if (!bar) return measureApart(trigger);
  const box = bar.getBoundingClientRect();
  const field = trigger.getBoundingClientRect();
  const icon = trigger.querySelector('svg')?.getBoundingClientRect();
  const text = trigger.querySelector(':scope > span:not(.ask-mark)');
  const label = text?.getBoundingClientRect();
  const logo = bar.querySelector('.desktop-brand .orbis-logo')?.getBoundingClientRect();
  const floor = floorOf(trigger);
  const seen = Boolean(logo?.width);
  const radius = Number.parseFloat(getComputedStyle(trigger).borderTopLeftRadius) || 11;
  const whole = {
    left: box.left,
    top: box.top,
    width: box.width,
    height: box.height,
    radius: Number.parseFloat(getComputedStyle(bar).borderTopLeftRadius) || 18,
  };
  return {
    ...whole,
    bar: whole,
    room: Math.max(120, floor - box.bottom - gap * 2),
    field: {
      left: field.left - box.left,
      right: box.right - field.right,
      top: field.top - box.top,
      radius,
      icon: icon ? icon.left - box.left : field.left - box.left + 10,
      label: label && text && label.width && getComputedStyle(text).opacity !== '0' ? label.left - box.left : null,
    },
    mark: { left: seen && logo ? logo.left - box.left : 15, size: 28, seen },
  };
}

const none: readonly Asking[] = [];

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
}) {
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
  const strip = useRef<HTMLDivElement>(null);
  const returnTo = useRef<HTMLElement | null>(null);
  const [end] = useState(() => new Follow());
  /** The height this conversation already had. */
  const reached = useRef(0);
  const flight = useRef<Flight>(undefined);
  const ask = useAsk({ open: open && shown, scope: wish.scope, onLeave: onClose, first, resumes: resumes.first });
  const { working, waits, step, view } = ask;
  const addFiles = (files: Iterable<File>) => {
    ask.addFiles(files);
    input.current?.focus({ preventScroll: true });
  };
  const picker = useFilePicker(addFiles);
  const { over, drop, onPaste } = useFileDrop(addFiles, ask.ai);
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
  const news = open ? undefined : asked ? call : view !== 'chat' || !ask.isLoaded ? undefined : working ? (step ?? 'Working on it') : 'Answer ready';
  const isWorking = working && asked === undefined;
  useEffect(() => onNews(news ? { text: news, working: isWorking, answer } : undefined), [news, isWorking, answer, onNews]);
  // The field closes into what it says then, and opens out of what it said before.
  const told = useRef(news);
  if (!open) told.current = news;
  const { user } = useAppContext();
  const looked = open && view === 'chat' ? ask.current : null;
  useEffect(() => {
    if (!looked) return;
    keepConversation('open', user.id, looked);
    return () => dropConversation('open', user.id, looked);
  }, [looked, user.id]);
  /** What a reload interrupted stands there at once, it does not open again. */
  const stands = useRef(first !== undefined);
  const current = useRef({ ask, open, place });
  current.current = { ask, open, place };

  const inBar = useOptionalBar() !== null;

  const springs = useRef<{ left: Spring; right: Spring; height: Spring; strip: Spring; scroll: Spring; frame: number; last: number }>(null);
  springs.current ??= {
    left: new Spring(0, 430, 29),
    right: new Spring(0, 300, 25),
    height: new Spring(0, 430, 29),
    strip: new Spring(0, 430, 29),
    scroll: new Spring(0, 260, 32),
    frame: 0,
    last: 0,
  };

  const draw = useCallback(() => {
    const motion = springs.current;
    const { place: at, open: wanted } = current.current;
    const element = layer.current;
    if (!motion || !at || !element) return;
    // Below zero the field is a little narrower than at rest, so it bounces when it closes as it does when it opens.
    const left = motion.left.value;
    const right = motion.right.value;
    const over = wanted ? 1 + (Math.max(0, left - 1) + Math.max(0, right - 1)) * 0.12 : 1;
    const { field: from } = at;
    const pixels = (value: number) => `${value.toFixed(2)}px`;
    // Only what moves gets the values. On the whole layer they would restyle every row in every frame.
    if (dim.current) dim.current.style.opacity = String(clamp(left));
    const style = whole.current?.style;
    if (!style || !whole.current) return;
    style.setProperty('--ask-left', left.toFixed(4));
    style.scale = `${over.toFixed(5)} 1`;
    style.setProperty('--glide-left', pixels(Math.max(0, mix(from.left, 0, left))));
    style.setProperty('--glide-right', pixels(Math.max(0, mix(from.right, 0, right))));
    style.setProperty('--glide-top', pixels(Math.max(0, mix(from.top, 0, Math.min(1, left)))));
    style.setProperty('--glide-radius', pixels(mix(from.radius, at.radius, clamp(left))));
    for (const { style: item, side } of aside.current) {
      if (!side) {
        item.scale = `${over.toFixed(5)} 1`;
        continue;
      }
      if (side === 'fades') {
        soften(item, left * 2.2);
        continue;
      }
      const gone = side < 0 ? left : right;
      soften(item, gone * 2.6);
      item.translate = `${(gone * side * 46).toFixed(2)}px`;
    }
    if (panel.current) {
      const height = Math.max(0, motion.height.value);
      const above = Math.max(0, motion.strip.value);
      const whole = height + above;
      panel.current.style.height = pixels(whole);
      panel.current.style.opacity = String(clamp(whole / 18));
      panel.current.style.visibility = whole < 0.5 ? 'hidden' : 'visible';
      if (strip.current) strip.current.style.height = pixels(above);
      const room = scroller.current;
      const inner = content.current;
      if (room && inner) {
        const tall = Math.max(height, motion.height.target);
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
    const bar = barOf(trigger.current);
    if (bar) {
      bar.removeAttribute('data-ask');
      bar.removeAttribute('data-ask-ends');
      bar.inert = false;
      for (const { style } of aside.current) for (const name of ['opacity', 'filter', 'translate', 'scale']) style.removeProperty(name);
      aside.current = [];
    }
    const { activeElement } = document;
    const inside = !activeElement || activeElement === document.body || layer.current?.contains(activeElement);
    // The small field is back already, and both at once would light up for a frame.
    if (whole.current) whole.current.style.visibility = 'hidden';
    setShown(false);
    setPicking(false);
    setCounting(false);
    reached.current = 0;
    end.on = true;
    current.current.ask.closed();
    if (!inside) return;
    const back = returnTo.current;
    (back?.isConnected && !back.closest('[inert], [hidden]') ? back : trigger.current)?.focus({ preventScroll: true });
  }, [trigger, end]);

  const wake = useCallback(() => {
    const motion = springs.current;
    if (!motion || motion.frame) return;
    motion.last = performance.now();
    const tick = (now: number) => {
      const seconds = frameSeconds(now, motion.last);
      motion.last = now;
      const still = prefersReducedMotion();
      let busy = false;
      for (const spring of [motion.left, motion.right, motion.height, motion.strip]) busy = spring.step(seconds, still) || busy;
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
      const rests = ({ value, velocity }: Spring) => Math.abs(value) < 0.002 && Math.abs(velocity) < 0.08;
      const flat = !current.current.open && rests(motion.left) && rests(motion.right) && motion.height.value < 0.5 && motion.strip.value < 0.5;
      motion.frame = busy && !flat ? requestAnimationFrame(tick) : 0;
      if (!motion.frame && !current.current.open) {
        for (const spring of [motion.left, motion.right, motion.height, motion.strip, motion.scroll]) spring.snap(0);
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
    const chat = now.view === 'chat';
    const above = wanted ? (strip.current?.firstElementChild instanceof HTMLElement ? strip.current.firstElementChild.offsetHeight : 0) : 0;
    const room = at ? at.room - above : 0;
    const question = [...inner.querySelectorAll<HTMLElement>('.ask-question:not([data-waits])')].at(-1);
    // The buttons are 32 px high and stand on the line that the first line of the question stands on.
    const beside = `${question ? question.offsetTop + (Math.min(question.offsetHeight, 40) - 32) / 2 : 16}px`;
    const before = inner.style.getPropertyValue('--ask-tools');
    if (before !== beside) {
      inner.style.setProperty('--ask-tools', beside);
      if (before && !prefersReducedMotion())
        inner.querySelector('.ask-tools')?.animate?.({ opacity: [0, 1], scale: ['0.8', '1'] }, { duration: 230, easing: 'cubic-bezier(.16,1,.3,1)' });
    }
    if (!chat) {
      reached.current = 0;
      end.on = true;
    } else if (wanted && at && !now.loading) reached.current = Math.min(room, Math.max(reached.current, inner.offsetHeight));
    const least = chat ? (now.loading ? motion.height.target : reached.current) : 0;
    const height = wanted && at && !now.isBare ? Math.min(room, Math.max(least, inner.offsetHeight)) : 0;
    // What waits for an answer stays where it can be pressed, whatever is still written below it.
    const asks = [...inner.querySelectorAll<HTMLElement>('.ask-permission[data-asks], .ask-asks:has(> .ask-request)')].find(
      ({ offsetTop }) => !question || offsetTop > question.offsetTop,
    );
    if (!asks) end.isMoved = false;
    const last = Math.max(0, inner.offsetHeight - height);
    const pinned = asks && !end.isMoved ? Math.max(motion.scroll.target, asks.offsetTop + asks.offsetHeight + 20 - height) : last;
    const scroll = wanted && chat ? Math.min(last, pinned) : 0;
    if (stands.current && now.loading) return;
    if (motion.strip.target !== above) {
      motion.strip.target = above;
      wake();
    }
    const changes = Math.abs(motion.height.target - height) >= 0.5 || Math.abs(motion.scroll.target - scroll) >= 0.5;
    if (!changes) return;
    if (wanted) {
      motion.height.target = height;
      motion.scroll.target = scroll;
      // A conversation that was opened starts at its end. Only what is added to it glides.
      const glides = motion.height.value > 1 && inner.querySelector('.ask-question[data-new]');
      if (end.on && end.isCut(scroll)) {
        motion.scroll.snap(end.top);
        motion.scroll.target = scroll;
      } else if (!glides || !end.on) motion.scroll.snap(end.on ? scroll : (scroller.current?.scrollTop ?? 0));
      if (stands.current) motion.height.snap(height);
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
    if (!content.current || (!grows && content.current.offsetHeight <= (springs.current?.height.target ?? 0) + 0.5)) return;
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
      const at = measure(trigger.current);
      if (!at) return;
      setPlace(at);
      setShown(true);
      const bar = barOf(trigger.current);
      if (bar) {
        aside.current = at.apart ? [] : asideIn(bar);
        bar.setAttribute('data-ask', '');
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
    const around = barOf(trigger.current);
    if (around) {
      around.toggleAttribute('data-ask-ends', !open);
      // While it closes, everything in the bar can be pressed again already.
      around.inert = open;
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
    for (const spring of [motion.left, motion.right, motion.height, motion.strip]) spring.target = 0;
    wake();
  }, [open, shown, draw, fit, wake, trigger]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: What is shown decides the height.
  useLayoutEffect(() => {
    if (shown) fit();
  }, [shown, ask.view, ask.loading, ask.ai, ask.files.length, ask.isBare, place, fit]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: Each question that is sent flies once.
  useLayoutEffect(() => {
    const bubble = [...(content.current?.querySelectorAll<HTMLElement>('.ask-question[data-new]') ?? [])].at(-1);
    const from = input.current;
    if (!ask.sent) return;
    land();
    end.on = true;
    end.isMoved = false;
    fit();
    if (!ask.sent.text || !bubble || !from || !layer.current || prefersReducedMotion()) return;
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
      const at = trigger.current && measure(trigger.current);
      if (at) {
        barOf(trigger.current)?.setAttribute('data-ask', '');
        setPlace(at);
      }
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
  }, [shown, fit, draw, trigger]);
  useEffect(
    () => () => {
      if (springs.current) cancelAnimationFrame(springs.current.frame);
      land();
      const bar = document.querySelector<HTMLElement>(`.desktop-system-bar[data-ask], ${themeBars}[data-ask]`);
      if (!bar) return;
      bar.removeAttribute('data-ask');
      bar.removeAttribute('data-ask-ends');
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
    // The other parts of the bar stay in reach, and pressing one of them ends the search.
    const elsewhere = ({ target }: PointerEvent) => {
      if (target instanceof Element && target.closest(`.desktop-system-bar, ${themeBars}`)) away.current();
    };
    const still = (event: WheelEvent | TouchEvent) => {
      if (event.ctrlKey || ('touches' in event && event.touches.length > 1)) return;
      if (event.target instanceof Element && event.target.closest('.ask-scroll, .ask-model-list, [role="menu"], [role="dialog"]:not(.ask-models)'))
        return;
      event.preventDefault();
    };
    const options = { capture: true, passive: false };
    document.addEventListener('keydown', dismiss);
    document.addEventListener('pointerdown', elsewhere);
    window.addEventListener('wheel', still, options);
    window.addEventListener('touchmove', still, options);
    return () => {
      document.removeEventListener('keydown', dismiss);
      document.removeEventListener('pointerdown', elsewhere);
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

  const removal = ask.removing ? <UninstallDialog anchor={trigger} info={ask.removing} isOpen={!shown} onClose={ask.removed} /> : null;
  // The bar holds the closed field, so its light stands there too. The open one has its own.
  const smallField = inBar && trigger.current?.parentElement;
  const smallState = waitingFor.length ? 'waits' : ask.ring.state;
  const smallRing = smallField
    ? createPortal(<AskRing {...(open ? undefined : { state: smallState, pulse: ask.ring.pulse })} radius={12} />, smallField)
    : null;
  if (!shown || !place)
    return (
      <>
        {smallRing}
        {watchers}
        {removal}
        <AskCall field={trigger} asking={open ? none : waitingFor} onOpen={onOpen} onShow={setAsking} />
      </>
    );

  const listed = ask.view !== 'chat' && !ask.doing;
  const models = picking !== false && ask.choice;
  const problem = ask.view === 'chat' ? undefined : (ask.problem ?? (ask.usesAi ? ask.missing : undefined));
  const { mark, field, bar } = place;
  const said = ask.doing
    ? `${ask.doing.label}. ${ask.doing.detail}${ask.doing.stage === 'asking' ? `. Press Enter to ${ask.doing.yes.toLowerCase()}, Escape to go back.` : ''}`
    : listed && ask.text.trim()
      ? ask.rows.length
        ? `${ask.rows.length} ${ask.rows.length === 1 ? 'result' : 'results'}. ${ask.rows[ask.selected]?.label ?? ''}`
        : ask.empty
      : ask.view === 'chat' && ask.lit
        ? 'Orbis is working on an answer'
        : '';
  const hint = over
    ? 'Drop to add'
    : ask.working
      ? (ask.step ?? (ask.waits ? 'Waiting for you' : 'Working on it'))
      : ask.view === 'chat'
        ? ask.isBare
          ? 'Ask about it'
          : 'Ask something else'
        : wish.scope === 'apps'
          ? 'Search apps'
          : ask.ai
            ? 'Search or ask'
            : 'Search';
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
      placeholder={hint}
      maxLength={8000}
      autoComplete="off"
      autoCorrect="off"
      autoCapitalize="none"
      spellCheck={false}
      enterKeyHint={ask.usesAi ? 'send' : 'go'}
      onChange={(event) => ask.write(event.target.value)}
      onKeyDown={keys}
      onPaste={onPaste}
    />
  );
  const attachButton = ask.ai ? (
    <button
      type="button"
      className="ask-attach"
      aria-label="Add files"
      disabled={ask.isFull}
      onMouseDown={(event) => event.preventDefault()}
      onClick={picker.open}
    >
      <AttachGlyph size={20} stroke={2.2} aria-hidden="true" />
    </button>
  ) : null;
  const isWide = place.width >= 900;
  const files = ask.files.length ? (
    <AskFileStrip
      files={ask.files}
      onRemove={(key) => {
        ask.removeFile(key);
        input.current?.focus({ preventScroll: true });
      }}
    />
  ) : null;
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
    ask.working && !ask.text.trim() && !ask.files.length ? (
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
        data-on={(ask.usesAi && ask.canSend) || undefined}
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
  const panelBody = (
    <div ref={panel} className="ask-panel" data-chat={ask.view === 'chat' || undefined}>
      <div ref={strip} className="ask-strip-room">
        {isWide ? null : files}
      </div>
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
          {ask.view === 'chat' && !ask.isBare ? tools : null}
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
              sent={ask.sent}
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
          ) : ask.rows.length ? (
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
      preferred={ask.preferred}
      onPrefer={ask.prefer}
      onMode={ask.chooseMode}
      onFavourite={ask.favour}
      onClose={() => {
        setPicking('closing');
        input.current?.focus({ preventScroll: true });
      }}
      onGone={() => setPicking(false)}
    />
  ) : null;
  const opened = createPortal(
    // biome-ignore lint/a11y/noStaticElementInteractions: It only notices that the focus or a press went elsewhere.
    <div
      ref={layer}
      className="ask-layer"
      data-open={open || undefined}
      data-apart={place.apart ? '' : undefined}
      data-ai={ask.ai || undefined}
      data-local={(ask.text.trim() !== '' && !ask.usesAi) || undefined}
      data-working={ask.lit || undefined}
      data-typed={ask.text.trim() !== '' || undefined}
      data-over={over || undefined}
      {...drop}
      style={
        {
          '--bar-left': `${place.left}px`,
          '--bar-top': `${place.top}px`,
          '--bar-width': `${place.width}px`,
          '--bar-height': `${place.height}px`,
          '--bar-round': `${place.radius}px`,
          '--ask-below': `${bar.top + bar.height + gap}px`,
          '--ask-room': `${place.room}px`,
          '--mark-left': `${mark.left}px`,
          '--mark-size': `${mark.size}px`,
          '--field-icon': `${field.icon}px`,
          '--field-label': `${field.label ?? 0}px`,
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
        style={{
          clipPath: `path(evenodd, "M0 0H${window.innerWidth}V${window.innerHeight}H0ZM${bar.left + bar.radius} ${bar.top}h${bar.width - 2 * bar.radius}a${bar.radius} ${bar.radius} 0 0 1 ${bar.radius} ${bar.radius}v${bar.height - 2 * bar.radius}a${bar.radius} ${bar.radius} 0 0 1 ${-bar.radius} ${bar.radius}h${2 * bar.radius - bar.width}a${bar.radius} ${bar.radius} 0 0 1 ${-bar.radius} ${-bar.radius}v${2 * bar.radius - bar.height}a${bar.radius} ${bar.radius} 0 0 1 ${bar.radius} ${-bar.radius}z")`,
        }}
        onPointerDown={(event) => {
          event.preventDefault();
          onClose();
        }}
      />
      <search ref={whole} className="ask-bar">
        <span className="ask-glide" aria-hidden="true" />
        <AskRing {...(open ? ask.ring : undefined)} radius={place.radius} />
        <span className="ask-rest" aria-hidden="true">
          {told.current ? <AskMark size={20} lit={working} /> : <IconSearch size={20} />}
          {field.label === null ? null : (
            <span data-says={told.current ? '' : undefined}>{told.current ?? (ask.ai ? 'Search or ask' : 'Search')}</span>
          )}
          {field.label === null || told.current ? null : <kbd>⌘/Ctrl K</kbd>}
        </span>
        <span className="ask-bar-mark" data-new={!mark.seen || undefined}>
          <AskMark size={mark.size} lit={ask.lit} />
        </span>
        <div className="ask-field">
          <span className="ask-query">
            {query}
            {ask.text ? null : <Turning className="ask-hint">{hint}</Turning>}
          </span>
          {picker.field}
          {isWide ? files : null}
          {contextButton}
          {modelButton}
          {attachButton}
          {ask.ai ? goButton : null}
        </div>
      </search>
      {panelBody}
      {modelMenu}
      <output className="visually-hidden" aria-live="polite">
        {said}
      </output>
    </div>,
    document.body,
  );
  // The small ring keeps its place here, or it would start again when the field has closed.
  return (
    <>
      {smallRing}
      {opened}
    </>
  );
}
