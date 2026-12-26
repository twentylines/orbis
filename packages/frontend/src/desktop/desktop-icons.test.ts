import { expect, test } from 'vitest';
import {
  appsOnDesktop,
  binEntries,
  emptyBin,
  firstIcons,
  freeCell,
  isRemoved,
  keepPlaces,
  moveIcon,
  moveIcons,
  removeIcon,
  restoreIcon,
  showApp,
  shownPlaces,
  validDesktopIcons,
  type Cell,
} from './desktop-icons';
import { defaultDesktopPreferences, isPreferences, normalisePreferences } from './preferences';

const app = (urn: string, createdAt: number, status = 'running') => ({ info: { urn }, app: { status, createdAt } });
const before = [app('films:s', 10), app('notes:s', 20)];
const grid = { columns: 10, rows: 8 };
const cells = (entries: Record<string, Cell>) => new Map(Object.entries(entries));

test('apps from before keep the desktop as it was, and a new one gets an icon once it is installed', () => {
  const icons = firstIcons(before);
  expect(appsOnDesktop(icons, before, ['notes:s'])).toEqual(['notes:s']);
  expect(appsOnDesktop(icons, [...before, app('maps:s', 30, 'installing')], ['notes:s'])).toEqual(['notes:s']);
  const more = [app('radio:s', 40, 'stopped'), ...before, app('maps:s', 30)];
  expect(appsOnDesktop(icons, more, ['notes:s'])).toEqual(['notes:s', 'maps:s', 'radio:s']);
  expect(appsOnDesktop(icons, before, ['notes:s'])).toEqual(['notes:s']);
});

test('an app that is being installed on the first day still gets its icon', () => {
  const icons = firstIcons([...before, app('maps:s', 30, 'installing')]);
  expect(appsOnDesktop(icons, [...before, app('maps:s', 30)], [])).toEqual(['maps:s']);
});

test('a removed icon lies in the bin and comes back to its place', () => {
  const start = moveIcon({ since: 20 }, 'app:maps:s', [4, 5], cells({ 'page:home': [1, 1], 'app:maps:s': [1, 2] }), grid);
  const installed = [...before, app('maps:s', 30)];
  const removed = removeIcon(start, 'app:maps:s', 99, 30);
  expect(appsOnDesktop(removed, installed, ['maps:s'])).toEqual([]);
  expect(binEntries(removed)).toEqual([{ id: 'app:maps:s', at: 99, made: 30 }]);
  const back = restoreIcon(removed, 'app:maps:s', cells({ 'page:home': [1, 1] }));
  expect(appsOnDesktop(back, installed, [])).toEqual(['maps:s']);
  expect(back.places?.['app:maps:s']).toEqual([4, 5]);
  expect(restoreIcon(removed, 'app:maps:s', cells({ 'page:home': [4, 5] })).places?.['app:maps:s']).toBeUndefined();
});

test('emptying the bin keeps the icons away until the app is installed again or put back by hand', () => {
  const full = removeIcon(removeIcon({ since: 20 }, 'app:maps:s', 50, 30), 'link:3', 60);
  expect(binEntries(full).map(({ id }) => id)).toEqual(['link:3', 'app:maps:s']);
  const empty = emptyBin(full, (id) => id !== 'link:3');
  expect(binEntries(empty)).toEqual([]);
  expect(isRemoved(empty, 'app:maps:s', 30)).toBe(true);
  expect(isRemoved(empty, 'link:3')).toBe(false);
  expect(appsOnDesktop(empty, [app('maps:s', 70)], [])).toEqual(['maps:s']);
  expect(appsOnDesktop(showApp(empty, 'maps:s'), [app('maps:s', 30)], [])).toEqual(['maps:s']);
  expect(appsOnDesktop(showApp({ since: 20 }, 'films:s'), before, [])).toEqual(['films:s']);
});

test('two icons never share a cell', () => {
  const now = cells({ 'page:home': [1, 1], 'page:store': [1, 2], 'app:maps:s': [1, 3] });
  const moved = moveIcon({ since: 0 }, 'app:maps:s', [1, 1], now, grid);
  expect(moved.places).toEqual({ 'page:home': [1, 1], 'page:store': [1, 2], 'app:maps:s': [2, 1] });
  const clash = { since: 0, places: { a: [2, 2], b: [2, 2], c: [11, 1], d: [3, 3] } as Record<string, Cell> };
  expect([...shownPlaces(clash, ['a', 'b', 'c', 'd'], grid).keys()]).toEqual(['a', 'd']);
  expect(freeCell([1, 1], [[1, 1]], { columns: 1, rows: 1 })).toEqual([1, 1]);
  expect(
    freeCell([2, 1], [], {
      columns: 3,
      rows: 1,
      blocked: [
        [2, 1],
        [1, 1],
      ],
    }),
  ).toEqual([3, 1]);
});

test('an icon outside of a smaller screen keeps its place for later', () => {
  const icons = { since: 0, places: { 'app:maps:s': [9, 1] as Cell } };
  expect(keepPlaces(icons, cells({ 'app:maps:s': [1, 2], 'page:home': [1, 1] })).places).toEqual({ 'app:maps:s': [9, 1], 'page:home': [1, 1] });
});

test('only a sound record is read', () => {
  expect(validDesktopIcons({ since: 5, places: { 'app:a:s': [1, 2] }, removed: { 'link:1': { at: 4, gone: true } }, added: ['app:a:s'] })).toBe(true);
  for (const wrong of [
    {},
    { since: -1 },
    { since: 1, places: { 'app:a': [0, 1] } },
    { since: 1, places: { 'app:a': [1] } },
    { since: 1, places: { a: [1, 1] } },
    { since: 1, removed: { 'app:a': { at: '1' } } },
    { since: 1, added: ['a'] },
  ])
    expect(validDesktopIcons(wrong)).toBe(false);
});

test('preferences with icons can be read and saved again unchanged', () => {
  const desktopIcons = removeIcon({ since: 5, places: { 'app:a:s': [1, 2] }, added: ['app:b:s'] }, 'app:a:s', 9, 3);
  const saved = { ...defaultDesktopPreferences, workspace: { ...defaultDesktopPreferences.workspace, desktopIcons } };
  const read: unknown = JSON.parse(JSON.stringify(saved));
  if (!isPreferences(read)) throw new Error('refused');
  expect(normalisePreferences(read).workspace).toEqual(saved.workspace);
  expect(isPreferences(normalisePreferences(read))).toBe(true);
});

test('the widgets of the desktop are kept apart from the icons, and an empty list is not a new desktop', () => {
  const start = defaultDesktopPreferences;
  const withWidgets = (desktopWidgets: unknown) => ({ ...start, workspace: { ...start.workspace, desktopWidgets } });
  const one = { key: 'abcdefgh', widget: 'clock', size: 'small', at: { from: 'right', x: 12, y: 12 } };
  expect(isPreferences(withWidgets([one]))).toBe(true);
  expect(isPreferences(withWidgets([{ ...one, size: 'huge' }]))).toBe(false);
  expect(normalisePreferences(withWidgets([]) as typeof start).workspace.desktopWidgets).toEqual([]);
  expect(normalisePreferences(start).workspace.desktopWidgets).toBeUndefined();
});

test('icons moved together keep their arrangement, stay on the screen and never share a cell', () => {
  const now = cells({ a: [1, 1], b: [1, 2], c: [2, 2], other: [6, 5] });
  const moved = (wanted: Cell, more: { blocked?: Cell[] } = {}, on = grid) =>
    moveIcons({ since: 1 }, ['a', 'b', 'c'], wanted, now, { ...on, ...more }).places;
  expect(moved([4, 4])).toEqual({ a: [4, 4], b: [4, 5], c: [5, 5], other: [6, 5] });
  expect(moved([10, 8])).toMatchObject({ a: [9, 7], b: [9, 8], c: [10, 8] });
  const beside = moved([5, 4]);
  expect(beside).toMatchObject({ other: [6, 5] });
  const [a, b, c] = [beside?.a, beside?.b, beside?.c] as [Cell, Cell, Cell];
  expect([b[0] - a[0], b[1] - a[1], c[0] - a[0], c[1] - a[1]]).toEqual([0, 1, 1, 1]);
  const under = Array.from({ length: 80 }, (_none, at): Cell => [(at % 10) + 1, Math.floor(at / 10) + 1]).filter(
    ([column, row]) => column > 2 && (column + row) % 2,
  );
  const spread = moved([6, 4], { blocked: under });
  const taken = Object.values(spread ?? {}).map((cell) => cell.join());
  expect(new Set(taken).size).toBe(4);
  expect(under.some((cell) => taken.slice(0, 3).includes(cell.join()))).toBe(false);
});

test('one icon moved alone lands where it always did', () => {
  const now = cells({ a: [1, 1], b: [4, 4] });
  for (const wanted of [
    [4, 4],
    [3, 2],
    [10, 8],
  ] as Cell[])
    expect(moveIcons({ since: 1 }, ['a'], wanted, now, grid)).toEqual(moveIcon({ since: 1 }, 'a', wanted, now, grid));
});
