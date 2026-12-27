import { expect, test } from 'bun:test';
import { createSearchMatcher } from './search';

test('punctuation, accents, fragments and single edits find app names', () => {
  for (const query of ['pihole', 'pi hole', 'pi.hole', 'pihol', 'pihloe', 'piholr']) expect(createSearchMatcher(query)('Pi-hole')).toBeGreaterThan(0);
  expect(createSearchMatcher('cafe')('Café')).toBeGreaterThan(0);
  expect(createSearchMatcher('jellyf')('Jellyfin')).toBeGreaterThan(0);
  expect(createSearchMatcher('jelyfin')('Jellyfin')).toBeGreaterThan(0);
  expect(createSearchMatcher('backup sched')('Backup schedule')).toBeGreaterThan(0);
});
test('exact, joined, prefix and literal matches outrank corrections', () => {
  const match = createSearchMatcher('pihole');
  const scores = ['pihole', 'Pi-hole', 'Pihole tools', 'My pihole', 'Pihloe'].map((name) => match(name));
  expect(scores).toEqual([...scores].sort((a, b) => b - a));
  expect(new Set(scores).size).toBe(5);
});
test('short terms are literal, all terms must match, and untrusted long input is bounded', () => {
  expect(createSearchMatcher('cat')('Car')).toBe(0);
  expect(createSearchMatcher('pi')('Pi-hole')).toBeGreaterThan(0);
  expect(createSearchMatcher('jelly reactor')('Jellyfin media server')).toBe(0);
  expect(createSearchMatcher('x'.repeat(100000))('Pi-hole', 'y'.repeat(100000))).toBe(0);
  expect(createSearchMatcher('')('Pi-hole')).toBeGreaterThan(0);
});

test('a shared matcher keeps transpositions and edit limits independent across results', () => {
  const match = createSearchMatcher('example');
  for (const [candidate, score] of [
    ['exampel', 40],
    ['exmpl', 30],
    ['examp', 30],
    ['zzexamplezz', 750],
    ['exm', 0],
    ['xeample', 40],
    ['exxamplle', 30],
    ['ex-ample', 950],
  ] as const)
    expect(match(candidate)).toBe(score);
  expect(createSearchMatcher('media jellyfin')('media', 'jelyfin')).toBe(70);
  expect(createSearchMatcher('media jellyfin')('medai', 'unrelated')).toBe(0);
});

test('fuzzy search observes word and candidate size boundaries', () => {
  const match = createSearchMatcher('photos');
  expect(match('', `${'a '.repeat(127)}phtos`)).toBe(40);
  expect(match('', `${'a '.repeat(128)}phtos`)).toBe(0);
  const long = createSearchMatcher('a'.repeat(32));
  expect(long('', 'a'.repeat(30))).toBe(30);
  expect(long('', `${'a'.repeat(16)}b${'a'.repeat(16)}`)).toBe(0);
});
