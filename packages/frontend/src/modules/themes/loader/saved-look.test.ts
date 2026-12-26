import { readFileSync } from 'node:fs';
import { checkTemplate } from '@runtipi/common/schemas/theme/template';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { firstScreenLimit, forgetFirstScreen, savedLookKey } from '../first-screen/first-screen';
import { sleepMarkup } from '../first-screen/make-sleep-screen';
import { noteAsleep, readSavedLook, saveLook, showOrbisOnce, takeOffSavedLook, wasPressed, withPictures, type SavedScreen } from './saved-look';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: false });

const script = /<body>\s*<script>([\s\S]*?)<\/script>/.exec(readFileSync('recovery/index.html', 'utf8'))?.[1] ?? '';
const template = `<scene seconds="1"><p>Going</p></scene><scene><img src="assets/a.png" alt="">
<part name="power.wake"><span class="key"></span></part><if data="session.waking"><p>Waking up</p></if><if data="session.waking" not><p>Asleep</p></if></scene>`;
const { nodes } = checkTemplate(`<if data="session.reason" is="suspend">${template}</if>`, 'shutdown');
const drawn = (waking: boolean) => sleepMarkup(nodes, 'Home', waking) ?? undefined;
const screen = (change: Partial<SavedScreen> = {}, css = '[part~="shutdown"]{background:url("orbis-asset:assets/a.png")}'): SavedScreen => ({
  v: 2,
  key: 'hills 1',
  ground: 'rgb(1, 2, 3)',
  shade: 'light',
  look: {
    id: 'hills',
    name: 'Hills',
    glass: true,
    mode: null,
    scheme: 'olive',
    tokens: { light: { background: '#336699' }, dark: { background: '#112233' } } as SavedScreen['look']['tokens'],
    css,
    shutdown: nodes,
    pictures: { 'assets/a.png': 'data:image/png;base64,AA==' },
  },
  values: ':root{--theme-background:#336699}',
  size: ':root{--theme-background:#336699}'.length + css.length,
  palette: { '--desktop-line': 'red' },
  asleep: drawn(false),
  waking: drawn(true),
  ...change,
});
const root = document.documentElement;
const kept = () => localStorage.getItem(savedLookKey);
const stands = () => document.querySelector<HTMLElement>('body > [data-orbis-saved-screen]');
/** The page of Sentinel at an address of the dashboard, up to its first frame. */
function open(stored: unknown = screen(), { address = '/dashboard', width = 80 } = {}) {
  window.history.replaceState(null, '', address);
  if (stored !== undefined) localStorage.setItem(savedLookKey, typeof stored === 'string' ? stored : JSON.stringify(stored));
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({ width } as DOMRect);
  root.dataset.standby = '';
  new Function(script)();
  return stands();
}
beforeEach(() => {
  localStorage.setItem('orbis-theme-expected', '{"mine":true,"last":"mine"}');
  noteAsleep(true);
});
afterEach(() => {
  takeOffSavedLook();
  vi.restoreAllMocks();
  localStorage.clear();
  sessionStorage.clear();
  delete root.dataset.standby;
});

test('the button of the theme stands before anything of the page of Sentinel ran, in the colours of the theme', () => {
  const host = open();
  expect(host?.querySelector('[part="button power.wake"] [data-own="key"]')).not.toBeNull();
  expect(document.activeElement?.getAttribute('aria-label')).toBe('Wake Orbis');
  expect(host?.textContent).toContain('Asleep');
  expect(host?.querySelector('img')?.getAttribute('src')).toBe('data:image/png;base64,AA==');
  expect(root.dataset).toMatchObject({ orbisTheme: 'hills', themeScheme: 'olive', desktopMode: 'light' });
  expect(root.style.getPropertyValue('--desktop-line')).toBe('red');
  expect(root.style.backgroundColor).toBe('rgb(1, 2, 3)');
  expect(document.querySelector('style[data-orbis-saved-look]')?.textContent).not.toContain('orbis-asset:');
  expect(readSavedLook()).toMatchObject({ id: 'hills', scheme: 'olive' });
});

test('a press before the page can answer shows at once and is not lost', () => {
  const host = open();
  expect(wasPressed()).toBe(false);
  host?.querySelector<HTMLElement>('[data-own="key"]')?.click();
  expect(wasPressed()).toBe(true);
  expect(host?.textContent).toContain('Waking up');
  expect(host?.querySelector('[aria-busy="true"]')?.getAttribute('aria-label')).toBe('Waking Orbis');
});

test('while nobody knows whether Orbis sleeps only the ground of the theme stands', () => {
  noteAsleep(false);
  expect(open()).toBeNull();
  expect(root.dataset.orbisTheme).toBe('hills');
  expect(readSavedLook()).not.toBeNull();
});

test('a theme that does not draw the button leaves the first frame to its ground', () => {
  expect(sleepMarkup(checkTemplate('<p>Good night</p>', 'shutdown').nodes, undefined, false)).toBeNull();
  expect(sleepMarkup(checkTemplate(`<p>{clock.time}</p>${template}`, 'shutdown').nodes, undefined, false)).toBeNull();
  expect(open(screen({ asleep: undefined, waking: undefined }))).toBeNull();
  expect(readSavedLook()).not.toBeNull();
});

test.each<[string, unknown, number?]>([
  ['nothing readable', '{'],
  ['a cut end', JSON.stringify(screen()).slice(0, 300)],
  ['the form of an older Orbis', { who: 'mine', key: 'x', ground: '#000' }],
  ['no look', { ...screen(), look: undefined }],
  ['a script', screen({ asleep: '<div><script>1</script><button part="power.wake"></button></div>' })],
  ['a frame', screen({ waking: '<iframe src="data:image/png,1"></iframe>' })],
  ['a handler', screen({ asleep: '<button part="power.wake" onclick="1"></button>' })],
  ['a form', screen({ asleep: '<button part="power.wake" formaction="//example.invalid"></button>' })],
  ['a picture from an address', screen({ asleep: '<img src="https://example.invalid/a.png"><button part="power.wake"></button>' })],
  ['a picture from an address in a style', screen({ asleep: '<button part="power.wake" style="background:url(//example.invalid)"></button>' })],
  ['styles from an address', screen({}, '.x{background:url(https://example.invalid/a.png)}')],
  ['imported styles', screen({}, '@import "a.css";')],
  ['values from an address', screen({ values: ':root{--a:url(//example.invalid)}', size: 32 }, '')],
  ['lost styles', screen({ size: 9000 })],
  ['no button', screen({ asleep: '<div>Asleep</div>' })],
  ['a button nobody can see', screen(), 0],
  ['more than fits', screen({}, ' '.repeat(firstScreenLimit))],
])('a kept screen with %s is thrown away, and nothing of it stays on the page', (_name, stored, width) => {
  expect(open(stored, width === undefined ? {} : { width })).toBeNull();
  expect(kept()).toBeNull();
  expect(document.querySelector('style[data-orbis-saved-look]')).toBeNull();
  expect(root.dataset.orbisTheme).toBeUndefined();
  expect(root.getAttribute('style')).toBe('background-color: rgb(0, 0, 0);');
  expect(document.body.hasAttribute('part')).toBe(false);
  expect(readSavedLook()).toBeNull();
});

test('the pages of Sentinel and whoever asked for the look of Orbis get no theme, and it is kept', () => {
  const refused = (address?: string) => {
    const host = open(undefined, address ? { address } : {});
    expect(host).toBeNull();
    expect(readSavedLook()).toBeNull();
    expect(kept()).not.toBeNull();
  };
  localStorage.setItem(savedLookKey, JSON.stringify(screen()));
  refused('/dashboard?look=default');
  sessionStorage.setItem('orbis-look', 'default');
  refused();
  sessionStorage.clear();
  showOrbisOnce();
  refused();
  expect(open(undefined)).not.toBeNull();
  takeOffSavedLook();
  localStorage.removeItem('orbis-theme-expected');
  refused();
  localStorage.setItem('orbis-theme-expected', '{"mine":true,"last":"mine"}');
  delete root.dataset.standby;
  new Function(script)();
  expect(stands()).toBeNull();
});

test('it is made once for a look and again for another one, and goes with the first screen', async () => {
  const { v: _v, key: _key, ...made } = screen();
  const make = vi.fn(async () => made);
  await saveLook('hills 1', make);
  await saveLook('hills 1', make);
  expect(make).toHaveBeenCalledOnce();
  expect(open(undefined)).not.toBeNull();
  await saveLook('hills 2', make);
  expect(JSON.parse(kept() ?? '')).toMatchObject({ v: 2, key: 'hills 2' });
  forgetFirstScreen();
  expect(kept()).toBeNull();
});

test('a page that is left or changes its look meanwhile still has the one before, and one that cannot be made leaves none', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const { v: _v, key: _key, ...made } = screen();
  await saveLook('hills 1', async () => made);
  void saveLook('hills 2', () => new Promise(() => undefined));
  await saveLook(
    'hills 3',
    async () => made,
    () => false,
  );
  expect(JSON.parse(kept() ?? '')).toMatchObject({ key: 'hills 1' });
  await saveLook('hills 4', () => Promise.reject(new Error('gone')));
  expect(kept()).toBeNull();
});

test('large letters are left out before the screen is, and what is still too large is not kept', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const { v: _v, key: _key, ...made } = screen();
  const fill = (kind: string) => ({
    ...made,
    look: { ...made.look, pictures: { ...made.look.pictures, 'assets/b': `data:${kind};base64,${'A'.repeat(firstScreenLimit)}` } },
  });
  await saveLook('hills 1', async () => fill('font/woff2'));
  expect(Object.keys(JSON.parse(kept() ?? '').look.pictures)).toEqual(['assets/a.png']);
  await saveLook('hills 2', async () => fill('image/png'));
  expect(kept()).toBeNull();
});

test('a missing picture asks nobody', () => {
  expect(withPictures('url("orbis-asset:assets/b.png")', () => undefined)).toBe('url("data:,")');
});
