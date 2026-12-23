import { afterEach, expect, test, vi } from 'vitest';
import { coveredViewportInsets, hiddenViewportBottom, watchTabViewport, watchViewportInsets } from './window-viewport';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

test('a desktop tab retains its height through toolbar travel, without locking real resizes', () => {
  vi.useFakeTimers();
  vi.stubGlobal('matchMedia', () => ({ matches: true }));
  const shell = document.createElement('div');
  const active = () => shell.style.getPropertyValue('--orbis-tab-height');
  const visibility = vi.spyOn(document, 'visibilityState', 'get');
  const change = (state: DocumentVisibilityState) => {
    visibility.mockReturnValue(state);
    document.dispatchEvent(new Event('visibilitychange'));
  };
  vi.stubGlobal('innerHeight', 1010);
  const stop = watchTabViewport(shell);
  try {
    change('hidden');
    vi.stubGlobal('innerHeight', 1054);
    window.dispatchEvent(new Event('resize'));
    change('visible');
    vi.advanceTimersByTime(200);
    expect(active()).toBe('1010px');
    vi.stubGlobal('innerHeight', 1010);
    window.dispatchEvent(new Event('resize'));
    vi.advanceTimersByTime(200);
    expect(active()).toBe('');
    change('hidden');
    vi.stubGlobal('innerWidth', innerWidth - 100);
    window.dispatchEvent(new Event('resize'));
    expect(active()).toBe('');
  } finally {
    visibility.mockRestore();
    stop();
  }
});

test('the bar clears the strip browser controls hide and holds it while they move', () => {
  const visible = { height: 766, scale: 1 };
  expect(hiddenViewportBottom(873, visible, false)).toBe(107);
  expect(hiddenViewportBottom(766, visible, false)).toBe(0);
  expect(hiddenViewportBottom(873, { ...visible, height: 873 }, false, 107)).toBe(107);
  expect(hiddenViewportBottom(873, { ...visible, height: 820 }, false, 107)).toBe(107);
  expect(hiddenViewportBottom(873, visible, true)).toBe(0);
  expect(hiddenViewportBottom(873, { ...visible, height: 430 }, true, 107)).toBe(107);
  expect(hiddenViewportBottom(873, { ...visible, height: 430 }, false, 107)).toBe(107);
  expect(hiddenViewportBottom(873, { ...visible, scale: 1.4 }, false)).toBe(0);
});

test('a page behind the browser header keeps the same place on screen wherever it rests', () => {
  const current = { drop: 0, lift: 0 };
  const at = (height: number, editing = false, scale = 1) => coveredViewportInsets(932, { height, scale }, editing, 115, current);
  expect(at(817)).toEqual({ drop: 0, lift: 115 });
  expect(at(932)).toEqual({ drop: 115, lift: 0 });
  expect(at(870)).toEqual({ drop: 53, lift: 62 });
  expect(at(812)).toEqual({ drop: 0, lift: 120 });
  expect(at(402)).toBe(current);
  expect(at(932, true)).toBe(current);
  expect(at(932, false, 1.4)).toBe(current);
});

const inAppBrowser = (client: number, screen = 932) => {
  const visible = Object.assign(new EventTarget(), { height: 932, scale: 1 });
  vi.stubGlobal('visualViewport', visible);
  vi.stubGlobal('screen', { width: 430, height: screen });
  vi.stubGlobal('matchMedia', () => ({ matches: false }));
  vi.stubGlobal('CSS', { supports: () => true });
  const root = document.createElement('div');
  Object.defineProperties(root, { clientHeight: { value: client }, clientWidth: { value: 430 } });
  const read = () => ['--orbis-viewport-drop', '--orbis-viewport-lift'].map((name) => root.style.getPropertyValue(name));
  const move = (height: number) => {
    visible.height = height;
    visible.dispatchEvent(new Event('resize'));
  };
  return { root, read, move };
};

test('the workspace clears the header at once, before and after the page slips under it', () => {
  localStorage.clear();
  const { root, read, move } = inAppBrowser(932);
  const changed = vi.fn();
  const stop = watchViewportInsets(root, changed);
  expect(read()).toEqual(['115px', '']);
  move(810);
  expect(read()).toEqual(['', '122px']);
  move(932);
  expect(read()).toEqual(['122px', '']);
  expect(changed).toHaveBeenCalledTimes(3);
  stop();
  expect(read()).toEqual(['', '']);
  const again = watchViewportInsets(root, changed);
  expect(read()).toEqual(['122px', '']);
  again();
  localStorage.clear();
});

test('a browser that keeps the page below its own controls adds nothing on top', () => {
  const { root, read } = inAppBrowser(932, 1000);
  const stop = watchViewportInsets(root, vi.fn());
  expect(read()).toEqual(['', '']);
  stop();
});
