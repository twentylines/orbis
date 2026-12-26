import { expect, test } from 'bun:test';
import { changedFields } from './preference-fields';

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

test('names the whole part when too much of it changed for a header', () => {
  const windows = Object.fromEntries(Array.from({ length: 60 }, (_, at) => [`app:${at}`, { x: at }]));
  expect(changedFields({ windows }, { windows: {} })).toEqual(['windows']);
});
