import type { menuTemplates } from '@runtipi/common/schemas/theme/registry';

export type MenuName = (typeof menuTemplates)[number];
export type Found = {
  name: MenuName;
  app?: string;
  window?: string;
  icon?: string;
  /** All of them, when several are chosen. */
  icons?: string[];
  title?: string;
  removed?: boolean;
  widget?: string;
};

/** Somewhere the menu of the browser is the one that helps. An app in its frame never gets here. */
const fields = 'input, textarea, select, [contenteditable="true"], [contenteditable=""], iframe';
const covers =
  '[part~="window"], [part~="taskbar"], [part~="start.menu"], [part~="start.flyout"], [part~="popover"], [part~="notification"], [part~="menu"], [role="menu"], [role="dialog"], [role="alertdialog"]';
/** The desktop itself, with nothing on it. */
export const barePlace = (target: Element) =>
  Boolean(target.closest('[part~="desktop"], [data-orbis-way-back]') && !target.closest(covers) && !target.closest('button, a'));

/** The menu that belongs to this place, null for a place without one, and undefined where the browser keeps its own. */
export function spotOf(target: Element): Found | null | undefined {
  if (target.closest(fields)) return undefined;
  const data = (name: string) => target.closest<HTMLElement>(`[data-${name}]`)?.dataset;
  const widget = target.closest<HTMLElement>('[data-desk-widget]');
  if (widget) return { name: 'menu.widget', widget: widget.dataset.deskWidget ?? '', title: widget.getAttribute('aria-label') || 'Widget' };
  const icon = data('icon')?.icon;
  const app = data('app')?.app;
  if (app) return { name: 'menu.app', app, ...(icon && { icon }) };
  const title = target.closest('[data-icon], [data-removed]')?.querySelector('[part$=".label"]')?.textContent?.trim() || 'Icon';
  if (icon) return { name: 'menu.icon', icon, title };
  const removed = data('removed')?.removed;
  if (removed) return { name: 'menu.icon', icon: removed, removed: true, title };
  const task = data('task')?.task;
  if (task) return { name: 'menu.window', window: task };
  if (target.closest('[part~="menu"], [role="menu"], [role="dialog"], [role="alertdialog"]')) return null;
  const frame = target.closest<HTMLElement>('[data-window], [data-app-window]');
  if (frame) {
    const inside = '[part~="window.body"], [part~="window.menubar"], [part~="window.toolbar"], [part~="window.address"], [part~="window.status"]';
    const window = frame.dataset.window ?? `app:${frame.dataset.appWindow}`;
    return target.closest(inside) ? null : { name: 'menu.window', window };
  }
  if (target.closest('[part~="taskbar"]')) return { name: 'menu.taskbar' };
  return barePlace(target) ? { name: 'menu.desktop' } : null;
}

/** While a menu is open the page under it takes no clicks, so the event names the whole page instead of what is there. */
export function targetOf(event: MouseEvent): Element | null {
  const { target, clientX, clientY } = event;
  const { body, documentElement } = document;
  if (target !== body && target !== documentElement) return target instanceof Element ? target : null;
  const kept = body.style.pointerEvents;
  body.style.pointerEvents = '';
  const found = document.elementFromPoint(clientX, clientY);
  body.style.pointerEvents = kept;
  return found;
}
