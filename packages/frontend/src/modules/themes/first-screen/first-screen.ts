import type { ColourMode } from '@/desktop/colour-mode';
import { expectedKey } from '../expected-theme';
import type { ThemeChoice } from '../theme-choice';

/** The screen a page starts with while a theme is in use, written out so that it can be drawn before anything was loaded. */
export type FirstScreen = {
  v: 1;
  /** Address of the theme with its version, colours, mode and language of the picture. Another one is made when it changes. */
  key: string;
  mode: ColourMode | null;
  scheme: string | null;
  ground: string;
  css: string;
  html: string;
  /** Instead of `html` after Orbis was started anew. */
  booting?: string | undefined;
  /** The box a theme asks its questions in, with places for a title, a text and the answers. */
  box?: string | undefined;
};

export const firstScreenKey = 'orbis-first-screen';
export const firstScreenMark = 'data-orbis-first-screen';
export const firstScreenStep = 'data-first-screen-step';
export const firstScreenLimit = 700_000;
const allowed = {
  tags: ['DIV', 'SPAN', 'P', 'H1', 'H2', 'H3', 'STRONG', 'SMALL', 'UL', 'LI', 'IMG'],
  attributes: ['part', 'class', 'data-own', 'alt', 'role', 'draggable', 'src', 'style', firstScreenStep],
};
/** What a stored screen may not contain is left out when it is written. */
export function cleanFirstScreen(markup: ParentNode, more: readonly string[] = []) {
  for (const element of markup.querySelectorAll('*')) {
    if (!allowed.tags.includes(element.tagName) && !more.includes(element.tagName)) {
      element.remove();
      continue;
    }
    for (const name of element.getAttributeNames())
      if (!allowed.attributes.includes(name) && !name.startsWith('aria-')) element.removeAttribute(name);
  }
}
declare global {
  interface Window {
    /** The look of the sign-in page, asked before the page itself was loaded. */
    orbisFirstLook?: Promise<ThemeChoice> | undefined;
  }
}
const names = {
  key: firstScreenKey,
  mark: firstScreenMark,
  limit: firstScreenLimit,
  ...allowed,
  look: 'orbis-look',
  session: 'orbis.dashboard.authorization.v1',
  restarted: 'orbis-restarted',
  expected: expectedKey,
  resetting: ['orbis-reset-startup-v1', 'orbis-reset-startup-phase-v1'],
};

/** Nothing but the ground of the page, for a theme that this browser has no picture of yet. */
function emptyScreen(mark: string, look: string, scheme: string | null) {
  const host = document.createElement('div');
  host.setAttribute(mark, JSON.stringify([look, scheme]));
  host.setAttribute('data-empty', '');
  host.setAttribute('aria-hidden', 'true');
  Object.assign(host.style, { position: 'fixed', inset: '0', zIndex: '2147483647', background: '#05080e' });
  document.documentElement.append(host);
  return host;
}

/** Runs as text in the head of the page, so it can only use what it is given. */
function paintFirstScreen(given: typeof names, drawEmpty: typeof emptyScreen) {
  try {
    const { pathname, search } = window.location;
    const asked = new URLSearchParams(search).get('look');
    const kept = asked === 'chosen' ? null : (asked ?? sessionStorage.getItem(given.look));
    if (/^\/recovery(\/|$)/.test(pathname) || kept === 'default' || kept === 'windows') return;
    if (kept === 'sign-in' && !localStorage.getItem(given.session)) return;
    if (given.resetting.some((key) => sessionStorage.getItem(key) !== null)) return;
    const raw = localStorage.getItem(given.key);
    const seen = JSON.parse(localStorage.getItem(given.expected) ?? '{}');
    if (!raw && !localStorage.getItem(given.session) && !seen[seen.last]) {
      const answer = fetch('/api/themes/sign-in', { cache: 'no-store', redirect: 'error' }).then((response) =>
        response.ok ? (response.json() as Promise<ThemeChoice>) : Promise.reject(new Error(String(response.status))),
      );
      window.orbisFirstLook = answer;
      answer.then(
        ({ look, scheme }) => {
          if (!look || window.orbisFirstLook !== answer) return;
          const host = drawEmpty(given.mark, look.url, scheme);
          setTimeout(() => host.remove(), 4000);
          const files = Object.assign(document.createElement('link'), { rel: 'preload', as: 'fetch', crossOrigin: 'anonymous', href: look.url });
          document.head.append(files);
        },
        () => undefined,
      );
    }
    if (!raw || raw.length > given.limit) return;
    const screen = JSON.parse(raw) as FirstScreen;
    if (screen.v !== 1 || /@import|url\((?!\s*["']?data:(image|font)\/)/i.test(screen.css)) return;
    const template = document.createElement('template');
    const booting = screen.booting && localStorage.getItem(given.restarted) !== null;
    template.innerHTML = booting ? (screen.booting ?? '') : screen.html;
    for (const element of template.content.querySelectorAll('*')) {
      if (!given.tags.includes(element.tagName)) return;
      for (const { name, value } of element.attributes) {
        if (!given.attributes.includes(name) && !/^aria-/.test(name)) return;
        if (name === 'src' ? !/^data:image\//.test(value) : name === 'style' && /url\(/i.test(value)) return;
      }
    }
    const root = document.documentElement;
    if (screen.mode)
      root.dataset.desktopMode = screen.mode === 'system' ? (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light') : screen.mode;
    if (screen.scheme) root.dataset.themeScheme = screen.scheme;
    const host = document.createElement('div');
    host.setAttribute(given.mark, screen.key);
    host.setAttribute('aria-hidden', 'true');
    const sheet = document.createElement('style');
    sheet.textContent = screen.css;
    host.append(sheet, template.content);
    root.append(host);
    setTimeout(() => host.remove(), 60_000);
  } catch {
    // Orbis starts with its own screen then.
  }
}
export const firstScreenBootstrap = `(${paintFirstScreen.toString()})(${JSON.stringify(names)}, ${emptyScreen.toString()})`;

/** The small script in the head looked at what is stored and drew it, so this visit may use it. */
let isTrusted = false;
const shown = () => {
  const host = typeof document === 'undefined' ? null : document.querySelector<HTMLElement>(`[${firstScreenMark}]`);
  isTrusted ||= host !== null;
  return host;
};
export const firstScreenIsUp = () => shown() !== null;
export function raiseEmptyScreen(look: string, scheme: string | null) {
  if (shown()) return;
  emptyScreen(firstScreenMark, look, scheme);
  setTimeout(dropEmptyScreen, 4000);
}
/** There is a picture of the theme on the screen, so nobody misses anything while it loads. */
export const firstScreenIsDrawn = () => shown()?.hasAttribute('data-empty') === false;
export function dropEmptyScreen() {
  if (shown()?.hasAttribute('data-empty')) takeDown();
}
const left = new Set<() => void>();
export function onFirstScreenGone(listener: () => void) {
  left.add(listener);
  return () => {
    left.delete(listener);
  };
}
function takeDown() {
  const host = shown();
  if (!host) return;
  host.remove();
  for (const listener of left) listener();
}
let stored: Pick<FirstScreen, 'css' | 'box'> | null | undefined;
/** What this browser keeps of the theme, for something Orbis has to say before the theme can be loaded or while there is no server to load it from. */
export function storedLook() {
  if (!shown() && !isTrusted) return null;
  if (stored !== undefined) return stored;
  try {
    const { css, box } = JSON.parse(localStorage.getItem(firstScreenKey) ?? 'null') as FirstScreen;
    stored = { css, box: box && cleanBox(box) };
  } catch {
    stored = null;
  }
  return stored;
}
function cleanBox(box: string) {
  const template = document.createElement('template');
  template.innerHTML = box;
  cleanFirstScreen(template.content);
  for (const element of template.content.querySelectorAll('[src], [style]')) {
    if (!/^data:image\//.test(element.getAttribute('src') ?? 'data:image/')) element.removeAttribute('src');
    if (/url\(/i.test(element.getAttribute('style') ?? '')) element.removeAttribute('style');
  }
  return template.innerHTML;
}
let holds = 0;
let settled = false;
const drop = () => {
  if (settled && !holds) takeDown();
};
/** It stays for as long as somebody still starts behind it. */
export function holdFirstScreen() {
  holds++;
  return () => {
    holds--;
    // The next screen may take over in the same step.
    queueMicrotask(drop);
  };
}
/** The page runs. From now on the screen needs somebody who holds it. */
export function settleFirstScreen() {
  settled = true;
  drop();
}
/** Another look or other colours came. The styles of this screen would mix with theirs. */
export function dropOtherFirstScreen(look: string, scheme: string | null) {
  const host = shown();
  if (!host) return;
  try {
    const [madeFor, colours] = JSON.parse(host.getAttribute(firstScreenMark) ?? '[]') as unknown[];
    if (madeFor === look && colours === scheme) return;
  } catch {
    // Nobody can tell what it belongs to.
  }
  takeDown();
}
export function tellFirstScreen(step: string) {
  for (const element of shown()?.querySelectorAll(`[${firstScreenStep}]`) ?? []) if (element.textContent !== step) element.textContent = step;
}

/** What the page of Sentinel keeps of the theme. It goes whenever the first screen goes. */
export const savedLookKey = 'orbis-saved-look';
export function forgetSavedLook() {
  try {
    localStorage.removeItem(savedLookKey);
  } catch {
    // Then there is none.
  }
}
export function forgetFirstScreen() {
  stored = null;
  takeDown();
  forgetSavedLook();
  try {
    localStorage.removeItem(firstScreenKey);
  } catch {
    // Then there is none.
  }
}
export function firstScreenIs(key: string) {
  try {
    return (JSON.parse(localStorage.getItem(firstScreenKey) ?? 'null') as FirstScreen | null)?.key === key;
  } catch {
    return false;
  }
}
export function keepFirstScreen(screen: FirstScreen | null) {
  try {
    let text = screen && JSON.stringify(screen);
    if (screen && text && text.length > firstScreenLimit)
      text = JSON.stringify({ ...screen, css: screen.css.replace(/@font-face\s*\{[^}]*\}/g, '') });
    if (text && text.length <= firstScreenLimit) localStorage.setItem(firstScreenKey, text);
    else localStorage.removeItem(firstScreenKey);
  } catch {
    try {
      localStorage.removeItem(firstScreenKey);
    } catch {
      // Private windows have no room for it.
    }
  }
}
