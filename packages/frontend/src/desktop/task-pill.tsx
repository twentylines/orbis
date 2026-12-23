import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { AnimatePresence, motion } from 'framer-motion';
import { useReducedMotion } from './motion-preferences';
import { prefersReducedMotion } from './motion-setting';
import { frameSeconds, smooth, Spring } from './spring';
import { taskName } from './desktop-activity-state';
import { finishedTaskPill, runningTaskPill, taskPillGap, taskPillWidths, type TaskPill } from './task-pill-state';
import { useDesktopActivity } from './use-desktop-activity';
import './task-pill.css';

const closedWidth = 40;
const smallestCell = 40;
const batteryCell = 54;
const resultTime = 2400;
const shortestVisit = 900;

export function useTaskPill() {
  const { tasks, names, groups } = useDesktopActivity();
  const running = runningTaskPill(groups);
  const [pill, setPill] = useState<TaskPill | null>(null);
  const followed = useRef(new Map<string, string>());
  const openedAt = useRef(0);
  for (const task of tasks) if (task.status === 'queued' || task.status === 'running') followed.current.set(task.id, taskName(task, names));
  const applications = groups.some((group) => group.kind === 'app');
  const records = useRef(tasks);
  records.current = tasks;
  const label = running?.label;
  const percentage = running?.percentage;
  const visible = useRef(false);
  visible.current = pill !== null;
  useEffect(() => {
    if (label) {
      // A result is only news while its own work is what the button shows.
      if (!applications) followed.current.clear();
      if (!visible.current) openedAt.current = performance.now();
      setPill({ label, percentage, tone: 'running' });
      return;
    }
    if (!visible.current) return;
    const result = finishedTaskPill(records.current, followed.current);
    followed.current.clear();
    if (result) setPill(result);
    const timer = window.setTimeout(() => setPill(null), result ? resultTime : Math.max(0, openedAt.current + shortestVisit - performance.now()));
    return () => window.clearTimeout(timer);
  }, [label, percentage, applications]);
  return pill;
}

// The bar's right edge never moves. On phones every action shares one row, so
// the live button borrows its width from the others instead.
function pillRoom(button: HTMLElement) {
  const action = button.closest<HTMLElement>('.desktop-toolbar-action');
  const actions = button.closest<HTMLElement>('.desktop-system-actions');
  if (!action || !actions) return null;
  if (window.matchMedia('(max-width: 600px)').matches) {
    const live = action.hasAttribute('data-task-live');
    action.removeAttribute('data-task-live');
    const closed = action.offsetWidth;
    action.toggleAttribute('data-task-live', live);
    const others = [...actions.querySelectorAll<HTMLElement>('.desktop-toolbar-content > *, :scope > .desktop-update-notice')].filter(
      (node) => !action.contains(node) && node.offsetWidth > 0 && getComputedStyle(node).position !== 'absolute',
    );
    const gap = Number.parseFloat(getComputedStyle(actions).columnGap) || 0;
    const taken = others.reduce((sum, node) => sum + gap + (node.matches('.desktop-battery-trigger') ? batteryCell : smallestCell), 0);
    return { target: action, closed, available: actions.clientWidth - taken };
  }
  const before = [...(actions.parentElement?.children ?? [])].filter(
    (node) => node !== actions && node.matches('.desktop-brand, .desktop-current') && node.getClientRects().length > 0,
  );
  const edge = Math.max(0, ...before.map((node) => node.getBoundingClientRect().right));
  const free = actions.getBoundingClientRect().left - edge - (Number.parseFloat(getComputedStyle(actions.parentElement ?? actions).columnGap) || 0);
  return { target: button, closed: closedWidth, available: button.offsetWidth + Math.max(0, free) };
}

function useTaskPillMotion(pill: TaskPill | null) {
  const text = useRef<HTMLSpanElement>(null);
  const ruler = useRef<HTMLSpanElement>(null);
  const [labelWidth, setLabelWidth] = useState(0);
  const update = useRef<() => void>(() => undefined);
  const latest = useRef(pill);
  latest.current = pill;
  useLayoutEffect(() => {
    const element = text.current?.closest('button');
    const actions = element?.closest('.desktop-system-actions');
    if (!element || !actions) return;
    const open = new Spring(0, 210, 20);
    const width = new Spring(0, 260, 27);
    let room = pillRoom(element);
    let target = room?.target;
    let wide = 0;
    let frame = 0;
    let last = 0;
    const clear = () => {
      target?.style.removeProperty('--task-width');
      target?.removeAttribute('data-task-live');
    };
    const draw = () => {
      if (!room) return;
      const amount = open.value;
      const live = open.target > 0 || amount > 0.002;
      if (target !== room.target) clear();
      target = room.target;
      if (live) {
        target.setAttribute('data-task-live', '');
        target.style.setProperty(
          '--task-width',
          `${(room.closed + (wide - room.closed) * amount + (width.value - width.target) * amount).toFixed(2)}px`,
        );
      } else clear();
      if (!text.current) return;
      text.current.style.width = `${Math.max(0, width.value * amount).toFixed(2)}px`;
      text.current.style.marginInlineStart = `${(width.target ? taskPillGap * Math.max(0, amount) : 0).toFixed(2)}px`;
      text.current.style.opacity = String(smooth(0.35, 0.95, amount));
    };
    const tick = (now: number) => {
      const seconds = frameSeconds(now, last);
      last = now;
      const still = prefersReducedMotion();
      const busy = [open, width].map((spring) => spring.step(seconds, still)).some(Boolean);
      draw();
      frame = busy ? requestAnimationFrame(tick) : 0;
    };
    const wake = () => {
      if (frame) return;
      last = performance.now();
      frame = requestAnimationFrame(tick);
    };
    update.current = () => {
      room = pillRoom(element);
      const current = latest.current;
      if (current && room && ruler.current) {
        const next = taskPillWidths(Math.ceil(ruler.current.offsetWidth), room.closed, room.available);
        if (open.value < 0.05) width.snap(next.label);
        else width.target = next.label;
        wide = next.open;
        setLabelWidth(next.label);
      }
      open.target = current ? 1 : 0;
      open.stiffness = current ? 210 : 230;
      open.damping = current ? 20 : 28;
      wake();
    };
    update.current();
    let size = actions.parentElement?.clientWidth;
    const sizes = new ResizeObserver(() => {
      const next = actions.parentElement?.clientWidth;
      if (next === size) return;
      size = next;
      update.current();
    });
    if (actions.parentElement) sizes.observe(actions.parentElement);
    // The battery and server controls arrive with their first reading.
    const arrivals = new MutationObserver((records) => {
      if (records.some(({ target }) => target instanceof Element && target.matches('.desktop-system-actions, .desktop-toolbar-content')))
        update.current();
    });
    arrivals.observe(actions, { childList: true, subtree: true });
    return () => {
      arrivals.disconnect();
      update.current = () => undefined;
      cancelAnimationFrame(frame);
      sizes.disconnect();
      clear();
    };
  }, []);
  // biome-ignore lint/correctness/useExhaustiveDependencies: A new label is measured before it is painted.
  useLayoutEffect(() => update.current(), [pill?.label, pill === null]);
  return { text, ruler, labelWidth };
}

function TaskPillRing({ pill }: { pill: TaskPill }) {
  return (
    <svg className="desktop-task-ring" data-tone={pill.tone} viewBox="0 0 20 20" width="20" height="20" aria-hidden="true">
      <circle className="desktop-task-ring-track" cx="10" cy="10" r="8" />
      <g data-spinning={pill.percentage === undefined || undefined}>
        <circle
          className="desktop-task-ring-arc"
          cx="10"
          cy="10"
          r="8"
          pathLength="1"
          transform="rotate(-90 10 10)"
          style={{ strokeDashoffset: 1 - (pill.tone === 'running' ? (pill.percentage === undefined ? 0.28 : pill.percentage / 100) : 1) }}
        />
      </g>
      <path
        className="desktop-task-ring-mark"
        pathLength="1"
        d={pill.tone === 'failed' ? 'M10 6.2V10.8M10 13.6V13.7' : 'M6.7 10.3L9 12.6L13.4 7.9'}
      />
    </svg>
  );
}

export function TaskPillFace({ pill, children }: { pill: TaskPill | null; children: ReactNode }) {
  const reduced = Boolean(useReducedMotion());
  const { text, ruler, labelWidth } = useTaskPillMotion(pill);
  const ease = [0.22, 1, 0.36, 1] as const;
  return (
    <>
      <span className="desktop-task-symbol">
        <AnimatePresence initial={false}>
          <motion.span
            key={pill ? 'ring' : 'icon'}
            initial={reduced ? false : { opacity: 0, scale: 0.5 }}
            animate={{ opacity: 1, scale: 1 }}
            exit={{ opacity: 0, scale: reduced ? 1 : 0.5 }}
            transition={{ duration: reduced ? 0 : 0.26, ease }}
          >
            {pill ? <TaskPillRing pill={pill} /> : children}
          </motion.span>
        </AnimatePresence>
      </span>
      <span ref={text} className="desktop-task-text" aria-hidden="true">
        <AnimatePresence initial={false}>
          {pill ? (
            <motion.span
              key={pill.label}
              className="desktop-task-label"
              style={{ width: labelWidth }}
              initial={reduced ? false : { opacity: 0, y: 7 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: reduced ? 0 : -7 }}
              transition={{ duration: reduced ? 0 : 0.24, ease }}
            >
              {pill.label}
            </motion.span>
          ) : null}
        </AnimatePresence>
      </span>
      {pill ? (
        <span ref={ruler} className="desktop-task-ruler" aria-hidden="true">
          {pill.label}
        </span>
      ) : null}
    </>
  );
}
