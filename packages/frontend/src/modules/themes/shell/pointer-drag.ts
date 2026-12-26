type Down = Pick<globalThis.PointerEvent, 'pointerId' | 'pointerType' | 'clientX' | 'clientY'>;
export type DragSteps = {
  /** A finger has to rest first, because here it scrolls or opens something otherwise. */
  hold?: boolean;
  begin: () => void;
  move: (x: number, y: number, event: globalThis.PointerEvent) => void;
  /** With the event that let go, or without one when it was given up. */
  end: (event?: globalThis.PointerEvent) => void;
};
const restMs = 350;
const followed = new Set<number>();
/** Somebody carries something with this pointer, or may begin to. */
export const isFollowed = (pointerId: number) => followed.has(pointerId);

/** Follows one pointer from the press to the end. Escape, another window and a cancelled touch give up. Returns a way to give up from outside. */
export function followDrag(element: HTMLElement, { pointerId, pointerType, clientX, clientY }: Down, { hold = false, begin, move, end }: DragSteps) {
  const touch = pointerType === 'touch';
  const waits = hold && touch;
  const slack = touch ? 8 : 4;
  const listening = new AbortController();
  const on = { signal: listening.signal, capture: true };
  let [rested, moved, over] = [false, false, false];
  followed.add(pointerId);
  const timer = touch
    ? setTimeout(() => {
        rested = true;
      }, restMs)
    : undefined;
  const finish = (event?: globalThis.PointerEvent) => {
    if (over) return;
    over = true;
    followed.delete(pointerId);
    clearTimeout(timer);
    listening.abort();
    if (element.hasPointerCapture(pointerId)) element.releasePointerCapture(pointerId);
    if (moved) end(event);
  };
  window.addEventListener(
    'pointermove',
    (event) => {
      if (event.pointerId !== pointerId) return;
      const [x, y] = [event.clientX - clientX, event.clientY - clientY];
      if (!moved) {
        if (Math.hypot(x, y) < slack) return;
        if (waits && !rested) return finish();
        moved = true;
        element.setPointerCapture(pointerId);
        begin();
      }
      move(x, y, event);
    },
    on,
  );
  window.addEventListener(
    'pointerup',
    (event) => {
      if (event.pointerId !== pointerId) return;
      const lets = rested && !moved;
      finish(event);
      // The menu of a long press comes when the finger leaves, so that the finger can also carry the icon away.
      if (!lets) return;
      swallowTap();
      element.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX, clientY }));
    },
    on,
  );
  window.addEventListener('pointercancel', () => finish(), on);
  // Otherwise the browser takes a quick drag for a flick and swallows the next tap.
  window.addEventListener('touchmove', (event) => (moved || rested) && event.cancelable && event.preventDefault(), { ...on, passive: false });
  if (touch)
    window.addEventListener(
      'contextmenu',
      (event) => {
        event.preventDefault();
        event.stopPropagation();
      },
      on,
    );
  window.addEventListener('blur', () => finish(), { signal: listening.signal });
  window.addEventListener(
    'keydown',
    (event) => {
      if (event.key !== 'Escape' || !moved) return;
      event.preventDefault();
      event.stopPropagation();
      finish();
    },
    on,
  );
  return () => finish();
}

/** Letting go after a drag is no click on what lies there. */
export function swallowClick() {
  const stop = (event: MouseEvent) => {
    event.preventDefault();
    event.stopPropagation();
  };
  const page = window;
  page.addEventListener('click', stop, { capture: true, once: true });
  setTimeout(() => page.removeEventListener('click', stop, { capture: true }), 60);
}

/** Neither is letting go after a long press. */
export function swallowTap() {
  const stop = (event: TouchEvent) => event.cancelable && event.preventDefault();
  const page = window;
  page.addEventListener('touchend', stop, { capture: true, once: true, passive: false });
  setTimeout(() => page.removeEventListener('touchend', stop, { capture: true }), 60);
}
