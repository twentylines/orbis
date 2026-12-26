import { isFollowed, swallowTap } from './pointer-drag';

const pressMs = 500;
const slack = 8;

/** Opens the menu under a finger that rests. Safari on an iPhone sends no event of its own for that. What a finger can carry away asks for its menu itself. */
export function watchLongPress(hasMenu: (target: Element) => boolean) {
  const listening = new AbortController();
  const on = { signal: listening.signal, capture: true };
  let press: { id: number; x: number; y: number; timer: number; opened: boolean } | undefined;
  const end = () => {
    window.clearTimeout(press?.timer);
    press = undefined;
  };
  window.addEventListener(
    'pointerdown',
    ({ target, pointerType, isPrimary, pointerId: id, clientX: x, clientY: y }) => {
      end();
      if (pointerType !== 'touch' || !isPrimary || !(target instanceof Element) || !hasMenu(target)) return;
      const now = { id, x, y, opened: false, timer: 0 };
      now.timer = window.setTimeout(() => {
        if (isFollowed(id)) return end();
        target.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: x, clientY: y }));
        now.opened = true;
      }, pressMs);
      press = now;
    },
    on,
  );
  window.addEventListener(
    'pointermove',
    ({ pointerId, clientX, clientY }) => {
      if (press?.id === pointerId && !press.opened && Math.hypot(clientX - press.x, clientY - press.y) > slack) end();
    },
    on,
  );
  for (const name of ['pointerup', 'pointercancel'] as const)
    window.addEventListener(
      name,
      ({ pointerId }) => {
        if (press?.id !== pointerId) return;
        if (press.opened) swallowTap();
        end();
      },
      on,
    );
  window.addEventListener(
    'contextmenu',
    (event) => {
      if (!press) return;
      if (press.opened) {
        event.preventDefault();
        event.stopPropagation();
      } else if (event.isTrusted) {
        window.clearTimeout(press.timer);
        press.opened = true;
      }
    },
    on,
  );
  return () => {
    end();
    listening.abort();
  };
}
