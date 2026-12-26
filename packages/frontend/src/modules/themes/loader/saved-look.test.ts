import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { stayPlain } from '../active-look';
import { readSavedLook, saveLook, showOrbisOnce, wearSavedLook, withPictures, type SavedLook } from './saved-look';

const look: SavedLook = {
  id: 'hills',
  name: 'Hills',
  glass: true,
  mode: null,
  scheme: 'olive',
  tokens: { light: { background: '#336699' }, dark: { background: '#112233' } } as SavedLook['tokens'],
  css: '[part~="shutdown"]{background:url("orbis-asset:assets/a.png")}',
  shutdown: null,
  pictures: { 'assets/a.png': 'data:image/png;base64,AA==' },
};
const records = new Map<string, unknown>();
const answer = (result?: unknown) => {
  const request = { result } as { result: unknown; onsuccess?: () => void };
  return request;
};
beforeEach(() => {
  records.clear();
  vi.stubGlobal('indexedDB', {
    open: () => {
      const transaction: { oncomplete?: () => void; objectStore: () => object } = {
        objectStore: () => ({
          put: (value: unknown, key: string) => answer(records.set(key, structuredClone(value))),
          get: (key: string) => answer(records.get(key)),
        }),
      };
      const request = answer({
        close: () => undefined,
        transaction: () => {
          queueMicrotask(() => transaction.oncomplete?.());
          return transaction;
        },
      });
      queueMicrotask(() => request.onsuccess?.());
      return request;
    },
  });
  localStorage.setItem('orbis-theme-expected', '{"mine":true,"last":"mine"}');
});
afterEach(() => {
  stayPlain(false);
  localStorage.clear();
  sessionStorage.clear();
  vi.unstubAllGlobals();
  document.head.innerHTML = '';
  document.documentElement.removeAttribute('style');
  delete document.documentElement.dataset.orbisTheme;
});

test('keeps the last look once, and gives it back only while this browser still expects it', async () => {
  const make = vi.fn(async () => look);
  await saveLook('mine', 'hills 1', '#336699', make);
  await saveLook('mine', 'hills 1', '#336699', make);
  expect(make).toHaveBeenCalledOnce();
  expect(JSON.parse(localStorage.getItem('orbis-saved-look') ?? '')).toEqual({ who: 'mine', key: 'hills 1', ground: '#336699' });
  expect(await readSavedLook()).toMatchObject({ id: 'hills', scheme: 'olive' });
  await saveLook('mine', 'hills 2', '', make);
  expect(make).toHaveBeenCalledTimes(2);
  expect(localStorage.getItem('orbis-saved-look')).toContain('"ground":"#000"');
  localStorage.removeItem('orbis-theme-expected');
  expect(await readSavedLook()).toBeNull();
});

test('a page that is left while the next look is made still has the one before, and a look that cannot be made leaves none', async () => {
  await saveLook('mine', 'hills 1', '#336699', async () => look);
  void saveLook('mine', 'hills 2', '#336699', () => new Promise(() => undefined));
  expect(await readSavedLook()).toMatchObject({ id: 'hills' });
  await saveLook('mine', 'hills 3', '#336699', () => Promise.reject(new Error('gone')));
  expect(await readSavedLook()).toBeNull();
});

test('the way out of a theme shows Orbis, for one page or for as long as it is asked', async () => {
  await saveLook('mine', 'hills 1', '#336699', async () => look);
  showOrbisOnce();
  expect(await readSavedLook()).toBeNull();
  expect(await readSavedLook()).not.toBeNull();
  stayPlain(true);
  expect(await readSavedLook()).toBeNull();
});

test('a browser without room keeps nothing and says nothing', async () => {
  vi.stubGlobal('indexedDB', undefined);
  await expect(saveLook('mine', 'hills 1', '#336699', async () => look)).resolves.toBeUndefined();
  expect(localStorage.getItem('orbis-saved-look')).toBeNull();
  expect(await readSavedLook()).toBeNull();
});

test('it is worn with pictures of its own, and a missing one asks nobody', () => {
  expect(withPictures('url("orbis-asset:assets/b.png")', () => undefined)).toBe('url("data:,")');
  wearSavedLook(look, 'dark');
  const sheets = [...document.querySelectorAll('style[data-orbis-saved-look]')].map(({ textContent }) => textContent).join('\n');
  expect(sheets).toContain('data:image/png;base64,AA==');
  expect(sheets).not.toContain('orbis-asset:');
  expect(document.documentElement.dataset).toMatchObject({ orbisTheme: 'hills', themeScheme: 'olive', desktopMode: 'dark' });
  expect(document.body.getAttribute('part')).toBe('session');
});
