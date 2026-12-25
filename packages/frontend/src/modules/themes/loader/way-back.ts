/**
 * The way out of any look. It lives in its own closed tree in the top layer of the browser, so that no style of a theme
 * reaches, covers or hides it, and it works without React, because a look may have broken the page.
 */
export type WayBack = { name: string; toOrbis: () => void; sentinel: boolean };

const style = `
:host { all: initial; }
* { box-sizing: border-box; font: 500 14px/1.4 system-ui, sans-serif; }
.box { position: fixed; right: max(8px, env(safe-area-inset-right)); bottom: max(8px, env(safe-area-inset-bottom)); display: grid; justify-items: end; gap: 8px; }
.handle { width: 32px; height: 32px; min-height: 0; padding: 0; border-radius: 50%; display: grid; place-items: center; }
.panel { width: min(280px, calc(100vw - 16px)); padding: 16px; border-radius: 16px; background: #16211f; color: #f5f8f2; border: 1px solid #4c5c58; display: grid; gap: 12px; box-shadow: 0 8px 28px rgb(0 0 0 / .4); }
.panel p { margin: 0; }
.panel strong { font-weight: 700; }
.actions { display: grid; gap: 8px; }
.pair { grid-template-columns: 1fr 1fr; }
button, a { appearance: none; cursor: pointer; background: #22312e; color: #f5f8f2; border: 1px solid #5d6f6a; border-radius: 10px; min-height: 40px; padding: 0 12px; text-decoration: none; display: grid; place-items: center; }
.main { background: #f5f8f2; color: #16211f; border-color: #f5f8f2; }
button:focus-visible, a:focus-visible { outline: 3px solid #7fd6c2; outline-offset: 2px; }
.panel:focus { outline: none; }
.handle[hidden], .panel[hidden] { display: none; }
`;
const logo =
  '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><circle cx="12" cy="12" r="3.5"/><ellipse cx="12" cy="12" rx="10" ry="4.5" transform="rotate(-30 12 12)"/></svg>';

const make = <Tag extends keyof HTMLElementTagNameMap>(tag: Tag, className = '', text = '') => {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (text) element.textContent = text;
  return element;
};
const button = (text: string, press: () => void, className = '') => {
  const element = make('button', className, text);
  element.type = 'button';
  element.addEventListener('click', press);
  return element;
};

/** True where a control of the theme does the same and a person can really see and press it. */
export function placedControlWorks(root: ParentNode = document) {
  return Array.from(root.querySelectorAll<HTMLElement>('[data-action="orbis-look"]')).some((control) => {
    const { left, top, width, height } = control.getBoundingClientRect();
    if (width < 16 || height < 16) return false;
    for (let element: HTMLElement | null = control; element; element = element.parentElement) {
      const { opacity, visibility, pointerEvents } = getComputedStyle(element);
      if (Number(opacity) < 0.5 || (element === control && (visibility !== 'visible' || pointerEvents === 'none'))) return false;
    }
    const hit = document.elementFromPoint(left + width / 2, top + height / 2);
    return Boolean(hit && control.contains(hit));
  });
}

const step = 44;
/** How far up the right edge the handle goes, so that it stands on no control of the page. */
export function freeHeight(root: Pick<Document, 'elementsFromPoint'> = document) {
  const { innerWidth: width, innerHeight: height } = window;
  const taken = (up: number) =>
    [8, 24, 39].some((x) =>
      [8, 24, 39].some((y) =>
        root
          .elementsFromPoint(width - x, height - up - y)
          .some((element) => !element.closest('[data-orbis-way-back]') && element.closest('a, button, input, select, textarea, [role="button"]')),
      ),
    );
  for (let up = 0; up < Math.min(step * 5, height / 2); up += step) if (!taken(up)) return up;
  return 0;
}

let host: HTMLElement | null = null;
let stop: (() => void) | null = null;

function open() {
  hideWayBack();
  const element = make('div');
  element.setAttribute('popover', 'manual');
  element.dataset.orbisWayBack = '';
  const shadow = element.attachShadow({ mode: 'closed' });
  const sheet = make('style');
  sheet.textContent = style;
  const box = make('div', 'box');
  shadow.append(sheet, box);
  const raise = () => {
    if (!element.isConnected) document.body.append(element);
    if (!element.showPopover) return;
    try {
      if (element.matches(':popover-open')) element.hidePopover();
      element.showPopover();
    } catch {
      // Without a top layer it still stands above the page as its last child.
    }
  };
  element.style.cssText = 'all:initial;position:fixed;z-index:2147483647;inset:auto;border:0;padding:0;overflow:visible;background:none';
  raise();
  host = element;
  return { box, raise, shadow };
}

/** Shows the small handle whenever the theme itself offers no visible way back. */
export function showWayBack({ name, toOrbis, sentinel }: WayBack) {
  const { box, raise, shadow } = open();
  const panel = make('div', 'panel');
  panel.hidden = true;
  panel.setAttribute('role', 'group');
  panel.setAttribute('aria-label', 'Look');
  const handle = button('', () => turn(panel.hidden), 'handle');
  handle.innerHTML = logo;
  handle.setAttribute('aria-label', 'Change the look');
  const turn = (shown: boolean) => {
    panel.hidden = !shown;
    handle.setAttribute('aria-expanded', String(shown));
    if (shown) panel.querySelector('button')?.focus();
    else if (shadow.activeElement) handle.focus();
  };
  turn(false);
  const actions = make('div', 'actions');
  actions.append(button('Use the Orbis look', toOrbis, 'main'));
  if (sentinel) {
    const link = make('a', '', 'Open Sentinel');
    link.href = '/recovery/';
    actions.append(link);
  }
  const text = make('p');
  text.append('This look is ', make('strong', '', name), '.');
  panel.append(text, actions);
  box.append(panel, handle);
  const keys = (event: KeyboardEvent) => {
    if (event.key !== 'Escape' || panel.hidden) return;
    event.stopPropagation();
    turn(false);
  };
  const outside = (event: Event) => {
    if (!panel.hidden && !event.composedPath().includes(host as EventTarget)) turn(false);
  };
  const watch = () => {
    if (document.visibilityState !== 'visible') return;
    if (host && !host.isConnected) raise();
    handle.hidden = panel.hidden && placedControlWorks();
    if (panel.hidden && !handle.matches(':hover, :focus')) place();
  };
  let size = '';
  const place = () => {
    const now = `${window.innerWidth} ${window.innerHeight}`;
    if (now === size) return;
    size = now;
    box.style.translate = `0 -${freeHeight()}px`;
  };
  box.addEventListener('keydown', keys);
  document.addEventListener('pointerdown', outside, true);
  const timer = window.setInterval(watch, 2000);
  const soon = window.setTimeout(watch, 300);
  stop = () => {
    window.clearInterval(timer);
    window.clearTimeout(soon);
    document.removeEventListener('pointerdown', outside, true);
  };
}

/** Asks in the same place. Without an answer the look before comes back. The clock waits while somebody has unsaved work in the new look. */
export function askToKeep({ name, seconds, waits, signal }: { name: string; seconds: number; waits: () => boolean; signal: AbortSignal }) {
  return new Promise<boolean>((resolve) => {
    const { box, shadow } = open();
    const panel = make('div', 'panel');
    panel.setAttribute('role', 'alertdialog');
    panel.tabIndex = -1;
    const title = make('strong', '', `Keep ${name}?`);
    title.id = 'title';
    panel.setAttribute('aria-labelledby', title.id);
    const clock = make('p');
    const actions = make('div', 'actions pair');
    let left = seconds;
    const tell = () => {
      clock.textContent = waits() ? 'The look before comes back unless you keep this one.' : `The look before comes back in ${left} seconds.`;
    };
    const done = (keep: boolean) => {
      signal.removeEventListener('abort', cancelled);
      hideWayBack();
      resolve(keep);
    };
    const cancelled = () => done(false);
    actions.append(
      button('Go back', () => done(false)),
      button('Keep', () => done(true), 'main'),
    );
    panel.append(title, clock, actions);
    box.append(panel);
    tell();
    // The panel itself, so that a key pressed for something else answers nothing. The menu or page that is just closing may take it once more.
    panel.focus();
    const holding = new AbortController();
    const release = () => holding.abort();
    const hold = { signal: holding.signal, capture: true };
    document.addEventListener('focusin', () => shadow.activeElement ?? panel.focus(), hold);
    document.addEventListener('pointerdown', release, hold);
    document.addEventListener('keydown', release, hold);
    window.setTimeout(release, 2000);
    const timer = window.setInterval(() => {
      if (!waits()) left--;
      if (left <= 0) done(false);
      else tell();
    }, 1000);
    stop = () => {
      release();
      window.clearInterval(timer);
    };
    if (signal.aborted) cancelled();
    else signal.addEventListener('abort', cancelled, { once: true });
  });
}

export function hideWayBack() {
  stop?.();
  stop = null;
  host?.remove();
  host = null;
}
