import { useRef } from 'react';

let press: { at: number; target: Element } | undefined;
if (typeof document !== 'undefined')
  document.addEventListener(
    'pointerdown',
    ({ target }) => {
      if (target instanceof Element) press = { at: performance.now(), target };
    },
    true,
  );

const controls = 'button,a[href],[role="button"],[role="radio"],[role="switch"],[role^="menuitem"],[role="option"],input,select,textarea';

/** Safari does not focus a button that is pressed. */
function pressed(): HTMLElement | null {
  const recent = press && performance.now() - press.at < 1500 && press.target.isConnected ? press.target : null;
  const control = (recent ?? document.activeElement)?.closest<HTMLElement>(controls) ?? null;
  const menu = control?.closest('[role="menu"],[role="listbox"]');
  const trigger = menu?.id ? document.querySelector<HTMLElement>(`[aria-controls="${CSS.escape(menu.id)}"]`) : null;
  const opener = trigger ?? control;
  return opener?.getClientRects().length ? opener : null;
}

/** What was pressed when this opened, so that a question can grow out of it. */
export function usePressed(open: boolean) {
  const opener = useRef<HTMLElement | null>(null);
  const was = useRef(false);
  if (open && !was.current) opener.current = pressed();
  was.current = open;
  return opener;
}
