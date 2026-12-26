import { afterEach, expect, test, vi } from 'vitest';
import { boxBetween, combine, combineOf, createIconSelection, opensMenu, touches } from './icon-selection';

afterEach(() => {
  vi.unstubAllGlobals();
  document.body.innerHTML = '';
});
const area = { left: 0, top: 0, right: 1280, bottom: 770 };

test('the box goes in every direction and never leaves the desktop', () => {
  expect(boxBetween({ x: 300, y: 200 }, { x: 100.4, y: 90.6 }, area)).toEqual({ left: 100, top: 91, right: 300, bottom: 200 });
  expect(boxBetween({ x: 300, y: 200 }, { x: 2000, y: 900 }, area)).toEqual({ left: 300, top: 200, right: 1280, bottom: 770 });
  expect(boxBetween({ x: 300, y: 200 }, { x: -50, y: -9 }, area)).toEqual({ left: 0, top: 0, right: 300, bottom: 200 });
});

test('it touches what it overlaps by a pixel, and not what it only stands beside', () => {
  const icon = { left: 100, top: 100, right: 132, bottom: 132 };
  expect(touches({ left: 0, top: 0, right: 101, bottom: 101 }, icon)).toBe(true);
  expect(touches({ left: 0, top: 0, right: 100, bottom: 200 }, icon)).toBe(false);
  expect(touches({ left: 110, top: 110, right: 110, bottom: 111 }, icon)).toBe(true);
  expect(touches({ left: 132, top: 100, right: 200, bottom: 132 }, icon)).toBe(false);
});

test('alone it chooses anew, Shift adds and Ctrl turns round, on a Mac Cmd', () => {
  const before = new Set(['a', 'b']);
  expect([...combine(before, ['b', 'c'], 'only')]).toEqual(['b', 'c']);
  expect([...combine(before, ['b', 'c'], 'add')]).toEqual(['a', 'b', 'c']);
  expect([...combine(before, ['b', 'c'], 'toggle')]).toEqual(['a', 'c']);
  const keys = (more = {}) => ({ button: 0, ctrlKey: false, metaKey: false, shiftKey: false, ...more });
  const all = () => [{}, { shiftKey: true }, { ctrlKey: true }, { metaKey: true }].map((more) => combineOf(keys(more)));
  vi.stubGlobal('navigator', { platform: 'Linux x86_64' });
  expect(all()).toEqual(['only', 'add', 'toggle', 'only']);
  expect(opensMenu(keys({ ctrlKey: true }))).toBe(false);
  vi.stubGlobal('navigator', { platform: 'MacIntel' });
  expect(all()).toEqual(['only', 'add', 'only', 'toggle']);
  expect(opensMenu(keys({ ctrlKey: true }))).toBe(true);
});

test('acting on a chosen icon is about all of them that are still there', () => {
  document.body.innerHTML =
    '<div class="theme-shell"><div part="desktop.icons"><b data-pick="a"></b><b data-pick="b"></b><b data-pick="c"></b></div></div>';
  const selection = createIconSelection();
  const told = vi.fn();
  const stop = selection.subscribe(told);
  selection.set(['c', 'gone', 'a']);
  selection.set(['a', 'c', 'gone']);
  expect(told).toHaveBeenCalledTimes(1);
  expect(selection.group('c')).toEqual(['c', 'a']);
  expect(selection.group('b')).toEqual(['b']);
  stop();
  selection.set([]);
  expect(told).toHaveBeenCalledTimes(1);
});
