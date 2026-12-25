import type { ThemeManifest } from '@runtipi/common/schemas/theme/manifest';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { documentDrafts } from '@/desktop/page-frame';
import { currentLook, endLookSession, setLook, staysPlain, stayPlain } from '../active-look';
import type { ThemeChoice } from '../theme-choice';
import * as loader from './theme-loader';
import { showWayBack } from './way-back';

const { answers, toastError, dismiss, confirm } = vi.hoisted(() => ({
  dismiss: vi.fn(),
  answers: new Map<string, () => Response | Promise<Response>>(),
  toastError: vi.fn(),
  confirm: vi.fn(async () => true),
}));
const sent: { url: string; body: unknown }[] = [];
let keep: boolean | Promise<boolean> = true;

vi.mock('react-hot-toast', () => ({ default: { error: toastError, dismiss } }));
vi.mock('@/desktop/confirmation', () => ({ confirmDiscard: confirm }));
vi.mock('./theme-page', () => ({ createThemePage: () => ({ View: () => null, shows: () => false }) }));
vi.mock('./way-back', () => ({ showWayBack: vi.fn(), hideWayBack: () => undefined, askToKeep: async () => keep }));
vi.mock('@/lib/dashboard-session-transport', () => ({
  dashboardFetch: async (url: string, init?: RequestInit) => {
    if (init?.method === 'PUT') sent.push({ url, body: JSON.parse(String(init.body)) });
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
  loader.hideTheme();
  setLook(null);
  stayPlain(false);
  documentDrafts.clear();
  answers.clear();
  sent.length = 0;
  keep = true;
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

test('trying a look keeps and saves it only after somebody said so', async () => {
  const choice = offerTheme('hills');
  expect(await loader.tryLook(choice)).toBe(true);
  expect(sent).toEqual([{ url: '/api/themes/mine', body: { theme: 'hills', mode: null, scheme: null } }]);
  expect(styles()).toEqual(['hills', 'hills']);
});

test('without an answer the look before is back and nothing was saved', async () => {
  await start(offerTheme('lake'));
  const before = currentLook();
  keep = false;
  expect(await loader.tryLook(offerTheme('hills'))).toBe(false);
  expect(currentLook()).toBe(before);
  expect(styles()).toEqual(['lake', 'lake']);
  expect(sent).toEqual([]);
});

test('a new look that cannot be loaded completely never replaces the old one', async () => {
  await start(offerTheme('lake'));
  const before = currentLook();
  const broken = offerTheme('hills', { css: 'x{background:url("orbis-asset:assets/gone.png")}' });
  await expect(loader.tryLook(broken)).rejects.toThrow('"assets/gone.png" could not be read.');
  expect(currentLook()).toBe(before);
  await expect(loader.tryLook({ ...broken, look: { ...broken.look, url: '/nowhere' } })).rejects.toThrow('not there any more');
  expect(styles()).toEqual(['lake', 'lake']);
});

test('a choice the server does not take brings the look before back with its reason', async () => {
  await start(offerTheme('lake'));
  answers.set('/api/themes/mine', () => Response.json({ message: 'Hills cannot be used.' }, { status: 409 }));
  await expect(loader.tryLook(offerTheme('hills'))).rejects.toThrow('Hills cannot be used.');
  expect(currentLook()?.id).toBe('lake');
});

test('unsaved work is asked about before a look changes, and "Keep editing" changes nothing', async () => {
  documentDrafts.add('form');
  confirm.mockResolvedValue(false);
  expect(await loader.tryLook(offerTheme('hills'))).toBe(false);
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
  expect(sessionStorage.getItem('orbis-look')).toBe('default');
  expect(said()).toContain('This tab shows the Orbis look.');
});

test('an updated theme of the same shape comes in quietly, another shape is offered', async () => {
  const { signal } = new AbortController();
  await start(offerTheme('lake'));
  const update = offerTheme('lake2');
  await loader.followChoice(update, { who: 'mine', signal });
  expect(currentLook()?.id).toBe('lake2');
  expect(styles()).toEqual(['lake2', 'lake2']);
  await loader.followChoice(offerTheme('windows', { presentation: { pages: 'window' } }), { who: 'mine', signal });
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
  await loader.followChoice(offerTheme('lake3', { templates: { 'page.settings': [] } }), { who: 'mine', signal });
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

test('even a colour-only theme with unreadable text has an independent way back', async () => {
  vi.mocked(showWayBack).mockClear();
  await start(offerTheme('white', { tokens: { ink: '#ffffff', surface: '#ffffff' } }));
  expect(showWayBack).toHaveBeenCalledOnce();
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

test.each([true, false])('keeping a draft prevents trial rollback after Keep = %s', async (save) => {
  await start(offerTheme('lake'));
  const decision = Promise.withResolvers<boolean>();
  keep = decision.promise;
  answers.set('/api/themes/mine', () => Response.json({ message: 'Not saved.' }, { status: 409 }));
  const trying = loader.tryLook(offerTheme('windows', { presentation: { pages: 'window' } }));
  await vi.waitFor(() => expect(currentLook()?.id).toBe('windows'));
  documentDrafts.add('form');
  confirm.mockResolvedValue(false);
  vi.mocked(showWayBack).mockClear();
  decision.resolve(save);
  if (save) await expect(trying).rejects.toThrow('Not saved.');
  else expect(await trying).toBe(false);
  expect(confirm).toHaveBeenCalledOnce();
  expect(currentLook()?.id).toBe('windows');
  expect(showWayBack).toHaveBeenCalledOnce();
});

test('a cancelled trial cannot restore a theme from an ended session', async () => {
  await start(offerTheme('lake'));
  const decision = Promise.withResolvers<boolean>();
  keep = decision.promise;
  const trying = loader.tryLook(offerTheme('hills'));
  await vi.waitFor(() => expect(currentLook()?.id).toBe('hills'));
  endLookSession();
  loader.hideTheme();
  decision.resolve(false);
  expect(await trying).toBe(false);
  expect(currentLook()).toBeNull();
});

test('a draft preview always goes back and cannot save a choice', async () => {
  await start(offerTheme('lake'));
  const before = currentLook();
  keep = true;
  expect(await loader.tryLook(offerTheme('hills'), true)).toBe(false);
  expect(currentLook()).toBe(before);
  expect(styles()).toEqual(['lake', 'lake']);
  expect(sent).toEqual([]);
});
