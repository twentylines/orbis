import type { Motion } from '@runtipi/common/schemas/theme/manifest';
import { useEffect } from 'react';

type Box = Pick<DOMRect, 'left' | 'top' | 'width' | 'height'>;
type Seen = { box: Box; shown: boolean; maximised: boolean };
const presses = 'button, a, [role^="menuitem"], [role="option"], [data-choice]';
/** A press this long ago did not open what appears now. */
const patience = 1500;
const slowest = 10_000;

const idOf = ({ dataset }: HTMLElement) => dataset.window ?? (dataset.appWindow && `app:${dataset.appWindow}`);
/** A pointer that pulls a window out of its place carries the window itself. */
const carried = ({ dataset }: HTMLElement) => dataset.dragging !== undefined || dataset.gesturing !== undefined;
const allWindows = () =>
  [...document.querySelectorAll<HTMLElement>('[part~="window"]')].flatMap((element) => {
    const id = idOf(element);
    return id ? [{ id, element }] : [];
  });

/** Moves the outline of windows as a theme wants it, for those of pages and of apps alike. */
export function followWindows({ window: shape, ms }: Motion): () => void {
  const seen = new Map<string, Seen>();
  const flights = new Map<string, () => void>();
  let pressed: { box: Box; at: number } | undefined;
  const titleOf = (element: HTMLElement) => element.querySelector<HTMLElement>('[part~="window.title"]');
  const look = (element: HTMLElement): Seen => ({
    box: ((shape === 'titlebar' && titleOf(element)) || element).getBoundingClientRect(),
    shown: !element.hidden,
    maximised: element.dataset.maximised === 'true',
  });
  const button = (id: string) =>
    document.querySelector<HTMLElement>(`[data-task="${CSS.escape(id)}"], [data-tasks~="${CSS.escape(id)}"]`)?.getBoundingClientRect();
  const measure = () => {
    for (const { id, element } of allWindows()) if (!element.hidden && !flights.has(id)) seen.set(id, look(element));
  };

  const fly = (id: string, element: HTMLElement, from: Box | undefined, to: Box | undefined, kind: 'opening' | 'closing') => {
    flights.get(id)?.();
    if (shape === 'none' || !from?.width || !to?.width || document.documentElement.dataset.orbisMotion === 'reduced') return;
    const ghost = document.createElement('div');
    ghost.setAttribute('part', 'window.ghost');
    ghost.className = 'window-ghost';
    ghost.dataset.flight = kind;
    ghost.inert = true;
    ghost.ariaHidden = 'true';
    const title = shape === 'titlebar' ? titleOf(element)?.cloneNode(true) : undefined;
    if (title instanceof HTMLElement) {
      for (const entry of [title, ...title.querySelectorAll('[id]')]) entry.removeAttribute('id');
      title.dataset.active = 'true';
      ghost.append(title);
    }
    document.body.append(ghost);
    const place = ({ left, top, width, height }: Box) => ({ left: `${left}px`, top: `${top}px`, width: `${width}px`, height: `${height}px` });
    const flight = ghost.animate([place(from), place(to)], {
      duration: ms,
      easing: getComputedStyle(ghost).animationTimingFunction || 'linear',
      fill: 'both',
    });
    // It keeps the keyboard, so it cannot be hidden.
    const unseen = kind === 'closing' && element.hidden ? undefined : element.animate([{ opacity: 0 }, { opacity: 0 }], { duration: ms });
    const end = () => {
      if (flights.get(id) !== end) return;
      flights.delete(id);
      flight.cancel();
      unseen?.cancel();
      ghost.remove();
    };
    flights.set(id, end);
    flight.finished.then(end, () => undefined);
  };

  const change = () => {
    const now = new Map(allWindows().map(({ id, element }) => [id, element]));
    const changed: (() => void)[] = [];
    for (const [id, element] of now) {
      const before = seen.get(id);
      const after = look(element);
      if (!before) {
        seen.set(id, after);
        const from = pressed && performance.now() - pressed.at < patience ? pressed.box : undefined;
        if (after.shown) changed.push(() => fly(id, element, from, after.box, 'opening'));
      } else if (before.shown !== after.shown) {
        seen.set(id, after.shown ? after : { ...before, shown: false });
        changed.push(() => (after.shown ? fly(id, element, button(id), after.box, 'opening') : fly(id, element, before.box, button(id), 'closing')));
      } else if (after.shown && before.maximised !== after.maximised) {
        seen.set(id, after);
        if (!carried(element)) changed.push(() => fly(id, element, before.box, after.box, after.maximised ? 'opening' : 'closing'));
      }
    }
    for (const id of seen.keys())
      if (!now.has(id)) {
        flights.get(id)?.();
        seen.delete(id);
      }
    // What brings or takes several at once, such as the button for the desktop, does it without a show.
    if (changed.length === 1) changed[0]?.();
  };

  const press = (event: Event) => {
    measure();
    if (event instanceof KeyboardEvent && event.key !== 'Enter' && event.key !== ' ') return;
    const control = event.target instanceof Element ? event.target.closest(presses) : null;
    pressed = control ? { box: control.getBoundingClientRect(), at: performance.now() } : undefined;
  };
  const isWindow = (node: Node) =>
    node instanceof HTMLElement && (node.matches('[part~="window"]') || node.querySelector('[part~="window"]') !== null);
  const watch = new MutationObserver((records) => {
    const windows = records.some(({ type, target, addedNodes, removedNodes }) =>
      type === 'attributes' ? (target as Element).matches('[part~="window"]') : [...addedNodes, ...removedNodes].some(isWindow),
    );
    if (windows) change();
  });
  measure();
  for (const name of ['pointerdown', 'keydown']) window.addEventListener(name, press, true);
  watch.observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ['hidden', 'data-maximised'] });
  return () => {
    watch.disconnect();
    for (const name of ['pointerdown', 'keydown']) window.removeEventListener(name, press, true);
    for (const end of [...flights.values()]) end();
  };
}

/** Orbis says something in place of the app, for example that it only opens in a tab. */
const explains = (app: Element) =>
  !app.querySelector('iframe:not([hidden])') && app.querySelector('[part~="notice"]:not([aria-busy="true"])') !== null;

/** Marks the desktop from the moment an app window opens until its first page has loaded. */
export function followStarts(): () => void {
  const mark = (starting: boolean) => {
    const desktop = document.querySelector<HTMLElement>('.page-workspace');
    if (starting && desktop) desktop.dataset.starting = 'true';
    else delete desktop?.dataset.starting;
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const waiting = new Set<Element>();
  const settle = (frame: Element) => {
    waiting.delete(frame);
    if (!waiting.size) mark(false);
  };
  const known = new WeakSet<Element>();
  const watch = new MutationObserver(() => {
    for (const element of waiting) if (!element.isConnected || explains(element)) settle(element);
    for (const element of document.querySelectorAll('[data-app-window]')) {
      if (known.has(element)) continue;
      known.add(element);
      waiting.add(element);
      mark(true);
      clearTimeout(timer);
      timer = setTimeout(() => {
        waiting.clear();
        mark(false);
      }, slowest);
    }
  });
  const loaded = (event: Event) => {
    const app = event.target instanceof HTMLIFrameElement ? event.target.closest('[data-app-window]') : null;
    if (app) settle(app);
  };
  for (const element of document.querySelectorAll('[data-app-window]')) known.add(element);
  document.addEventListener('load', loaded, true);
  watch.observe(document.body, { subtree: true, childList: true });
  return () => {
    clearTimeout(timer);
    watch.disconnect();
    document.removeEventListener('load', loaded, true);
    mark(false);
  };
}

export function useWindowMotion(motion: Motion | undefined) {
  const { window: shape, ms } = motion ?? {};
  useEffect(() => (shape && ms && shape !== 'none' ? followWindows({ window: shape, ms }) : undefined), [shape, ms]);
  useEffect(followStarts, []);
}
