import { beforeEach, expect, test, vi } from 'vitest';
import type { DesktopIcons } from '@/desktop/desktop-icons';
import type { WorkspacePreferences } from '@/desktop/preferences';
import { iconAction, takeOut, throwAway, type IconQuestion } from './icon-actions';

const world = vi.hoisted(() => ({ said: vi.fn(), told: vi.fn(), grid: null as unknown }));
vi.mock('react-hot-toast', () => ({ default: Object.assign(world.told, { error: world.said }) }));
vi.mock('./icon-grid', () => ({ measureIcons: () => world.grid }));

const app = (name: string, createdAt: number) =>
  ({ info: { urn: `${name}:s`, name, categories: ['network'] }, app: { status: 'running', createdAt } }) as never;
const save = vi.fn<(icons: DesktopIcons) => void>();
const given = (icons: DesktopIcons, { installed = [app('films', 10), app('guard', 20)], pinned = [] as string[] } = {}) => ({
  workspace: { pinnedApps: pinned, desktopIcons: icons } as unknown as WorkspacePreferences,
  save,
  installed: () => installed,
  links: () => [{ id: 4, title: 'Router', iconUrl: null }] as never,
  ask: null,
});
const inBin: DesktopIcons = { since: 5, places: { 'app:guard:s': [1, 2] }, removed: { 'app:guard:s': { at: 1, made: 20 } } };
const saved = () => save.mock.calls.at(-1)?.[0];

beforeEach(() => {
  vi.clearAllMocks();
  world.grid = {
    columns: 10,
    rows: 5,
    cellAt: (x: number, y: number) => [Math.ceil(x / 75), Math.ceil(y / 75)],
    cells: new Map([['app:films:s', [3, 3]]]),
  };
});

test('an icon from the bin stands where it was dropped, or beside the one that is there', () => {
  takeOut(['app:guard:s'], { x: 500, y: 100 }, given(inBin));
  expect(saved()).toMatchObject({ removed: {}, places: { 'app:guard:s': [7, 2], 'app:films:s': [3, 3] } });
  takeOut(['app:guard:s'], { x: 200, y: 200 }, given(inBin));
  expect(saved()?.places?.['app:guard:s']).not.toEqual([3, 3]);
  takeOut(['link:4'], { x: 80, y: 10 }, given({ since: 5, removed: { 'link:4': { at: 1 } } }));
  expect(saved()).toMatchObject({ removed: {}, places: { 'link:4': [2, 1] } });
});

test('without a grid, as on a phone, it comes back all the same', () => {
  world.grid = null;
  takeOut(['app:guard:s'], { x: 500, y: 100 }, given(inBin));
  expect(saved()).toMatchObject({ removed: {}, places: { 'app:guard:s': [1, 2] } });
});

test('it also comes back when it was there only because of a pin that is gone', () => {
  const old = { ...inBin, since: 30 };
  takeOut(['app:guard:s'], { x: 500, y: 100 }, given(old));
  expect(saved()?.added).toEqual(['app:guard:s']);
  iconAction('restore-icon', 'bin:app:guard:s', given(old))?.();
  expect(saved()).toMatchObject({ removed: {}, added: ['app:guard:s'] });
  iconAction('restore-icon', 'bin:app:guard:s', given(old, { pinned: ['guard:s'] }))?.();
  expect(saved()?.added).toBeUndefined();
});

test('the icon of an app that is gone says why it cannot come back, and one of an app installed again is no longer in there', () => {
  const without = given(inBin, { installed: [app('films', 10)] });
  takeOut(['app:guard:s'], { x: 500, y: 100 }, without);
  iconAction('restore-icon', 'bin:app:guard:s', without)?.();
  expect(world.said.mock.calls).toEqual(Array(2).fill(['This app is not installed any more, so its icon cannot be put back.']));
  takeOut(['link:9'], { x: 1, y: 1 }, given({ since: 5, removed: { 'link:9': { at: 1 } } }));
  expect(world.said).toHaveBeenLastCalledWith('This link was removed, so its icon cannot be put back.');
  const again = given(inBin, { installed: [app('guard', 90)] });
  takeOut(['app:guard:s'], { x: 500, y: 100 }, again);
  expect(iconAction('restore-icon', 'bin:app:guard:s', again)).toBeUndefined();
  expect(save).not.toHaveBeenCalled();
});

const desk = () => {
  document.body.innerHTML = `<div class="theme-shell"><div part="desktop.icons">${[
    ['page:home', 'My Server'],
    ['page:settings', 'Control Panel'],
    ['app:films:s', 'films'],
    ['link:4', 'Router'],
  ]
    .map(([id, name]) => `<button data-pick="${id}"><b part="desktop.icon.label">${name}</b></button>`)
    .join('')}</div></div>`;
};

test('a group goes into the bin in one step, and what has to stay is named', () => {
  desk();
  throwAway(['app:films:s', 'page:home', 'link:4', 'page:settings'], given({ since: 5 }));
  expect(save).toHaveBeenCalledTimes(1);
  expect(Object.keys(saved()?.removed ?? {})).toEqual(['app:films:s', 'link:4']);
  expect(world.told).toHaveBeenCalledWith('My Server and Control Panel stay on the desktop.');
  throwAway(['app:films:s', 'link:4'], given({ since: 5 }));
  expect(world.told).toHaveBeenCalledTimes(1);
});

test('deleting a group asks once and says before what stays', () => {
  desk();
  const ask = vi.fn<(question: IconQuestion) => void>();
  const all = { ...given({ since: 5 }, { pinned: ['films:s'] }), ask };
  iconAction('delete-icon', 'page:home app:films:s link:4', all)?.();
  const question = ask.mock.calls[0]?.[0];
  expect(question).toMatchObject({ kind: 'delete-icons', count: 2, installed: true, stay: ['My Server'] });
  expect(save).not.toHaveBeenCalled();
  question?.run();
  expect(Object.keys(saved()?.removed ?? {})).toEqual(['app:films:s', 'link:4']);
  iconAction('delete-icon', 'page:home page:settings', all)?.();
  expect(ask).toHaveBeenCalledTimes(1);
  expect(world.told).toHaveBeenLastCalledWith('My Server and Control Panel stay on the desktop.');
});

test('several come out of the bin together, below each other, and one that is gone does not stop the others', () => {
  const removed = { 'app:guard:s': { at: 1, made: 20 }, 'link:4': { at: 2 }, 'link:9': { at: 3 } };
  takeOut(['link:4', 'link:9', 'app:guard:s'], { x: 450, y: 370 }, given({ since: 5, removed }));
  expect(save).toHaveBeenCalledTimes(1);
  expect(saved()).toMatchObject({ places: { 'link:4': [6, 5], 'app:guard:s': [7, 1] }, removed: { 'link:9': { at: 3 } } });
  expect(world.said.mock.calls).toEqual([['This link was removed, so its icon cannot be put back.']]);
  iconAction('restore-icon', 'bin:link:4 bin:app:guard:s', given({ since: 5, removed }))?.();
  expect(Object.keys(saved()?.removed ?? {})).toEqual(['link:9']);
});
