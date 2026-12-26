import { expect, test } from 'bun:test';
import { matching, placeOf } from '../shell/address-field';
import { placeRows } from './page-names';

const names = { home: { title: 'My Server' }, settings: { title: 'Control Panel' }, 'settings.security': { title: 'User Accounts' } };

test('pages and categories carry the names of the theme, and keep those of Orbis where it has none', () => {
  const rows = placeRows(names);
  expect(rows.find(({ id }) => id === 'page:home')).toEqual({ id: 'page:home', title: 'My Server', icon: 'page.home', orbis: 'Workspace' });
  expect(rows.find(({ id }) => id === 'page:settings.security')).toMatchObject({
    title: 'User Accounts',
    detail: 'Control Panel',
    orbis: 'Security',
  });
  expect(rows.find(({ id }) => id === 'page:apps')).toEqual({ id: 'page:apps', title: 'Apps', icon: 'page.apps' });
  expect(placeRows().some(({ orbis }) => orbis)).toBe(false);
});

test('both words find a place', () => {
  const rows = placeRows(names);
  for (const words of ['My Server', 'workspace']) expect(placeOf(rows, words)).toEqual({ path: '/dashboard' });
  expect(matching(rows, 'secur').map(({ id }) => id)).toContain('page:settings.security');
});
