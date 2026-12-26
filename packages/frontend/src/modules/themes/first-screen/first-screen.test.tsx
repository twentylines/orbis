import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import {
  dropOtherFirstScreen,
  firstScreenBootstrap,
  firstScreenIsUp,
  firstScreenKey,
  firstScreenLimit,
  keepFirstScreen,
  raiseEmptyScreen,
  type FirstScreen,
} from './first-screen';
import { usedCss } from '../loader/used-css';
import { boxOf, markupOf } from './make-first-screen';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: false });

const screen = (change: Partial<FirstScreen> = {}): FirstScreen => ({
  v: 1,
  key: 'a',
  mode: 'dark',
  scheme: 'sage',
  ground: '#123',
  css: '.x{background:url("data:image/png,1")}',
  html: '<div part="startup" class="session-screen"><img src="data:image/png,1" alt=""><p><span data-first-screen-step="">Loading</span></p></div>',
  ...change,
});
const start = (stored: unknown, address = '/dashboard') => {
  window.history.replaceState(null, '', address);
  localStorage.setItem(firstScreenKey, typeof stored === 'string' ? stored : JSON.stringify(stored));
  new Function(firstScreenBootstrap)();
  return document.documentElement.querySelector(':scope > [data-orbis-first-screen]');
};
const root = document.documentElement;
beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  vi.useRealTimers();
  document.querySelector('[data-orbis-first-screen]')?.remove();
  localStorage.clear();
  sessionStorage.clear();
  delete root.dataset.themeScheme;
  delete root.dataset.desktopMode;
});

test('the first screen of a theme stands before anything was loaded, in its colours', () => {
  const host = start(screen());
  expect(host?.querySelector('[part="startup"] img')).not.toBeNull();
  expect(root.dataset).toMatchObject({ themeScheme: 'sage', desktopMode: 'dark' });
  vi.advanceTimersByTime(60_000);
  expect(document.querySelector('[data-orbis-first-screen]')).toBeNull();
});

test('it goes when another look or other colours arrive, so that their styles never mix', () => {
  const key = JSON.stringify(['/themes/a/', 'sage', null, 'dark']);
  start(screen({ key }));
  dropOtherFirstScreen('/themes/a/', 'sage');
  expect(firstScreenIsUp()).toBe(true);
  dropOtherFirstScreen('/themes/a/', null);
  expect(firstScreenIsUp()).toBe(false);
  start(screen({ key }));
  dropOtherFirstScreen('/themes/b/', 'sage');
  expect(firstScreenIsUp()).toBe(false);
});

test('after Orbis was started anew the screen for that is shown', () => {
  localStorage.setItem('orbis-restarted', '1');
  expect(start(screen({ booting: '<div>Starting</div>' }))?.textContent).toContain('Starting');
});

test.each([
  ['nothing readable', '{'],
  ['another version', { ...screen(), v: 2 }],
  ['a script', screen({ html: '<div><script>1</script></div>' })],
  ['a handler', screen({ html: '<div onclick="1"></div>' })],
  ['a frame', screen({ html: '<iframe src="data:image/png,1"></iframe>' })],
  ['a picture from an address', screen({ html: '<img src="https://example.invalid/a.png">' })],
  ['a picture from an address in a style', screen({ html: '<div style="background:url(//example.invalid)"></div>' })],
  ['styles from an address', screen({ css: '.x{background:url(https://example.invalid/a.png)}' })],
  ['imported styles', screen({ css: '@import "a.css";' })],
  ['more than fits', screen({ html: `<p>${'a'.repeat(firstScreenLimit)}</p>` })],
])('a stored screen with %s is not used', (_name, stored) => expect(start(stored)).toBeNull());

test('nobody who asked for the look of Orbis gets it, and the pages of Sentinel do not have it', () => {
  expect(start(screen(), '/dashboard?look=default')).toBeNull();
  expect(start(screen(), '/recovery/')).toBeNull();
  sessionStorage.setItem('orbis-look', 'default');
  expect(start(screen())).toBeNull();
  sessionStorage.setItem('orbis-look', 'sign-in');
  expect(start(screen(), '/login')).toBeNull();
  localStorage.setItem('orbis.dashboard.authorization.v1', 'x');
  expect(start(screen())).not.toBeNull();
});

test('it stays while something behind it still starts', async () => {
  vi.resetModules();
  const fresh = await import('./first-screen');
  start(screen());
  const first = fresh.holdFirstScreen();
  fresh.settleFirstScreen();
  expect(fresh.firstScreenIsUp()).toBe(true);
  fresh.tellFirstScreen('Installing Orbis');
  expect(document.querySelector('[data-orbis-first-screen]')?.textContent).toContain('Installing Orbis');
  const second = fresh.holdFirstScreen();
  first();
  await Promise.resolve();
  expect(fresh.firstScreenIsUp()).toBe(true);
  second();
  await Promise.resolve();
  expect(fresh.firstScreenIsUp()).toBe(false);
});

test('the start screen of a theme is written out with its first scene, a place for the step and no name of the account', () => {
  const nodes = [
    {
      type: 'scene',
      children: [
        { type: 'element', tag: 'h2', classes: ['title'], children: [{ type: 'text', text: [{ value: 'user.name' }] }] },
        { type: 'element', tag: 'p', children: [{ type: 'text', text: [{ value: 'session.step' }] }] },
      ],
    },
  ] as never;
  const markup = markupOf(nodes, false);
  expect(markup.querySelector('[part="startup"] .session-scene [data-own="title"]')).not.toBeNull();
  expect(markup.querySelector('[data-first-screen-step]')?.textContent).toBe('Loading your workspace');
});

test('values nobody uses are left out, also where a style rule counts as a group of rules, as in Firefox', () => {
  const css = ':root{--t-used:red;--t-idle:url("data:image/png,1")}[part~="startup"]{color:var(--t-used)}[part~="window"]{color:red}';
  const Group = globalThis.CSSGroupingRule;
  const Wide = Object.defineProperty(() => undefined, Symbol.hasInstance, {
    value: (rule: object) => rule instanceof CSSStyleRule || (Group !== undefined && rule instanceof Group),
  });
  vi.stubGlobal('CSSGroupingRule', Wide);
  try {
    const used = usedCss(css, new Set(['startup']), new Set());
    expect(used).toContain('--t-used');
    expect(used).not.toMatch(/--t-idle|window/);
  } finally {
    vi.unstubAllGlobals();
  }
});

test('a theme with large fonts keeps its first screen without them', () => {
  const font = `@font-face { font-family: "own"; src: url("data:font/woff2;base64,${'A'.repeat(firstScreenLimit)}"); }`;
  keepFirstScreen(screen({ css: `${font}\n.x{color:red}` }));
  expect(JSON.parse(localStorage.getItem(firstScreenKey) ?? 'null')).toMatchObject({ css: '\n.x{color:red}' });
  keepFirstScreen(screen({ html: 'A'.repeat(firstScreenLimit) }));
  expect(localStorage.getItem(firstScreenKey)).toBeNull();
});

test('while the server is blocked Orbis speaks in the box the browser kept of the theme, and loads nothing of its own behind it', async () => {
  const box = markupBox();
  start(screen({ box: `${box}<img src="https://example.invalid/a.png" alt=""><script>1</script>` }));
  vi.resetModules();
  const [{ RecoveryScene }, { StartupSurface }, { settleFirstScreen }, { act, cleanup, render }] = await Promise.all([
    import('@/components/recovery-progress/recovery-scene'),
    import('@/components/startup/startup-surface'),
    import('./first-screen'),
    import('@testing-library/react'),
  ]);
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    },
  );
  const behind = render(<StartupSurface initial />);
  expect(behind.container.querySelector('[data-themed]')).not.toBeNull();
  expect(behind.container.querySelector('.desktop-wallpaper-layer, .orbis-backdrop, canvas')).toBeNull();
  render(<RecoveryScene title="Restoring" status="Verifying" detail="Keep this page open" active progress={40} />);
  const own = (name: string) => document.querySelector(`.theme-box [data-own="${name}"]`);
  expect(own('bar')?.textContent).toBe('Restoring');
  expect(own('words')?.textContent).toBe('Verifying. Keep this page open');
  expect(own('answers')?.querySelector('progress')).not.toBeNull();
  expect(document.querySelector('.theme-box style')?.textContent).toContain('.x{');
  expect(document.querySelector('.theme-box :is(script, [src^="http"]), .orbit-sky')).toBeNull();
  act(() => settleFirstScreen());
  cleanup();
  vi.unstubAllGlobals();
});

function markupBox() {
  const text = (value: string) => ({ type: 'text', text: [{ value }] });
  const element = (tag: string, name: string, ...children: object[]) => ({ type: 'element', tag, classes: [name], children });
  const nodes = [
    element('h2', 'bar', text('question.title')),
    element('p', 'words', text('question.text')),
    element('div', 'answers', { type: 'slot', name: 'answers' }),
  ];
  return boxOf(nodes as never, {}).innerHTML;
}

test('an empty screen raised by the page itself goes after a while too', async () => {
  raiseEmptyScreen('/themes/a/', null);
  expect(document.querySelector('[data-orbis-first-screen]')).not.toBeNull();
  await vi.advanceTimersByTimeAsync(4000);
  expect(document.querySelector('[data-orbis-first-screen]')).toBeNull();
});

test('a browser without a picture asks for the look at once and stays empty when there is a theme', async () => {
  const look = { id: 'a', name: 'A', version: '1.0.0', api: 1, url: '/themes/a/' };
  const ask = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json({ theme: 'a', mode: null, scheme: 'sage', look }));
  const visit = async () => {
    new Function(firstScreenBootstrap)();
    await vi.advanceTimersByTimeAsync(0);
    return document.querySelector('[data-orbis-first-screen]');
  };
  localStorage.setItem('orbis.dashboard.authorization.v1', 'x');
  expect(await visit()).toBeNull();
  localStorage.clear();
  localStorage.setItem('orbis-theme-expected', JSON.stringify({ last: 'sign-in', 'sign-in': true }));
  expect(await visit()).toBeNull();
  expect(ask).not.toHaveBeenCalled();
  localStorage.clear();
  expect((await visit())?.childElementCount).toBe(0);
  expect(await window.orbisFirstLook).toMatchObject({ look });
  await vi.advanceTimersByTimeAsync(4000);
  expect(document.querySelector('[data-orbis-first-screen]')).toBeNull();
  ask.mockImplementation(async () => Response.json({ theme: null, mode: null, scheme: null, look: null }));
  expect(await visit()).toBeNull();
  window.orbisFirstLook = undefined;
  ask.mockRestore();
});
