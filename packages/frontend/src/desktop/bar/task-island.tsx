import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router';
import { useOptionalCluster } from '../cluster';
import { prefersReducedMotion } from '../motion-setting';
import { clamp, frameSeconds, mix, smooth, Spring } from '../spring';
import { type BarTask, percentOf } from './bar-tasks';
import { BarTaskFace } from './bar-task-face';
import { useBarTasks } from './use-bar-tasks';

const leaveTime = 400;
const smallest = 112;
const listWidth = 232;
const rowGap = 4;
const inset = 6;
const pixels = (value: number) => `${value.toFixed(2)}px`;

/** Later rows follow a little later, but every row ends fully drawn. */
export const rowOpacity = (index: number, own: number) =>
  index ? smooth(0.2 + Math.min(index * 0.12, 0.25), 0.75 + Math.min(index * 0.12, 0.25), own) : 1;
/** The list is as tall as its rows, and scrolls when the screen has less room. */
export const listHeight = (count: number, row: number, room: number) =>
  Math.min(inset * 2 - rowGap + count * (row + rowGap), Math.max(room, row + inset * 2));
const spoken = ({ text, tone, value }: BarTask) => [text, tone === 'running' ? percentOf(value) : undefined].filter(Boolean).join(', ');

/** What runs on the server, beside the search field. It takes no room of its own, so nothing moves when it comes or goes. */
export function TaskIsland() {
  const { rows, head, dismiss } = useBarTasks();
  const navigate = useNavigate();
  const cluster = useOptionalCluster();
  const [kept, setKept] = useState(head);
  const [listed, setListed] = useState(false);
  const [drawsList, setDrawsList] = useState(false);
  const [mini, setMini] = useState(false);
  const slot = useRef<HTMLDivElement>(null);
  const pill = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLDivElement>(null);
  /** The focus goes back to the pill once it can be seen again. */
  const returns = useRef(false);
  const text = useRef<HTMLSpanElement>(null);
  const side = useRef<HTMLSpanElement>(null);
  if (head && head !== kept) setKept(head);
  const shown = head ?? kept;
  const leaving = !head && kept !== undefined && kept !== null;
  const many = rows.length > 1;
  if (listed && !many) setListed(false);
  if (listed && !drawsList) setDrawsList(true);

  const motion = useRef<{ come: Spring; width: Spring; list: Spring; frame: number; last: number; still: boolean }>(null);
  motion.current ??= {
    come: new Spring(0, 430, 29),
    width: new Spring(0, 300, 26),
    list: new Spring(0, 430, 29),
    frame: 0,
    last: 0,
    still: true,
  };
  const state = useRef({ mini, count: rows.length });
  state.current = { mini, count: rows.length };

  const draw = useCallback(() => {
    const { current: springs } = motion;
    const element = pill.current;
    if (!springs || !slot.current) return;
    const height = slot.current.offsetHeight;
    const come = Math.max(0, springs.come.value);
    const own = Math.max(0, springs.list.value);
    const open = clamp(own);
    if (element) {
      element.style.width = pixels(mix(height, springs.width.value, come));
      element.style.scale = mix(0.82, 1, come).toFixed(4);
      element.style.opacity = smooth(0, 0.5, come).toFixed(3);
      element.style.setProperty('--inside', smooth(0.3, 0.95, come).toFixed(3));
      element.style.visibility = own > 0.12 ? 'hidden' : '';
      if (own <= 0.12 && returns.current) {
        returns.current = false;
        element.focus({ preventScroll: true });
      }
    }
    const panel = list.current;
    if (!panel) return;
    const bar = slot.current.closest('.bar')?.getBoundingClientRect();
    const from = slot.current.getBoundingClientRect().left;
    const narrow = state.current.mini && window.innerWidth <= 760;
    const reach = narrow && bar ? bar.left + 8 - from : 0;
    const wide = narrow && bar ? bar.width - 16 : listWidth;
    const width = mix(springs.width.value, wide, own);
    panel.style.left = pixels(reach * open);
    panel.style.width = pixels(width);
    const view = window.visualViewport;
    const room = (view ? view.offsetTop + view.height : window.innerHeight) - slot.current.getBoundingClientRect().top - 12;
    panel.style.height = pixels(mix(height, listHeight(state.current.count, height, room), own));
    panel.style.borderRadius = pixels(mix(12, 16, open));
    panel.style.opacity = smooth(0, 0.12, own).toFixed(3);
    panel.style.setProperty('--open', open.toFixed(3));
    const rows = [...panel.querySelectorAll<HTMLElement>('.bar-task-row')];
    for (const [index, row] of rows.entries()) {
      row.style.left = pixels(inset * open);
      row.style.top = pixels(inset * open + index * (height + rowGap));
      row.style.width = pixels(width - 2 * inset * open);
      row.style.opacity = rowOpacity(index, own).toFixed(3);
    }
    const end = panel.querySelector<HTMLElement>('.bar-task-end');
    if (end) end.style.top = pixels(inset * open * 2 + rows.length * (height + rowGap) - rowGap - 1);
  }, []);

  const wake = useCallback(() => {
    const { current: springs } = motion;
    if (!springs || springs.frame) return;
    springs.last = performance.now();
    const tick = (now: number) => {
      const seconds = frameSeconds(now, springs.last);
      springs.last = now;
      const still = prefersReducedMotion();
      let busy = false;
      for (const spring of [springs.come, springs.width, springs.list]) busy = spring.step(seconds, still) || busy;
      draw();
      springs.frame = busy ? requestAnimationFrame(tick) : 0;
      if (!busy && springs.list.target === 0) setDrawsList(false);
    };
    if (prefersReducedMotion()) tick(springs.last);
    else springs.frame = requestAnimationFrame(tick);
  }, [draw]);

  /** The words decide the width, as far as there is room before the field. */
  const fit = useCallback(() => {
    const { current: springs } = motion;
    const place = slot.current;
    if (!springs || !place || !text.current) return;
    const field = place.closest('.bar')?.querySelector('.bar-field')?.getBoundingClientRect();
    const phone = window.innerWidth <= 760;
    const room = field ? field.left - place.getBoundingClientRect().left - 12 : listWidth;
    const small = phone || room < smallest;
    setMini(small);
    const right = side.current?.offsetWidth ?? 0;
    const natural = 42 + Math.ceil(text.current.getBoundingClientRect().width) + (right ? 10 + right : 0) + 14;
    pill.current?.toggleAttribute('data-tight', natural > room);
    pill.current?.style.setProperty('--bar-side', pixels(23 + right));
    springs.width.target = small ? place.offsetHeight : Math.min(natural, room);
    if (springs.come.value < 0.02) springs.width.snap();
    draw();
    wake();
  }, [draw, wake]);

  const isThere = Boolean(shown);
  useLayoutEffect(() => {
    const { current: springs } = motion;
    if (!springs) return;
    if (!isThere) {
      springs.come.snap(0);
      return;
    }
    springs.come.target = 1;
    fit();
    const watch = new ResizeObserver(fit);
    const bar = slot.current?.closest('.bar');
    for (const element of [bar, slot.current?.previousElementSibling, text.current, side.current]) if (element) watch.observe(element);
    return () => watch.disconnect();
  }, [isThere, fit]);

  useLayoutEffect(() => {
    const { current: springs } = motion;
    if (!springs || !drawsList) return;
    springs.list.target = listed ? 1 : 0;
    springs.list.damping = listed ? 29 : 40;
    draw();
    wake();
    if (listed) list.current?.querySelector('button')?.focus({ preventScroll: true });
  }, [listed, drawsList, draw, wake]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: Another number of rows needs another height.
  useLayoutEffect(draw, [rows.length, mini, draw]);

  useEffect(() => {
    if (!leaving) return;
    const timer = window.setTimeout(() => setKept(null), prefersReducedMotion() ? 0 : leaveTime);
    return () => window.clearTimeout(timer);
  }, [leaving]);
  useEffect(
    () => () => {
      if (motion.current) cancelAnimationFrame(motion.current.frame);
    },
    [],
  );

  const fold = useCallback(() => {
    returns.current = Boolean(list.current?.contains(document.activeElement));
    setListed(false);
  }, []);
  useEffect(() => {
    if (!listed) return;
    const away = (event: PointerEvent) => event.target instanceof Node && !list.current?.contains(event.target) && fold();
    const key = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !event.defaultPrevented) {
        event.preventDefault();
        fold();
      } else if ((event.key === 'ArrowDown' || event.key === 'ArrowUp') && list.current?.contains(document.activeElement)) {
        event.preventDefault();
        const all = [...list.current.querySelectorAll<HTMLElement>('button')];
        const at = all.indexOf(document.activeElement as HTMLElement);
        const next = all[(at + (event.key === 'ArrowDown' ? 1 : -1) + all.length) % all.length];
        next?.focus({ preventScroll: true });
        next?.scrollIntoView({ block: 'nearest' });
      }
    };
    document.addEventListener('pointerdown', away);
    document.addEventListener('keydown', key);
    return () => {
      document.removeEventListener('pointerdown', away);
      document.removeEventListener('keydown', key);
    };
  }, [listed, fold]);

  const open = (task: BarTask) => {
    setListed(false);
    if (task.tone === 'failed') dismiss(task.id);
    const local = cluster?.data?.localId;
    if (local && task.path.startsWith('/updates')) cluster.select(local);
    void navigate(task.path);
  };
  const first = shown;
  return (
    <div ref={slot} className="bar-tasks" data-leaving={leaving || undefined}>
      {first ? (
        <>
          <span className="bar-task-ruler" aria-hidden="true">
            <span ref={text}>{first.text}</span>
            <span ref={side} data-side="">
              {first.tone === 'running' ? first.value === undefined ? '' : '100%' : <i />}
              {many ? <span>+{rows.length - 1}</span> : null}
            </span>
          </span>
          <button
            ref={pill}
            type="button"
            className="bar-pill"
            data-tone={first.tone}
            data-mini={mini || undefined}
            aria-label={many ? `${rows.length} tasks. ${spoken(first)}` : spoken(first)}
            aria-expanded={many ? listed : undefined}
            onClick={() => (many ? setListed(true) : open(first))}
          >
            <BarTaskFace task={first} mini={mini} more={rows.length - 1} />
          </button>
          {drawsList ? (
            // biome-ignore lint/a11y/useSemanticElements: A fieldset cannot take the shape of the pill.
            <div ref={list} className="bar-task-list" role="group" aria-label="Tasks" inert={!listed}>
              <span className="workspace-widget-material bar-glass" aria-hidden="true" />
              <div className="bar-task-rows">
                {rows.map((task) => (
                  <button
                    key={task.id}
                    type="button"
                    className="bar-task-row"
                    data-tone={task.tone}
                    aria-label={spoken(task)}
                    onClick={() => open(task)}
                  >
                    <BarTaskFace task={task} />
                  </button>
                ))}
                <i className="bar-task-end" aria-hidden="true" />
              </div>
            </div>
          ) : null}
        </>
      ) : null}
      <output className="visually-hidden">{head?.text ?? ''}</output>
    </div>
  );
}
