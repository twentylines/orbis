import { expect, test } from 'bun:test';
import semver from 'semver';
import { compare, gt, lt, lte, rcompare, valid } from './semver-lite';

test('semver-lite matches semver on valid, compare, lt, gt, lte and rcompare', () => {
  const inputs = [
    '0.9.14',
    'v0.9.14',
    '=v0.9.14',
    '0.9.14-beta.5',
    'v0.9.14-rc.1',
    '0.9.14-alpha.1+build.42',
    '1.0.0-0',
    '1.0.0-alpha',
    '1.0.0-alpha.1',
    '1.0.0-alpha.beta',
    '1.0.0-beta',
    '1.0.0-beta.2',
    '1.0.0-beta.11',
    '1.0.0-rc.1',
    '1.0.0',
    '4.12.0',
    '4.13.0',
    '',
    'not-a-version',
    '1.2',
    '01.2.3',
    '1.2.3-01',
    '1.2.3.4',
    'v1.2.3+bad_meta',
  ];

  for (const input of inputs) {
    expect(valid(input)).toBe(semver.valid(input));
  }
  expect(valid(null)).toBe(semver.valid(null));
  expect(valid(undefined)).toBe(semver.valid(undefined));

  const versions = inputs.filter((value) => semver.valid(value) !== null);
  for (const a of versions) {
    for (const b of versions) {
      expect(compare(a, b)).toBe(semver.compare(a, b));
      expect(lt(a, b)).toBe(semver.lt(a, b));
      expect(gt(a, b)).toBe(semver.gt(a, b));
      expect(lte(a, b)).toBe(semver.lte(a, b));
      expect(rcompare(a, b)).toBe(semver.rcompare(a, b));
    }
  }
  expect(() => compare('invalid', '1.0.0')).toThrow(TypeError);
  expect(() => compare('1.0.0', 'invalid')).toThrow(TypeError);
});
