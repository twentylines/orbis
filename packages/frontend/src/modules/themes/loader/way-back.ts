/**
 * The way out of any look. It lives in its own closed tree in the top layer of the browser, so that no style of a theme
 * reaches, covers or hides it, and it works without React, because a look may have broken the page.
 */
export type WayBack = { name: string; toOrbis: () => void; sentinel: boolean };

const style = `
:host { all: initial; }
* { box-sizing: border-box; font: 500 14px/1.4 system-ui, sans-serif; }
.box { position: fixed; right: max(16px, env(safe-area-inset-right)); bottom: max(16px, env(safe-area-inset-bottom)); display: grid; justify-items: end; gap: 8px; }
.handle { width: 40px; padding: 0; border-radius: 50%; display: grid; place-items: center; }
.panel { width: min(280px, calc(100vw - 32px)); padding: 16px; border-radius: 16px; background: #16211f; color: #f5f8f2; border: 1px solid #4c5c58; display: grid; gap: 16px; box-shadow: 0 8px 28px rgb(0 0 0 / .4); }
.panel p { margin: 0; }
.panel strong { font-weight: 700; }
.actions { display: grid; gap: 8px; }
button, a { appearance: none; cursor: pointer; background: #22312e; color: #f5f8f2; border: 1px solid #5d6f6a; border-radius: 10px; min-height: 40px; padding: 0 12px; text-decoration: none; display: grid; place-items: center; }
.main { background: #f5f8f2; color: #16211f; border-color: #f5f8f2; }
button:focus-visible, a:focus-visible { outline: 3px solid #7fd6c2; outline-offset: 2px; }
.panel[hidden] { display: none; }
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
  const timer = window.setInterval(() => !element.isConnected && raise(), 2000);
  stop = () => window.clearInterval(timer);
  return { box, shadow };
}
const panelOf = (...text: (string | Node)[]) => {
  const panel = make('div', 'panel');
  panel.setAttribute('role', 'group');
  panel.setAttribute('aria-label', 'Look');
  const words = make('p');
  words.append(...text);
  const actions = make('div', 'actions');
  panel.append(words, actions);
  return { panel, actions };
};

/** Only when Orbis noticed trouble with a look or somebody asked for it. The round button puts the words away. */
export function showWayBack({ name, toOrbis, sentinel }: WayBack, focus = false) {
  const { box, shadow } = open();
  const { panel, actions } = panelOf('This look is ', make('strong', '', name), '.');
  const main = button('Use the Orbis look', toOrbis, 'main');
  actions.append(main);
  if (sentinel) {
    const link = make('a', '', 'Open Sentinel');
    link.href = '/recovery/';
    actions.append(link);
  }
  const handle = button('', () => turn(panel.hidden), 'handle');
  handle.innerHTML = logo;
  handle.setAttribute('aria-label', 'Change the look');
  const turn = (shown: boolean) => {
    panel.hidden = !shown;
    handle.setAttribute('aria-expanded', String(shown));
    if (!shown && shadow.activeElement) handle.focus();
  };
  turn(true);
  box.append(panel, handle);
  box.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape' || panel.hidden) return;
    event.stopPropagation();
    turn(false);
  });
  if (focus) main.focus();
}

/** A draft is only looked at. */
export function showPreview(name: string, back: () => void) {
  const { box } = open();
  const { panel, actions } = panelOf('This is a preview of ', make('strong', '', name), '.');
  actions.append(button('Go back', back, 'main'));
  box.append(panel);
}

export function hideWayBack() {
  stop?.();
  stop = null;
  host?.remove();
  host = null;
}
