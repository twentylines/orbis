import { expect, it } from 'vitest';
import { isOpenPage, pageNames } from './current-page';

const at = (address: string) => {
  const { pathname, search, hash } = new URL(address, 'https://orbis.test');
  return { pathname, search, hash };
};

it.each([
  ['/dashboard', ['home']],
  ['/apps', ['apps']],
  ['/apps/jellyfin/runtipi', ['app']],
  ['/settings?tab=security', ['settings', 'settings.security']],
  ['/monitor?section=usage', ['monitor', 'monitor.usage']],
  ['/login', []],
])('names %s for a theme', (address, names) => {
  expect(pageNames(at(address))).toEqual(names);
});

it('knows whether a button opens what is open', () => {
  const place = at('/settings?tab=security');
  expect(isOpenPage(place, 'page:settings')).toBe(true);
  expect(isOpenPage(place, 'settings.security')).toBe(true);
  expect(isOpenPage(place, 'apps')).toBe(false);
  expect(isOpenPage(place)).toBe(false);
});
