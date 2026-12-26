import type { Tokens } from '@runtipi/common/schemas/theme/manifest';
import type { TemplateNode } from '@runtipi/common/schemas/theme/template';
import type { ColourMode } from '@/desktop/colour-mode';
import { staysPlain, type Who } from '../active-look';
import { coverPerson } from '../session/session-cover';
import { lastSeen } from '../expected-theme';
import { paint, valueSheet } from './paint';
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

type Mark = { who: Who; key: string; ground: string };

/** The page of Sentinel reads this before its first frame, in recovery/index.html. */
const markKey = 'orbis-saved-look';
const readMark = (): Mark | null => {
  try {
    return JSON.parse(localStorage.getItem(markKey) ?? 'null');
  } catch {
    return null;
  }
};

function access(mode: IDBTransactionMode, operation: (store: IDBObjectStore) => IDBRequest): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open('orbis-saved-look', 1);
    open.onupgradeneeded = () => open.result.createObjectStore('looks');
    open.onerror = open.onblocked = () => reject(open.error);
    open.onsuccess = () => {
      const database = open.result;
      const transaction = database.transaction('looks', mode);
      const request = operation(transaction.objectStore('looks'));
      transaction.oncomplete = () => {
        database.close();
        resolve(request.result);
      };
      transaction.onerror = transaction.onabort = () => {
        database.close();
        reject(transaction.error);
      };
    };
  });
}

/** `background` stands before the first frame where the theme has no screen of its own. Failing leaves the screen of Orbis, which needs nothing. */
export async function saveLook(who: Who, key: string, background: string, make: () => Promise<SavedLook>) {
  try {
    let mark = readMark();
    if (mark?.key !== key) {
      const look = { ...(await make()), server: coverPerson().server };
      await access('readwrite', (store) => store.put({ key, look }, 'last'));
      mark = { who, key, ground: (!look.shutdown && background) || '#000' };
    }
    localStorage.setItem(markKey, JSON.stringify({ ...mark, who } satisfies Mark));
  } catch {
    // Private windows and full disks have no room for it. The look before would be the wrong one.
    try {
      if (readMark()?.key !== key) localStorage.removeItem(markKey);
    } catch {
      // Then there was none either.
    }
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

export async function readSavedLook(): Promise<SavedLook | null> {
  try {
    const isPlain = sessionStorage.getItem(onceKey) !== null;
    sessionStorage.removeItem(onceKey);
    if (isPlain) return null;
  } catch {
    // Nothing was remembered.
  }
  const mark = readMark();
  if (!mark || staysPlain(mark.who) || lastSeen() !== mark.who) return null;
  const saved = (await access('readonly', (store) => store.get('last')).catch(() => null)) as { key: string; look: SavedLook } | null | undefined;
  return saved?.key === mark.key ? saved.look : null;
}

export const asData = (blob: Blob) =>
  new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });

const styleMark = 'data-orbis-saved-look';
/** Puts the colours and styles of a saved look on this page. */
export function wearSavedLook({ id, glass, scheme, tokens, css, pictures }: SavedLook, mode: 'light' | 'dark') {
  const root = document.documentElement;
  const asset = (path: string) => pictures[path];
  root.dataset.desktopMode = mode;
  document.body.setAttribute('part', 'session');
  if (scheme) root.dataset.themeScheme = scheme;
  for (const text of [valueSheet(tokens, asset), withPictures(css, asset)]) {
    const sheet = document.createElement('style');
    sheet.setAttribute(styleMark, '');
    sheet.textContent = text;
    document.head.append(sheet);
  }
  paint(root, { id, glass, wallpaper: null });
}
