import type { Tokens } from '@runtipi/common/schemas/theme/manifest';
import type { TemplateNode } from '@runtipi/common/schemas/theme/template';
import type { ColourMode } from '@/desktop/colour-mode';
import { firstScreenLimit, forgetSavedLook, savedLookKey } from '../first-screen/first-screen';
import { paint } from './paint';
import { namesOf, usedCss } from './used-css';

/** Everything the suspended screen of a theme needs. Sentinel serves its page then, and has no themes. */
export type SavedLook = {
  id: string;
  name: string;
  glass: boolean;
  mode: ColourMode | null;
  scheme: string | null;
  tokens: { light: Tokens; dark: Tokens };
  css: string;
  shutdown: TemplateNode[] | null;
  /** Written out, because the page of Sentinel only shows pictures and fonts that it carries itself. */
  pictures: Record<string, string>;
  server?: string | undefined;
};
export const withPictures = (css: string, asset: (path: string) => string | undefined) =>
  css.replace(/orbis-asset:(assets\/[\w./-]+)/g, (_all, path: string) => asset(path) ?? 'data:,');

const kept = [
  'session',
  'shutdown',
  'shutdown.icon',
  'shutdown.title',
  'shutdown.text',
  'progress',
  'progress.bar',
  'skip',
  'notice',
  'button',
  'button.label',
  'button.icon',
];
/** Leaves out what only styles other screens, which is nearly all of a theme. */
export function cssOfSuspended(css: string, shutdown: readonly TemplateNode[] | null) {
  const [parts, classes] = [new Set(kept), new Set<string>()];
  namesOf(shutdown ?? [], parts, classes);
  return usedCss(css, parts, classes);
}

/** What stands on the page of Sentinel before any of its programs ran. The script in recovery/index.html checks it and puts it on. */
export type SavedScreen = {
  v: 2;
  /** Another one is made when the theme, its colours, the language or the name of the server change. */
  key: string;
  /** Behind it, also while nobody knows yet whether Orbis sleeps. */
  ground: string;
  shade: 'light' | 'dark';
  look: SavedLook;
  /** The values of the theme and its colours, before its own styles. */
  values: string;
  /** Letters in both, so that a damaged one is noticed. */
  size: number;
  palette: Record<string, string>;
  /** Written out only when the theme draws the button itself. */
  asleep?: string | undefined;
  waking?: string | undefined;
};
const read = (): SavedScreen | null => {
  try {
    const screen = JSON.parse(localStorage.getItem(savedLookKey) ?? 'null') as SavedScreen | null;
    return screen?.v === 2 ? screen : null;
  } catch {
    return null;
  }
};

const written = (screen: SavedScreen) => {
  const text = JSON.stringify(screen);
  if (text.length <= firstScreenLimit) return text;
  const pictures = Object.fromEntries(Object.entries(screen.look.pictures).filter(([, data]) => !data.startsWith('data:font/')));
  return JSON.stringify({ ...screen, look: { ...screen.look, pictures } });
};
/** Failing leaves the screen of Orbis, which needs nothing. */
export async function saveLook(key: string, make: () => Promise<Omit<SavedScreen, 'v' | 'key'>>, isWanted = () => true) {
  try {
    if (read()?.key === key) return;
    // Until 26122605 it was kept there.
    if (localStorage.getItem(savedLookKey) !== null) globalThis.indexedDB?.deleteDatabase('orbis-saved-look');
    const text = written({ ...(await make()), v: 2, key });
    if (!isWanted()) return;
    if (text.length > firstScreenLimit) throw new Error('It is too large.');
    localStorage.setItem(savedLookKey, text);
  } catch (error) {
    if (!isWanted()) return;
    // The look before would be the wrong one.
    forgetSavedLook();
    console.error('The suspended screen of this theme could not be kept.', error);
  }
}

const asleepKey = 'orbis-asleep';
/** Orbis sleeps as far as this browser knows, so the next page starts with that screen instead of the empty ground. */
export function noteAsleep(value: boolean) {
  try {
    if (value) localStorage.setItem(asleepKey, '1');
    else localStorage.removeItem(asleepKey);
  } catch {
    // Then the ground of the theme stands until Sentinel answers.
  }
}

const onceKey = 'orbis-suspended-plain';
/** The next page shows the suspended screen of Orbis: the one of the theme broke, or somebody wanted to see more. */
export function showOrbisOnce() {
  try {
    sessionStorage.setItem(onceKey, '1');
  } catch {
    // Then the page of the theme comes again, which still leads to Sentinel.
  }
}

const styleMark = 'data-orbis-saved-look';
const screenMark = 'data-orbis-saved-screen';
/** The look that is on this page already. What the script refused is not used here either. */
export function readSavedLook(): SavedLook | null {
  try {
    sessionStorage.removeItem(onceKey);
  } catch {
    // Nothing was remembered.
  }
  return document.querySelector(`style[${styleMark}]`) ? (read()?.look ?? null) : null;
}

export const asData = (blob: Blob) =>
  new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });

/** The script wore the colours of the last visit. The device may have changed between light and dark since. */
export function wearSavedLook({ id, glass, mode }: SavedLook) {
  const root = document.documentElement;
  if (mode === 'light' || mode === 'dark') root.dataset.desktopMode = mode;
  paint(root, { id, glass, wallpaper: null });
}
const savedScreen = () => document.querySelector<HTMLElement>(`[${screenMark}]`);
/** Somebody pressed the button before the page could answer. */
export const wasPressed = () => savedScreen()?.dataset.pressed !== undefined;
/** The page draws the same thing itself now. Its letters are there first, so that nothing jumps. */
export async function endSavedScreen() {
  if (!savedScreen()) return;
  await Promise.race([document.fonts?.ready, new Promise((done) => setTimeout(done, 400))]);
  requestAnimationFrame(() => requestAnimationFrame(() => savedScreen()?.remove()));
}
/** Leaves nothing of the theme on the page of Sentinel. False when there was nothing. */
export function takeOffSavedLook() {
  const root = document.documentElement;
  const sheet = document.querySelector(`style[${styleMark}]`);
  savedScreen()?.remove();
  if (!sheet) return false;
  sheet.remove();
  document.body.removeAttribute('part');
  for (const name of ['orbisTheme', 'orbisBase', 'orbisPainted', 'orbisThemeHeading', 'themeScheme', 'themeFrames']) delete root.dataset[name];
  root.removeAttribute('style');
  root.style.backgroundColor = '#000';
  return true;
}
