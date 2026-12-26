import { beforeEach, expect, test, vi } from 'vitest';
import type { DesktopIcons } from '@/desktop/desktop-icons';
import type { WorkspacePreferences } from '@/desktop/preferences';
import { iconAction, takeOut } from './icon-actions';

const world = vi.hoisted(() => ({ said: vi.fn(), grid: null as unknown }));
vi.mock('react-hot-toast', () => ({ default: { error: world.said } }));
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
  takeOut('app:guard:s', { x: 500, y: 100 }, given(inBin));
  expect(saved()).toMatchObject({ removed: {}, places: { 'app:guard:s': [7, 2], 'app:films:s': [3, 3] } });
  takeOut('app:guard:s', { x: 200, y: 200 }, given(inBin));
  expect(saved()?.places?.['app:guard:s']).not.toEqual([3, 3]);
  takeOut('link:4', { x: 80, y: 10 }, given({ since: 5, removed: { 'link:4': { at: 1 } } }));
  expect(saved()).toMatchObject({ removed: {}, places: { 'link:4': [2, 1] } });
});

test('without a grid, as on a phone, it comes back all the same', () => {
  world.grid = null;
  takeOut('app:guard:s', { x: 500, y: 100 }, given(inBin));
  expect(saved()).toMatchObject({ removed: {}, places: { 'app:guard:s': [1, 2] } });
});

test('it also comes back when it was there only because of a pin that is gone', () => {
  const old = { ...inBin, since: 30 };
  takeOut('app:guard:s', { x: 500, y: 100 }, given(old));
  expect(saved()?.added).toEqual(['app:guard:s']);
  iconAction('restore-icon', 'bin:app:guard:s', given(old))?.();
  expect(saved()).toMatchObject({ removed: {}, added: ['app:guard:s'] });
  iconAction('restore-icon', 'bin:app:guard:s', given(old, { pinned: ['guard:s'] }))?.();
  expect(saved()?.added).toBeUndefined();
});

test('the icon of an app that is gone says why it cannot come back, and one of an app installed again is no longer in there', () => {
  const without = given(inBin, { installed: [app('films', 10)] });
  takeOut('app:guard:s', { x: 500, y: 100 }, without);
  iconAction('restore-icon', 'bin:app:guard:s', without)?.();
  expect(world.said.mock.calls).toEqual(Array(2).fill(['This app is not installed any more, so its icon cannot be put back.']));
  takeOut('link:9', { x: 1, y: 1 }, given({ since: 5, removed: { 'link:9': { at: 1 } } }));
  expect(world.said).toHaveBeenLastCalledWith('This link was removed, so its icon cannot be put back.');
  const again = given(inBin, { installed: [app('guard', 90)] });
  takeOut('app:guard:s', { x: 500, y: 100 }, again);
  expect(iconAction('restore-icon', 'bin:app:guard:s', again)).toBeUndefined();
  expect(save).not.toHaveBeenCalled();
});
