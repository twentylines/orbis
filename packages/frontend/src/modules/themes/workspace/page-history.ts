import { createPath } from 'react-router';
import type { PageLocation } from './page-registry';

/** The window and the place in it that an entry of the browser's history shows. No window means the empty desktop. */
export type Mark = { window: string | null; key: string };
export type Popped = { place: PageLocation; mark?: Mark; state: unknown; delta: number };

const splitState = (usr: unknown): { mark?: Mark; state: unknown } => {
  if (!usr || typeof usr !== 'object' || !('orbisWindow' in usr)) return { state: usr ?? null };
  const { orbisWindow, ...rest } = usr as { orbisWindow: Mark };
  return { mark: orbisWindow, state: Object.keys(rest).length ? rest : null };
};
const joinState = (state: unknown, mark: Mark) => ({ ...(state && typeof state === 'object' ? state : {}), orbisWindow: mark });
export const sameMark = (left?: Mark, right?: Mark) => left?.window === right?.window && left?.key === right?.key;

/**
 * The address bar and the browser's history while pages are windows. Each window's own router decides where it is;
 * this only writes that down and reports Back and Forward. The browser router never hears of either, because it
 * would load the page a second time for itself. Entries keep its format, so it can take over again.
 */
export function createPageHistory(popped: (step: Popped) => boolean) {
  const entries = new Map<number, Mark>();
  const indexOf = (state: unknown) => {
    const index = state && typeof state === 'object' ? (state as { idx?: unknown }).idx : undefined;
    return typeof index === 'number' ? index : undefined;
  };
  let index = indexOf(window.history.state) ?? 0;
  let last = index;
  let returning: (() => void) | null = null;
  const write = (method: 'pushState' | 'replaceState', place: PageLocation, mark: Mark, state: unknown) => {
    const key = Math.random().toString(36).slice(2, 10);
    window.history[method]({ usr: joinState(state, mark), key, idx: index }, '', createPath(place));
    entries.set(index, mark);
  };
  const onPop = (event: PopStateEvent) => {
    const known = indexOf(window.history.state);
    const next = known ?? index + 1;
    const delta = next - index;
    index = next;
    if (known === undefined || next > last) last = next;
    if (returning) {
      event.stopImmediatePropagation();
      returning();
      returning = null;
      return;
    }
    const { pathname, search, hash } = window.location;
    const { mark, state } = splitState((window.history.state as { usr?: unknown } | null)?.usr);
    if (popped({ place: { pathname, search, hash }, mark, state, delta })) event.stopImmediatePropagation();
  };
  window.addEventListener('popstate', onPop, true);
  return {
    state: () => splitState((window.history.state as { usr?: unknown } | null)?.usr).state,
    push(place: PageLocation, mark: Mark, state: unknown) {
      index++;
      last = index;
      write('pushState', place, mark, state);
    },
    replace: (place: PageLocation, mark: Mark, state: unknown) => write('replaceState', place, mark, state),
    go: (delta: number) => window.history.go(delta),
    /** A page refused to leave: put the address back without telling anyone. */
    undo(delta: number, done: () => void) {
      returning = done;
      window.history.go(-delta);
    },
    canGo: (delta: number) => index + delta >= 0 && index + delta <= last,
    /** Steps to the nearest entry with this mark, looking back or forward. */
    distance(mark: Mark, direction: number) {
      for (let at = index + direction; at >= 0 && at <= last; at += direction) if (sameMark(entries.get(at), mark)) return at - index;
      return null;
    },
    dispose: () => window.removeEventListener('popstate', onPop, true),
  };
}
export type PageHistory = ReturnType<typeof createPageHistory>;
