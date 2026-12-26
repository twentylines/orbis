import { expect, test } from 'bun:test';
import { changedFields, sameFields } from './preference-fields';

test('names only what is different, down to one part of the workspace', () => {
  const saved = { density: 'compact', workspace: { hidden: [], grid: { version: 1 } }, windows: { 'app:maps:store': { x: 1 } }, appearance: {} };
  expect(changedFields(saved, structuredClone(saved))).toEqual([]);
  expect(changedFields({ ...saved, density: 'comfortable', workspace: { hidden: ['storage'] } }, saved)).toEqual([
    'density',
    'workspace.hidden',
    'workspace.grid',
  ]);
  expect(changedFields({ ...saved, windows: {} }, saved)).toEqual(['windows.app%3Amaps%3Astore']);
  expect(changedFields({ ...saved, appearance: { wallpaperUnsplash: null } }, saved)).toEqual([]);
});

test('names one app whose way to open changed, and not the others', () => {
  const apps = { 'maps.old:store': { mode: 'tab' }, 'notes:store': { mode: 'tab' } };
  const saved = { appLaunch: { mode: 'window', apps } };
  const next = { appLaunch: { mode: 'window', apps: { ...apps, 'maps.old:store': { mode: 'window' } } } };
  expect(changedFields(next, saved)).toEqual(['appLaunch.apps.maps.old%3Astore']);
  expect(changedFields({ appLaunch: { mode: 'tab', apps: {} } }, saved)).toEqual([
    'appLaunch.mode',
    'appLaunch.apps.maps.old%3Astore',
    'appLaunch.apps.notes%3Astore',
  ]);
  expect(sameFields(['density', 'appLaunch.mode', 'appLaunch.apps', 'appLaunch.apps.notes%3Astore'], next, saved)).toEqual([
    'density',
    'appLaunch.mode',
    'appLaunch.apps.notes%3Astore',
  ]);
});

test('names the whole part when too much of it changed for a header', () => {
  const windows = Object.fromEntries(Array.from({ length: 60 }, (_, at) => [`app:${at}`, { x: at }]));
  expect(changedFields({ windows }, { windows: {} })).toEqual(['windows']);
});
