import { useEffect, useEffectEvent, useRef, useState, type PointerEvent } from 'react';
import { canGo, iconsHere } from './icon-selection';
import { followDrag, swallowClick } from './pointer-drag';
import { barePlace } from './right-click-spots';

export const binIcon = 'page:bin';
export type Spot = { x: number; y: number };
export type DropOn = { bin: true } | Spot | null;

function dropAt(x: number, y: number, self?: Element): DropOn {
  const target = document.elementFromPoint(x, y);
  const icon = target?.closest('[data-icon]');
  if (icon && icon === self) return { x, y };
  if (icon?.getAttribute('data-icon') === binIcon || target?.closest('[data-window="page:bin"]')) return { bin: true };
  return target && (icon || target.closest('[data-desk-widget]') || barePlace(target)) ? { x, y } : null;
}

function copyOf(icon: HTMLElement) {
  const { left, top, width, height } = icon.getBoundingClientRect();
  const copy = icon.cloneNode(true) as HTMLElement;
  for (const name of ['data-icon', 'data-pick', 'data-app', 'aria-pressed', 'style']) copy.removeAttribute(name);
  copy.setAttribute('aria-hidden', 'true');
  copy.tabIndex = -1;
  copy.dataset.dragging = 'true';
  copy.classList.add('shell-dragged');
  Object.assign(copy.style, { position: 'fixed', left: `${left}px`, top: `${top}px`, width: `${width}px`, height: `${height}px` });
  return copy;
}

/** The icons themselves stay while pale copies follow the pointer. Escape gives up. */
export function useIconDrag({
  id,
  movable,
  group,
  hold,
  over,
  drop,
}: {
  id: string | undefined;
  movable: boolean;
  /** Everything that goes along with this icon, itself first. */
  group: (id: string) => string[];
  /** A finger scrolls here, so it has to rest before it carries the icon away. */
  hold: boolean;
  /** Whether letting go now would throw it away. */
  over: (bin: boolean) => void;
  drop: (ids: string[], place: NonNullable<DropOn>) => void;
}) {
  const stop = useRef<(() => void) | undefined>(undefined);
  const moved = useRef(false);
  useEffect(() => () => stop.current?.(), []);
  const start = (down: PointerEvent<HTMLElement>) => {
    moved.current = false;
    if (!id || !movable || down.button !== 0 || !down.isPrimary) return;
    const icon = down.currentTarget;
    const { clientX, clientY } = down;
    const box = icon.getBoundingClientRect();
    let ids = [id];
    let copies: HTMLElement[] = [];
    const place = (event: globalThis.PointerEvent): DropOn => {
      const found = dropAt(event.clientX, event.clientY, icon);
      return found && 'bin' in found && !ids.some(canGo) ? null : found;
    };
    stop.current?.();
    stop.current = followDrag(icon, down, {
      hold,
      begin: () => {
        moved.current = true;
        const here = iconsHere();
        ids = group(id).filter((one) => here.get(one)?.dataset.icon);
        copies = ids.map((one) => copyOf(here.get(one) as HTMLElement));
        icon.parentElement?.append(...copies);
      },
      move: (x, y, event) => {
        for (const copy of copies) copy.style.translate = `${x}px ${y}px`;
        const found = place(event);
        icon.style.cursor = found ? 'default' : 'no-drop';
        over(Boolean(found && 'bin' in found));
      },
      end: (event) => {
        const found = event && place(event);
        const middle = found && 'x' in found ? { x: found.x - clientX + box.left + box.width / 2, y: found.y - clientY + box.top + 10 } : found;
        for (const copy of copies) copy.remove();
        icon.style.cursor = '';
        over(false);
        if (middle) drop(ids, middle);
      },
    });
  };
  /** Letting go of a dragged icon is no click on it. */
  const dragged = () => {
    const was = moved.current;
    moved.current = false;
    return was;
  };
  return { start, dragged };
}

/** The entries of a list in the bin that are chosen together with this one. */
export function chosenWith(entry: HTMLElement): string[] {
  const id = entry.dataset.removed ?? '';
  const chosen = [...(entry.closest('[data-window]')?.querySelectorAll<HTMLElement>('[data-removed]') ?? [])].filter((one) =>
    one.matches('[aria-current="true"], [aria-selected="true"]'),
  );
  return chosen.includes(entry) ? [id, ...chosen.flatMap((one) => (one === entry ? [] : [one.dataset.removed ?? '']))] : [id];
}

export type Carried = Spot & { ids: string[] };
/** Icons from the window of the Recycle Bin, on their way to the desktop. Only the desktop takes them, everywhere else they go back. */
export function useBinDrag(on: boolean, drop: (ids: string[], place: Spot) => void) {
  const [carried, setCarried] = useState<Carried>();
  const copy = useRef<HTMLDivElement>(null);
  const put = useEffectEvent(drop);
  useEffect(() => {
    if (!on) return;
    let stop: (() => void) | undefined;
    const start = (down: globalThis.PointerEvent) => {
      const { target, button, isPrimary, clientX, clientY } = down;
      const entry = target instanceof Element ? target.closest<HTMLElement>('[data-window="page:bin"] [data-removed]') : null;
      if (!entry?.dataset.removed || button !== 0 || !isPrimary || (target as Element).closest('a, input, select')) return;
      let ids: string[] = [];
      stop = followDrag(entry, down, {
        hold: true,
        begin: () => {
          ids = chosenWith(entry);
          setCarried({ ids, x: clientX, y: clientY });
        },
        move: (x, y, { clientX, clientY }) => {
          if (copy.current) copy.current.style.translate = `${x}px ${y}px`;
          const found = dropAt(clientX, clientY);
          entry.style.cursor = found && 'x' in found ? 'default' : 'no-drop';
        },
        end: (event) => {
          entry.style.cursor = '';
          setCarried(undefined);
          if (!event) return;
          swallowClick();
          const found = dropAt(event.clientX, event.clientY);
          if (found && 'x' in found) put(ids, found);
        },
      });
    };
    document.addEventListener('pointerdown', start);
    return () => {
      document.removeEventListener('pointerdown', start);
      stop?.();
    };
  }, [on]);
  return { carried, copy };
}
