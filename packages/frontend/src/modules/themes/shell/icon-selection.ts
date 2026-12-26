import type { Spot } from './icon-drag';

/** A click or a box alone chooses anew, Shift adds to what is chosen, and Ctrl, on a Mac Cmd, turns it round. */
export type Combine = 'only' | 'add' | 'toggle';
type Keys = Pick<MouseEvent, 'ctrlKey' | 'metaKey' | 'shiftKey'>;
export const onApple = () => /mac|iphone|ipad/i.test(navigator.platform);
export const combineOf = ({ ctrlKey, metaKey, shiftKey }: Keys): Combine => ((onApple() ? metaKey : ctrlKey) ? 'toggle' : shiftKey ? 'add' : 'only');
/** On a Mac, Ctrl and the first button are the second one. */
export const opensMenu = ({ button, ctrlKey }: Pick<MouseEvent, 'button' | 'ctrlKey'>) => button === 2 || (button === 0 && ctrlKey && onApple());

export function combine(before: ReadonlySet<string>, touched: Iterable<string>, how: Combine): Set<string> {
  const now = new Set(how === 'only' ? [] : before);
  for (const id of touched) {
    if (how === 'toggle' && before.has(id)) now.delete(id);
    else now.add(id);
  }
  return now;
}

export type Edges = { left: number; top: number; right: number; bottom: number };
/** The box between two points, never outside of the desktop. */
export function boxBetween(from: Spot, to: Spot, area: Edges): Edges {
  const across = [from.x, to.x].map((x) => Math.round(Math.max(area.left, Math.min(x, area.right))));
  const down = [from.y, to.y].map((y) => Math.round(Math.max(area.top, Math.min(y, area.bottom))));
  return { left: Math.min(...across), right: Math.max(...across), top: Math.min(...down), bottom: Math.max(...down) };
}
export const touches = (box: Edges, other: Edges) =>
  box.left < other.right && other.left < box.right && box.top < other.bottom && other.top < box.bottom;

export const iconPlace = () => document.querySelector<HTMLElement>('.theme-shell [part~="desktop.icons"]');
/** Every icon of the desktop as it stands there, under the name it is chosen by. */
export const iconsHere = () =>
  new Map([...(iconPlace()?.querySelectorAll<HTMLElement>('[data-pick]') ?? [])].map((icon) => [icon.dataset.pick ?? '', icon]));
export const titleOf = (icon: Element | null | undefined) => icon?.querySelector('[part$=".label"]')?.textContent?.trim() || 'Icon';
/** Where the picture and the name of an icon are. The rest of its cell is empty desktop. */
export function edgesOf(icon: HTMLElement): Edges[] {
  const pieces = [...icon.querySelectorAll('[part~="desktop.icon.icon"], [part~="desktop.icon.label"]')];
  return (pieces.length ? pieces : [icon]).map((piece) => piece.getBoundingClientRect());
}

const names = /^(?:app|link):/;
/** Pages and the bin itself always stay on the desktop. */
export const canGo = (id: string) => names.test(id);

export type IconSelection = ReturnType<typeof createIconSelection>;
/** The chosen icons of one desktop. It lives outside of React so that a box redraws only the icons it passes. */
export function createIconSelection() {
  let chosen: ReadonlySet<string> = new Set();
  const listeners = new Set<() => void>();
  const openers = new Map<string, () => void>();
  const set = (ids: Iterable<string>) => {
    const next = new Set(ids);
    if (next.size === chosen.size && [...next].every((id) => chosen.has(id))) return;
    chosen = next;
    for (const listener of listeners) listener();
  };
  /** The chosen icons that are still there, in the order they stand in. */
  const present = () => [...iconsHere().keys()].filter((id) => chosen.has(id));
  return {
    read: () => chosen,
    present,
    set,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    /** What acting on this icon is about: all that are chosen when it is one of them, otherwise itself. It comes first. */
    group: (id: string) => (chosen.has(id) ? [id, ...present().filter((other) => other !== id)] : [id]),
    opens: (id: string, open: () => void) => {
      openers.set(id, open);
      return () => {
        if (openers.get(id) === open) openers.delete(id);
      };
    },
    open: (ids: readonly string[]) => {
      for (const id of ids) openers.get(id)?.();
    },
  };
}
