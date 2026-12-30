import type { ThemeManifest } from '@runtipi/common/schemas/theme/manifest';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { documentDrafts } from '@/desktop/page-frame';
import { currentLook, endLookSession, lookBroke, setLook, staysPlain, stayPlain } from '../active-look';
import { firstChoice, type ThemeChoice } from '../theme-choice';
import * as loader from './theme-loader';
import { showPreview, showWayBack } from './way-back';

const { answers, toastError, dismiss, confirm } = vi.hoisted(() => ({
  dismiss: vi.fn(),
  answers: new Map<string, () => Response | Promise<Response>>(),
  toastError: vi.fn(),
  confirm: vi.fn(async () => true),
}));
const sent: { url: string; body: unknown; keepalive?: boolean }[] = [];

vi.mock('react-hot-toast', () => ({ default: { error: toastError, dismiss } }));
vi.mock('@/desktop/confirmation', () => ({ confirmDiscard: confirm }));
vi.mock('./theme-page', () => ({ createThemePage: () => ({ View: () => null, shows: () => false }) }));
vi.mock('./way-back', () => ({ showWayBack: vi.fn(), showPreview: vi.fn(), hideWayBack: vi.fn() }));
vi.mock('@/lib/dashboard-session-transport', () => ({
  dashboardFetch: async (url: string, init?: RequestInit) => {
    if (init?.method === 'PUT') sent.push({ url, body: JSON.parse(String(init.body)), ...(init.keepalive && { keepalive: true }) });
    return answers.get(url)?.() ?? new Response('{}', { status: 404 });
  },
}));

const manifest = (id: string, changes: Partial<ThemeManifest> = {}): ThemeManifest => ({
  api: 1,
  engine: '1.0',
  id,
  name: `Theme ${id}`,
  version: '1.0.0',
  tokens: {},
  dark: {},
  presentation: {},
  phone: {},
  tablet: {},
  sounds: {},
  icons: {},
  limits: {},
  windows: {},
  schemes: [],
  screenshots: [],
  changes: [],
  ...changes,
});
function offerTheme(
  id: string,
  {
    css = '',
    assets = {},
    templates = {},
    ...changes
  }: { css?: string; assets?: Record<string, string>; templates?: object } & Partial<ThemeManifest> = {},
) {
  const url = `/api/themes/files/${id}/look.json`;
  answers.set(url, () => Response.json({ manifest: manifest(id, changes), css, templates, assets }));
  return { theme: id, mode: null, scheme: null, look: { id, name: `Theme ${id}`, version: '1.0.0', api: 1, url } } satisfies ThemeChoice;
}
const start = (choice: ThemeChoice, late = false) =>
  loader.startTheme(choice, { who: 'mine', signal: new AbortController().signal, late: () => late });
const styles = () => Array.from(document.querySelectorAll('style[data-orbis-theme-style]'), (style) => style.getAttribute('data-orbis-theme-style'));
/** Presses the button of the last message. */
const take = () => toastError.mock.calls.at(-1)?.[0]?.props.children[1].props.onClick();
const said = () => JSON.stringify(toastError.mock.calls.at(-1)?.[0]?.props ?? null);

beforeEach(() => {
  let count = 0;
  URL.createObjectURL = () => `blob:${++count}`;
  URL.revokeObjectURL = vi.fn();
  answers.set('/api/themes/mine', () => Response.json({ theme: null, mode: null, scheme: null, look: null }));
});
afterEach(() => {
  vi.useRealTimers();
  loader.hideTheme();
  setLook(null);
  stayPlain(false);
  documentDrafts.clear();
  answers.clear();
  sent.length = 0;
  confirm.mockReset().mockResolvedValue(true);
  toastError.mockReset();
  dismiss.mockReset();
  localStorage.clear();
});

test('shows the chosen theme with its pictures inside of this tab', async () => {
  answers.set('/a.png', () => new Response('x'));
  await start(offerTheme('hills', { css: '[part~="card"]{background:url("orbis-asset:assets/a.png")}', assets: { 'assets/a.png': '/a.png' } }));
  expect(currentLook()?.id).toBe('hills');
  expect(document.head.innerHTML).toContain('url("blob:1")');
  expect(document.head.innerHTML).not.toContain('orbis-asset:');
});

test('a theme on top of Orbis keeps the pages of Orbis and brings its own bars', async () => {
  const bar = [{ type: 'element', tag: 'b', children: [] }];
  await start(offerTheme('bars', { presentation: { base: 'orbis' }, templates: { topbar: bar } }));
  const theme = currentLook()?.theme;
  expect(theme).toMatchObject({ keepsOrbis: true, topbar: { has: { tray: false, leave: false, search: false } } });
  expect(theme?.dock).toBeUndefined();
  const root = document.documentElement;
  const stop = theme?.paint(root);
  expect([root.dataset.orbisBase, root.dataset.orbisTheme]).toEqual(['bars', undefined]);
  stop?.();
  expect(root.dataset.orbisBase).toBeUndefined();
});

test('a theme that arranges the whole screen shows one page at a time unless it has windows', async () => {
  const shell = [{ type: 'slot', name: 'windows' }];
  await start(offerTheme('desk', { presentation: { pages: 'window' }, templates: { shell } }));
  expect(currentLook()?.fills).toBeFalsy();
  await start(offerTheme('poster', { templates: { shell } }));
  expect(currentLook()?.fills).toBe(true);
});

test('one missing picture leaves out that picture alone at a start', async () => {
  await start(offerTheme('hills', { css: '[part~="card"]{background:url("orbis-asset:assets/gone.png")}' }));
  expect(currentLook()?.id).toBe('hills');
  expect(document.head.innerHTML).toContain('url("data:,")');
});

test('a theme whose files are gone leaves the look of Orbis and gives the reason', async () => {
  const choice = offerTheme('hills');
  answers.delete(choice.look.url);
  await expect(start(choice)).rejects.toThrow('Its files are not there any more.');
  expect(currentLook()).toBeNull();
  expect(styles()).toEqual([]);
});

test('a withdrawn theme says why the look of Orbis is there', async () => {
  await start({ theme: 'hills', mode: null, scheme: null, look: null, problem: { name: 'Hills', reason: 'It was withdrawn: too slow.' } });
  expect(currentLook()).toBeNull();
  expect(said()).toContain('It was withdrawn: too slow.');
});

test('a theme that arrives after the start is offered and changes nothing by itself', async () => {
  await start(offerTheme('hills'), true);
  expect(currentLook()).toBeNull();
  expect(said()).toContain('took longer than usual');
});

test('a chosen look is there and saved at once, without a question', async () => {
  const choice = offerTheme('hills');
  expect(await loader.wearLook(choice)).toBe(true);
  expect(sent).toEqual([{ url: '/api/themes/mine', body: { theme: 'hills', mode: null, scheme: null }, keepalive: true }]);
  expect(styles()).toEqual(['hills', 'hills']);
  expect(document.documentElement.dataset.themeFrames).toBe('');
  expect(toastError).not.toHaveBeenCalled();
});

test('other colours of the same theme are saved at once and keep the mode and unsaved work', async () => {
  const schemes = [{ id: 'sage', name: 'Sage', tokens: { accent: '#667744' }, dark: {} }];
  const choice = offerTheme('lake', { schemes });
  await start({ ...choice, mode: 'dark' });
  documentDrafts.add('form');
  expect(await loader.wearLook({ ...choice, scheme: 'sage' })).toBe(true);
  expect(confirm).not.toHaveBeenCalled();
  expect(currentLook()?.theme).toMatchObject({ scheme: 'sage', mode: 'dark' });
  expect(sent.at(-1)?.body).toEqual({ theme: 'lake', mode: 'dark', scheme: 'sage' });
});

test('other colours read only what the theme did not bring yet', async () => {
  const schemes = [{ id: 'sage', name: 'Sage', tokens: {}, dark: {}, wallpaper: 'assets/sage.webp' }];
  const assets = { 'assets/sky.webp': '/sky.webp', 'assets/sage.webp': '/sage.webp' };
  const choice = offerTheme('lake', { schemes, assets, wallpaper: 'assets/sky.webp', css: 'a { background: url(orbis-asset:assets/sky.webp) }' });
  const asked: string[] = [];
  for (const url of [choice.look.url, ...Object.values(assets)]) {
    const answer = answers.get(url) ?? (() => new Response('picture'));
    answers.set(url, () => {
      asked.push(url);
      return answer();
    });
  }
  await start(choice);
  expect(asked.splice(0)).toEqual([choice.look.url, '/sky.webp']);
  expect(await loader.wearLook({ ...choice, scheme: 'sage' })).toBe(true);
  expect(asked).toEqual(['/sage.webp']);
  // The look before is emptied when the new one has proved itself, and both were made of the same files.
  vi.useFakeTimers();
  for (const scheme of [null, 'sage']) {
    const worn = loader.wearLook({ ...choice, scheme });
    await vi.advanceTimersByTimeAsync(6000);
    expect(await worn).toBe(true);
    expect(document.head.innerHTML).toMatch(/background: ?url\(blob:/);
  }
  vi.useRealTimers();
});

test('of two quick choices the last one stays', async () => {
  const first = offerTheme('hills');
  const answer = Promise.withResolvers<Response>();
  answers.set(first.look.url, () => answer.promise);
  const both = [loader.wearLook(first), loader.wearLook(offerTheme('lake'))];
  answer.resolve(Response.json({ manifest: manifest('hills'), css: '', templates: {}, assets: {} }));
  expect(await Promise.all(both)).toEqual([false, true]);
  expect(currentLook()?.id).toBe('lake');
  expect(sent.map(({ body }) => (body as { theme: string }).theme)).toEqual(['lake']);

  const saved = Promise.withResolvers<Response>();
  answers.set('/api/themes/mine', () => saved.promise);
  const slow = loader.wearLook(offerTheme('hills'));
  await vi.waitFor(() => expect(sent).toHaveLength(2));
  answers.set('/api/themes/mine', () => Response.json({ look: null }));
  const last = loader.wearLook(offerTheme('sea'));
  await vi.waitFor(() => expect(currentLook()?.id).toBe('sea'));
  saved.resolve(Response.json({ look: null }));
  await Promise.all([slow, last]);
  expect(currentLook()?.id).toBe('sea');
  expect(sent.map(({ body }) => (body as { theme: string }).theme)).toEqual(['lake', 'hills', 'sea']);
});

test('a chosen look that hides everything is never saved, and the look before is back with the reason', async () => {
  await start(offerTheme('lake'));
  const before = currentLook();
  document.body.innerHTML = '<div class="desktop"><button>Settings</button></div>';
  Element.prototype.checkVisibility = () => currentLook()?.id !== 'hills';
  document.elementFromPoint = () => document.querySelector('button');
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(10, 10, 80, 30));
  await expect(loader.wearLook(offerTheme('hills'))).rejects.toThrow('Theme hills does not work here, so your look before is back.');
  expect(currentLook()).toBe(before);
  expect(sent).toEqual([]);
  expect(await loader.wearLook(offerTheme('sea'))).toBe(true);
  document.body.replaceChildren();
});

test('a chosen look that breaks a moment later gives way to the one before, also on the server', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  await start(offerTheme('lake'));
  await loader.wearLook(offerTheme('hills'));
  loader.failTheme(new Error('x'));
  expect(currentLook()?.id).toBe('lake');
  expect(said()).toContain('Theme hills does not work here, so your look before is back.');
  await vi.waitFor(() => expect(sent.at(-1)?.body).toEqual({ theme: 'lake', mode: null, scheme: null }));
});

test('a new look that cannot be loaded completely never replaces the old one', async () => {
  await start(offerTheme('lake'));
  const before = currentLook();
  const broken = offerTheme('hills', { css: 'x{background:url("orbis-asset:assets/gone.png")}' });
  await expect(loader.wearLook(broken)).rejects.toThrow('"assets/gone.png" could not be read.');
  expect(currentLook()).toBe(before);
  await expect(loader.wearLook({ ...broken, look: { ...broken.look, url: '/nowhere' } })).rejects.toThrow('not there any more');
  expect(styles()).toEqual(['lake', 'lake']);
});

test('a choice the server does not take brings the look before back with its reason', async () => {
  await start(offerTheme('lake'));
  answers.set('/api/themes/mine', () => Response.json({ message: 'Hills cannot be used.' }, { status: 409 }));
  await expect(loader.wearLook(offerTheme('hills'))).rejects.toThrow('Hills cannot be used.');
  expect(currentLook()?.id).toBe('lake');
});

test('unsaved work is asked about before a look changes, and "Keep editing" changes nothing', async () => {
  documentDrafts.add('form');
  confirm.mockResolvedValue(false);
  expect(await loader.wearLook(offerTheme('hills'))).toBe(false);
  expect(currentLook()).toBeNull();
  await start(offerTheme('lake'));
  await loader.returnToOrbis();
  expect(currentLook()?.id).toBe('lake');
  expect(sent).toEqual([]);
});

test('the way back works in this tab even when the server does not answer', async () => {
  await start(offerTheme('lake'));
  answers.set('/api/themes/mine', () => Promise.reject(new Error('Failed to fetch')));
  await loader.returnToOrbis();
  expect(currentLook()).toBeNull();
  expect(styles()).toEqual([]);
  expect(document.documentElement.dataset.themeFrames).toBeUndefined();
  expect(sessionStorage.getItem('orbis-look')).toBe('default');
  expect(said()).toContain('This tab shows the Orbis look.');
});

test('another theme chosen in another tab comes at once, but only offers itself over unsaved work', async () => {
  const { signal } = new AbortController();
  await start(offerTheme('lake'));
  const windows = offerTheme('windows', { presentation: { pages: 'window' } });
  documentDrafts.add('form');
  await loader.followChoice(windows, { who: 'mine', signal });
  expect(currentLook()?.id).toBe('lake');
  expect(said()).toContain('is ready');
  documentDrafts.clear();
  await loader.followChoice(windows, { who: 'mine', signal });
  expect(currentLook()?.id).toBe('windows');
  await loader.followChoice({ theme: null, mode: null, scheme: null, look: null }, { who: 'mine', signal });
  expect(currentLook()).toBeNull();
});

test('a choice that did not reach the server before the page was loaded again is sent once more', async () => {
  const choice = offerTheme('hills');
  const answer = Promise.withResolvers<Response>();
  answers.set('/api/themes/mine', () => answer.promise);
  const wearing = loader.wearLook(choice);
  await vi.waitFor(() => expect(sent).toHaveLength(1));
  answers.set('/api/themes/mine', () => Response.json(choice));
  expect(await firstChoice('mine', new AbortController().signal)).toMatchObject({ theme: 'hills' });
  expect(sent.map(({ body }) => body)).toEqual([sent[0]?.body, sent[0]?.body]);
  answer.resolve(Response.json(choice));
  await wearing;
  await firstChoice('mine', new AbortController().signal);
  expect(sent).toHaveLength(2);
});

test('an updated theme of the same shape comes in quietly, another shape is offered', async () => {
  const { signal } = new AbortController();
  await start(offerTheme('lake'));
  const update = offerTheme('lake2');
  await loader.followChoice(update, { who: 'mine', signal });
  expect(currentLook()?.id).toBe('lake2');
  expect(styles()).toEqual(['lake2', 'lake2']);
  const other = offerTheme('lake3', { presentation: { pages: 'window' } });
  await loader.followChoice({ ...other, theme: 'lake2' }, { who: 'mine', signal });
  expect(currentLook()?.id).toBe('lake2');
  expect(said()).toContain('is ready');
});

test('a removed theme stays complete on an open page until somebody has time', async () => {
  const { signal } = new AbortController();
  await start(offerTheme('windows', { presentation: { pages: 'window' } }));
  await loader.followChoice(
    { theme: 'windows', mode: null, scheme: null, look: null, problem: { name: 'Windows', reason: 'It is damaged.' } },
    { who: 'mine', signal },
  );
  expect(currentLook()?.id).toBe('windows');
  expect(said()).toContain('It is damaged.');
});

test('a look that never let Orbis finish is not tried again by itself', async () => {
  const choice = offerTheme('hills');
  const long = Date.now() - 60_000;
  localStorage.setItem('orbis-theme-starts', JSON.stringify([1, 2].map((id) => ({ id: String(id), look: choice.look.url, at: long }))));
  await start(choice);
  expect(currentLook()).toBeNull();
  expect(said()).toContain('did not finish starting');
  await loader.followChoice(choice, { who: 'mine', signal: new AbortController().signal });
  expect(currentLook()).toBeNull();
  take();
  await vi.waitFor(() => expect(currentLook()?.id).toBe('hills'));
});

test('new colours keep the pages that are drawn, and only another arrangement is offered', async () => {
  const { signal } = new AbortController();
  const templates = { 'page.settings': [{ kind: 'module', name: 'settings.general' }] };
  await start(offerTheme('lake', { templates }));
  const page = currentLook()?.theme?.pages.settings;
  expect(page).toBeDefined();
  await loader.followChoice(offerTheme('lake2', { templates, tokens: { accent: '#990000' } }), { who: 'mine', signal });
  expect(currentLook()?.id).toBe('lake2');
  expect(currentLook()?.theme?.pages.settings).toBe(page);
  const other = offerTheme('lake3', { templates: { 'page.settings': [] } });
  await loader.followChoice({ ...other, theme: 'lake2' }, { who: 'mine', signal });
  expect(currentLook()?.id).toBe('lake2');
  expect(said()).toContain('is ready');
});

test('a look that arrives after the session has ended never appears in the next one', async () => {
  const choice = offerTheme('hills');
  await start(choice, true);
  const answer = Promise.withResolvers<Response>();
  answers.set(choice.look.url, () => answer.promise);
  take();
  endLookSession();
  answer.resolve(Response.json({ manifest: manifest('hills'), css: '', templates: {}, assets: {} }));
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(currentLook()).toBeNull();
  expect(toastError).toHaveBeenCalledOnce();
});

test('an offer goes with the session it was made in', async () => {
  await start(offerTheme('hills'), true);
  endLookSession();
  expect(dismiss).toHaveBeenCalledWith('orbis-theme');
});

test('going back to Orbis stops a look that is still on its way', async () => {
  await start(offerTheme('lake'));
  const next = offerTheme('lake2');
  const answer = Promise.withResolvers<Response>();
  answers.set(next.look.url, () => answer.promise);
  const following = loader.followChoice(next, { who: 'mine', signal: new AbortController().signal }).catch(() => undefined);
  await loader.returnToOrbis();
  answer.resolve(Response.json({ manifest: manifest('lake2'), css: '', templates: {}, assets: {} }));
  await following;
  expect(currentLook()).toBeNull();
});

test('a broken workspace goes on in the look of Orbis', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  await start(offerTheme('hills'));
  loader.failTheme(new Error('x'));
  expect(currentLook()).toBeNull();
  expect(styles()).toEqual([]);
  expect(said()).toContain('stopped working');
});

test('without a session the way back changes only the sign-in page of this tab', async () => {
  await loader.startTheme(offerTheme('hills'), { who: 'sign-in', signal: new AbortController().signal, late: () => false });
  expect(await loader.returnToOrbis()).toBe(true);
  expect(currentLook()).toBeNull();
  expect(sent).toEqual([]);
  expect(toastError).not.toHaveBeenCalled();
  expect([staysPlain('sign-in'), staysPlain('mine')]).toEqual([true, false]);
  stayPlain('sign-in');
  sessionStorage.clear();
});

test('retry asks about work started during the download and releases the refused theme', async () => {
  const choice = offerTheme('hills');
  const at = Date.now() - 60_000;
  localStorage.setItem('orbis-theme-starts', JSON.stringify(['a', 'b'].map((id) => ({ id, look: choice.look.url, at }))));
  await start(choice);
  const answer = Promise.withResolvers<Response>();
  answers.set('/hill.png', () => answer.promise);
  offerTheme('hills', { wallpaper: 'assets/hill.png', assets: { 'assets/hill.png': '/hill.png' } });
  confirm.mockResolvedValue(false);
  take();
  documentDrafts.add('form');
  answer.resolve(new Response('picture'));
  await vi.waitFor(() => expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:1'));
  expect(confirm).toHaveBeenCalledOnce();
  expect(currentLook()).toBeNull();
});

test('unsaved work stays when a choice cannot be saved', async () => {
  await start(offerTheme('lake'));
  answers.set('/api/themes/mine', () => Response.json({ message: 'Not saved.' }, { status: 409 }));
  await expect(loader.wearLook(offerTheme('windows', { presentation: { pages: 'window' } }))).rejects.toThrow('Not saved.');
  expect(currentLook()?.id).toBe('lake');
});

test('a choice of an ended session is not saved in the next one', async () => {
  await start(offerTheme('lake'));
  const choice = offerTheme('hills');
  const answer = Promise.withResolvers<Response>();
  answers.set(choice.look.url, () => answer.promise);
  const choosing = loader.wearLook(choice);
  endLookSession();
  loader.hideTheme();
  answer.resolve(Response.json({ manifest: manifest('hills'), css: '', templates: {}, assets: {} }));
  expect(await choosing).toBe(false);
  expect(currentLook()).toBeNull();
  expect(sent).toEqual([]);
});

test('a draft preview goes back when somebody says so and saves nothing', async () => {
  await start(offerTheme('lake'));
  const before = currentLook();
  await loader.previewLook(offerTheme('hills'));
  expect(currentLook()?.id).toBe('hills');
  expect(vi.mocked(showPreview).mock.lastCall?.[0]).toBe('Theme hills');
  await loader.followChoice(offerTheme('sea'), { who: 'mine', signal: new AbortController().signal });
  expect(currentLook()?.id).toBe('hills');
  vi.mocked(showPreview).mock.lastCall?.[1]();
  await vi.waitFor(() => expect(currentLook()).toBe(before));
  expect(sent).toEqual([]);
});

test('the way back stays out of sight until the look has trouble or somebody presses Esc three times', async () => {
  vi.useFakeTimers();
  vi.mocked(showWayBack).mockClear();
  await start(offerTheme('white', { tokens: { ink: '#ffffff', surface: '#ffffff' } }));
  await vi.advanceTimersByTimeAsync(10_000);
  expect(showWayBack).not.toHaveBeenCalled();
  const pressEscape = () => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
  pressEscape();
  pressEscape();
  window.dispatchEvent(new KeyboardEvent('keydown', { key: 'a' }));
  pressEscape();
  expect(showWayBack).not.toHaveBeenCalled();
  pressEscape();
  pressEscape();
  expect(showWayBack).toHaveBeenCalledWith(expect.objectContaining({ name: 'Theme white' }), true);
  window.dispatchEvent(new Event(lookBroke));
  expect(showWayBack).toHaveBeenLastCalledWith(expect.objectContaining({ name: 'Theme white' }), false);
  vi.useRealTimers();
});

test('three times Esc offers nothing when the desktop menu of the theme goes back by itself, but trouble still does', async () => {
  vi.mocked(showWayBack).mockClear();
  const menu = [{ kind: 'part', name: 'menu.item', action: 'orbis-look', children: [] }];
  await start(offerTheme('classic', { presentation: { pages: 'window' }, templates: { shell: [], 'menu.desktop': menu } }));
  expect(currentLook()?.theme?.leaves).toBe(true);
  for (let i = 0; i < 3; i++) window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
  expect(showWayBack).not.toHaveBeenCalled();
  window.dispatchEvent(new Event(lookBroke));
  expect(showWayBack).toHaveBeenCalledWith(expect.objectContaining({ name: 'Theme classic' }), false);
});

test('the sign-in page has no such menu, so Esc three times still leads out of the look there', async () => {
  const menu = [{ kind: 'part', name: 'menu.item', action: 'orbis-look', children: [] }];
  const choice = offerTheme('classic', { presentation: { pages: 'window' }, templates: { shell: [], 'menu.desktop': menu } });
  await loader.startTheme(choice, { who: 'sign-in', signal: new AbortController().signal, late: () => false });
  for (let i = 0; i < 3; i++) window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
  expect(showWayBack).toHaveBeenCalledWith(expect.objectContaining({ name: 'Theme classic' }), true);
});

test('the sign-in page waits only for its own pictures, and the desktop for the others', async () => {
  const [mark, icon] = ['assets/mark.png', 'assets/start.png'];
  const choice = offerTheme('hills', {
    css: `[part="login"] { background: url("orbis-asset:${mark}"); } [part="taskbar"] { background: url("orbis-asset:${icon}"); }`,
    assets: { [mark]: '/files/mark.png', [icon]: '/files/start.png' },
  });
  let arrive: (response: Response) => void = () => undefined;
  answers.set('/files/mark.png', () => new Response('mark'));
  answers.set(
    '/files/start.png',
    () =>
      new Promise((done) => {
        arrive = done;
      }),
  );
  const begin = (who: 'sign-in' | 'mine') => loader.startTheme(choice, { who, signal: new AbortController().signal, late: () => false });
  await begin('sign-in');
  const text = [...document.querySelectorAll('style[data-orbis-theme-style]')].map(({ textContent }) => textContent).join('');
  expect(text).toContain('url("blob:');
  expect(text).toContain('url("/files/start.png")');
  let isReady = false;
  const signedIn = begin('mine').then(() => {
    isReady = true;
  });
  await Promise.resolve();
  expect(isReady).toBe(false);
  arrive(new Response('icon'));
  await signedIn;
  expect(isReady).toBe(true);
});
