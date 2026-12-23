import { expect, test } from 'bun:test';
import fixtures from '../../../common/src/schemas/fixtures/orbis-release-policy.json';
import { formatOrbisVersion, orbisName, orbisRelease, orbisUpdateHeading, rememberOrbisName } from './orbis-version';

test('shows beta and release-candidate versions with readable stage labels', () => {
  expect(formatOrbisVersion('v1.0.1-beta.1')).toBe('1.0.1 beta 1');
  expect(formatOrbisVersion('1.1.0-beta.12')).toBe('1.1.0 beta 12');
  expect(formatOrbisVersion('v1.2.0-rc.3')).toBe('1.2.0 GC.3');
  expect(formatOrbisVersion('v1.2.0-RC.3+build.7')).toBe('1.2.0 GC.3');
  expect(formatOrbisVersion('1.3.0-rc.10')).toBe('1.3.0 GC.10');
  expect(formatOrbisVersion('v0.5.0-beta.1')).toBe('0.5.0 beta 1');
  expect(formatOrbisVersion('v0.5.1-beta.2')).toBe('0.5.1 beta 2');
});

test('shows stable versions without a prerelease suffix', () => {
  expect(formatOrbisVersion('v1.0.1')).toBe('1.0.1');
  expect(formatOrbisVersion('1.0.1')).toBe('1.0.1');
});

test('keeps the release identity clear in Orbis and the base version on the update screen', () => {
  expect(formatOrbisVersion('v0.9.14-beta.1')).toBe('0.9.14 beta 1');
  expect(formatOrbisVersion('v0.9.14-rc.1')).toBe('0.9.14 GC');
  expect(formatOrbisVersion('v0.9.14')).toBe('0.9.14');
  for (const [tag, expected] of Object.entries(fixtures.labels)) {
    expect(formatOrbisVersion(tag)).toBe(expected);
    expect(formatOrbisVersion(tag.slice(1))).toBe(expected);
    expect(orbisUpdateHeading(tag)).toBe(`Orbis ${expected.split(' beta ')[0]}`);
  }
  expect(orbisUpdateHeading(undefined)).toBe('Updating Orbis');
});

test('calls a preview by its name and tells it apart by its build', () => {
  const preview = 'v0.9.15-beta.26122402';
  expect(formatOrbisVersion(preview)).toBe('Build 261224b');
  expect(orbisRelease(preview)).toBe('Orbis build 261224b');
  expect(orbisRelease('v0.9.14')).toBe('Orbis 0.9.14');
  expect(orbisName(preview)).toBe('Orbis Preview');
  expect(orbisUpdateHeading(preview)).toBe('Orbis Preview');
  rememberOrbisName('v1.0.0', 'Orbis 1.0');
  expect(orbisName('1.0.0')).toBe('Orbis 1.0');
  expect(orbisUpdateHeading('v1.0.0')).toBe('Orbis 1.0');
});
