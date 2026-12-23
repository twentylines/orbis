/// <reference types="bun" />
import { expect, test } from 'bun:test';
import { homeApps, maximumHomePins, validHomePins } from './workspace-apps';

const apps = Array.from({ length: 35 }, (_, index) => ({ info: { urn: `app-${index}:store` } }));
test('shows more than twelve pins in saved order without changing installed or saved arrays', () => {
  const pins = apps
    .slice(0, 20)
    .map(({ info }) => info.urn)
    .reverse();
  const original = [...pins];
  expect(homeApps(apps, pins, false).map(({ info }) => info.urn)).toEqual(pins);
  expect(pins).toEqual(original);
  expect(apps[0]?.info.urn).toBe('app-0:store');
});
test('keeps unavailable pin identities and omits unavailable and unpinned apps from the pinned view', () => {
  const pins = ['missing:store', 'app-4:store', 'app-1:store'];
  expect(homeApps(apps, pins, false).map(({ info }) => info.urn)).toEqual(['app-4:store', 'app-1:store']);
  expect(homeApps(apps, pins, true)).toHaveLength(35);
  expect(pins[0]).toBe('missing:store');
});
test('renders exactly the available pin count, including an empty pinned view', () => {
  for (const count of [0, 1, 2, 3, 7, 13]) {
    const pins = apps.slice(0, count).map(({ info }) => info.urn);
    expect(homeApps(apps, pins, false).map(({ info }) => info.urn)).toEqual(pins);
  }
  expect(homeApps(apps, [], true)).toEqual(apps);
});

test('accepts a bounded large pin order and rejects duplicate or malformed identities', () => {
  const pins = Array.from({ length: maximumHomePins }, (_, i) => `app-${i}:store`);
  expect(validHomePins(pins)).toBe(true);
  expect(validHomePins([...pins, 'overflow:store'])).toBe(false);
  expect(validHomePins(['a:store', 'a:store'])).toBe(false);
  expect(validHomePins([':store'])).toBe(false);
});
