import { useRef } from 'react';
import { surfaceStyle } from './confirmation-morph';

/** An entry of a menu, measured from the button that opened the menu, because most menus are gone when a dialog opens. */
export type PressedEntry = { item: HTMLElement; opener: HTMLElement; left: number; top: number; width: number; height: number; surface: Keyframe };

const recently = 1500;
let press: { at: number; target: Element } | undefined;
let entry: (PressedEntry & { at: number }) | undefined;
let declined: Element | undefined;

const openerOf = (menu: Element | null | undefined) =>
  menu?.id ? document.querySelector<HTMLElement>(`[aria-controls="${CSS.escape(menu.id)}"]`) : null;

function remember({ type, target }: Event) {
  if (!(target instanceof Element)) return;
  if (type === 'pointerdown') press = { at: performance.now(), target };
  declined = target.closest('[data-cancel],[data-confirmation-cancel]') ?? undefined;
  const item = target.closest<HTMLElement>('[role^="menuitem"],[role="option"]');
  const menu = item?.closest<HTMLElement>('[role="menu"],[role="listbox"]');
  const opener = openerOf(menu);
  const box = item?.getBoundingClientRect();
  if (!item || !menu || !opener || !box?.width || !box.height) {
    if (type === 'pointerdown') entry = undefined;
    return;
  }
  const from = opener.getBoundingClientRect();
  entry = {
    at: performance.now(),
    item,
    opener,
    left: box.left - from.left,
    top: box.top - from.top,
    width: box.width,
    height: box.height,
    surface: { ...surfaceStyle(menu), borderRadius: getComputedStyle(item).borderRadius },
  };
}

if (typeof document !== 'undefined') {
  for (const event of ['pointerdown', 'click']) document.addEventListener(event, remember, true);
  document.addEventListener(
    'keydown',
    ({ key, target }) => {
      declined = key === 'Escape' && target instanceof Element ? target : undefined;
    },
    true,
  );
}

/** Whether somebody took the question back, with Cancel or Escape. */
export const wasDeclined = (question: Element) => declined !== undefined && question.contains(declined);

/** A menu stays open under a question of one of its entries. It hears when that is asked, and when it is answered. */
export const menuQuestion = { asked: 'orbis-question-asked', declined: 'orbis-question-declined', answered: 'orbis-question-answered' };

/** The entry that was just pressed in the menu of this button. */
export const pressedEntry = (opener: Element | null): PressedEntry | undefined =>
  entry && entry.opener === opener && performance.now() - entry.at < recently ? entry : undefined;

const controls = 'button,a[href],[role="button"],[role="radio"],[role="switch"],[role^="menuitem"],[role="option"],input,select,textarea';

/** Safari does not focus a button that is pressed. */
function pressed(): HTMLElement | null {
  const recent = press && performance.now() - press.at < recently && press.target.isConnected ? press.target : null;
  const control = (recent ?? document.activeElement)?.closest<HTMLElement>(controls) ?? null;
  const opener = openerOf(control?.closest('[role="menu"],[role="listbox"]')) ?? control;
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
