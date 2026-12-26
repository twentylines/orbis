import { useEffect, useRef, type PointerEvent } from 'react';
import { barePlace } from './right-click-spots';

export const binIcon = 'page:bin';
export type DropOn = { bin: true } | { x: number; y: number } | null;

function dropAt(x: number, y: number, self: Element): DropOn {
  const target = document.elementFromPoint(x, y);
  const icon = target?.closest('[data-icon]');
  if (icon === self) return { x, y };
  if (icon?.getAttribute('data-icon') === binIcon || target?.closest('[data-window="page:bin"]')) return { bin: true };
  return target && (icon || barePlace(target)) ? { x, y } : null;
}

/** The icon itself stays while a pale copy follows the pointer. Escape gives up. */
export function useIconDrag({
  id,
  movable,
  removable,
  over,
  drop,
}: {
  id: string | undefined;
  movable: boolean;
  removable: boolean;
  /** Whether letting go now would throw it away. */
  over: (bin: boolean) => void;
  drop: (id: string, place: NonNullable<DropOn>) => void;
}) {
  const stop = useRef<(() => void) | undefined>(undefined);
  const moved = useRef(false);
  useEffect(() => () => stop.current?.(), []);
  const start = (down: PointerEvent<HTMLElement>) => {
    moved.current = false;
    if (!id || !movable || down.button !== 0 || !down.isPrimary) return;
    const icon = down.currentTarget;
    const { pointerId, pointerType, clientX, clientY } = down;
    const box = icon.getBoundingClientRect();
    const slack = pointerType === 'touch' ? 8 : 4;
    let copy: HTMLElement | undefined;
    const place = (event: globalThis.PointerEvent): DropOn => {
      const found = dropAt(event.clientX, event.clientY, icon);
      return found && 'bin' in found && !removable ? null : found;
    };
    const listening = new AbortController();
    const end = () => {
      stop.current = undefined;
      listening.abort();
      copy?.remove();
      icon.style.cursor = '';
      if (icon.hasPointerCapture(pointerId)) icon.releasePointerCapture(pointerId);
      over(false);
    };
    stop.current?.();
    stop.current = end;
    const on = { signal: listening.signal, capture: true };
    window.addEventListener(
      'pointermove',
      (event) => {
        if (event.pointerId !== pointerId) return;
        const [x, y] = [event.clientX - clientX, event.clientY - clientY];
        if (!copy) {
          if (Math.hypot(x, y) < slack) return;
          moved.current = true;
          icon.setPointerCapture(pointerId);
          copy = icon.cloneNode(true) as HTMLElement;
          for (const name of ['data-icon', 'data-app', 'style']) copy.removeAttribute(name);
          copy.setAttribute('aria-hidden', 'true');
          copy.tabIndex = -1;
          copy.dataset.dragging = 'true';
          copy.classList.add('shell-dragged');
          Object.assign(copy.style, {
            position: 'fixed',
            left: `${box.left}px`,
            top: `${box.top}px`,
            width: `${box.width}px`,
            height: `${box.height}px`,
          });
          icon.parentElement?.append(copy);
        }
        copy.style.translate = `${x}px ${y}px`;
        const found = place(event);
        icon.style.cursor = found ? 'default' : 'no-drop';
        over(Boolean(found && 'bin' in found));
      },
      on,
    );
    window.addEventListener(
      'pointerup',
      (event) => {
        if (event.pointerId !== pointerId) return;
        const found = copy && place(event);
        const middle = found && 'x' in found ? { x: found.x - clientX + box.left + box.width / 2, y: found.y - clientY + box.top + 10 } : found;
        end();
        if (middle) drop(id, middle);
      },
      on,
    );
    window.addEventListener('pointercancel', end, on);
    // Otherwise the browser takes a quick drag for a flick and swallows the next tap.
    window.addEventListener('touchmove', (event) => copy && event.cancelable && event.preventDefault(), { ...on, passive: false });
    window.addEventListener('blur', end, { signal: listening.signal });
    window.addEventListener(
      'keydown',
      (event) => {
        if (event.key !== 'Escape' || !copy) return;
        event.preventDefault();
        event.stopPropagation();
        end();
      },
      on,
    );
  };
  /** Letting go of a dragged icon is no click on it. */
  const dragged = () => {
    const was = moved.current;
    moved.current = false;
    return was;
  };
  return { start, dragged };
}
