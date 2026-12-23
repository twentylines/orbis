import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import {
  downgradeAllowedOnChannel,
  recoveryReleaseOperation,
  isPublishedOrbisReleaseTag,
  isStableOrbisReleaseTag,
  orbisBuildNumber,
  orbisVersionOrder,
  parseOrbisVersion,
  releaseAllowedOnChannel,
  type OrbisReleaseChannel,
} from './orbis-release-channel.js';

const fixtures = JSON.parse(readFileSync(new URL('./fixtures/orbis-release-policy.json', import.meta.url), 'utf8')) as {
  versions: Array<{
    version: string;
    parsed: ReturnType<typeof parseOrbisVersion>;
    published: boolean;
    stable: boolean;
    nightly: boolean;
  }>;
  order: Array<{ first: string; second: string; result: number | null }>;
  downgrades: Array<{ target: string; installed: string; channel: string; allowed: boolean }>;
};

test('matches the shared published-tag, installed-version and channel classification fixtures', () => {
  for (const fixture of fixtures.versions) {
    expect(parseOrbisVersion(fixture.version), fixture.version).toEqual(fixture.parsed);
    expect(isPublishedOrbisReleaseTag(fixture.version), fixture.version).toBe(fixture.published);
    expect(isStableOrbisReleaseTag(fixture.version), fixture.version).toBe(fixture.stable);
    expect(releaseAllowedOnChannel(fixture.version, 'stable'), fixture.version).toBe(fixture.stable);
    expect(releaseAllowedOnChannel(fixture.version, 'nightly'), fixture.version).toBe(fixture.nightly);
  }
  expect(parseOrbisVersion('1.0.1')).toEqual({ base: '1.0.1', numbers: [1, 0, 1], prerelease: null, iteration: null });
});

test('matches the shared semver order fixtures', () => {
  for (const fixture of fixtures.order) {
    expect(orbisVersionOrder(fixture.first, fixture.second), `${fixture.first} vs ${fixture.second}`).toBe(fixture.result);
  }
});

test('matches shared downgrade fixtures and enforces channel base boundaries', () => {
  for (const fixture of fixtures.downgrades) {
    expect(
      downgradeAllowedOnChannel(fixture.target, fixture.installed, fixture.channel as OrbisReleaseChannel),
      `${fixture.channel}: ${fixture.target} from ${fixture.installed}`,
    ).toBe(fixture.allowed);
  }

  expect(downgradeAllowedOnChannel('v1.0.0-beta.12', 'v1.0.1-beta.1', 'nightly')).toBe(false);
  expect(downgradeAllowedOnChannel('v1.0.1-beta.9', 'v1.0.1-beta.10', 'nightly')).toBe(true);
  expect(downgradeAllowedOnChannel('v1.0.0', 'v1.0.1-beta.1', 'nightly')).toBe(true);
  expect(downgradeAllowedOnChannel('v1.0.0-beta.12', 'v1.0.1-beta.1', 'stable')).toBe(false);
  expect(downgradeAllowedOnChannel('v1.0.1-rc.1', 'v1.0.1-rc.2', 'stable')).toBe(false);
});

test('recovery supports intermediate releases and fails closed on invalid, equal, hidden and obsolete targets', () => {
  const choose = recoveryReleaseOperation;
  expect(choose('v9.9.14-rc.1', 'v9.9.14-beta.999', 'nightly')).toBe('update');
  expect(choose('v9.9.14-beta.999', 'v9.9.14-rc.1', 'nightly')).toBe('downgrade');
  expect(choose('v9.9.14', 'v9.9.14-rc.1', 'nightly')).toBe('update');
  expect(choose('v9.9.14-rc.1', 'v9.9.14', 'stable')).toBeNull();
  expect(choose('v0.9.15-beta.3', 'v0.9.15-beta.2', 'nightly')).toBe('update');
  expect(choose('v0.9.15-beta.2', 'v0.9.15-beta.10', 'nightly')).toBe('downgrade');
  expect(choose('v0.9.15', 'v0.9.16', 'stable')).toBe('downgrade');
  expect(choose('v0.9.15-beta.1', 'v0.9.15-beta.2', 'nightly')).toBeNull();
  expect(choose('v0.9.14', 'v0.9.16', 'stable')).toBeNull();
  expect(choose('v0.9.15-beta.3', 'v0.9.16-beta.1', 'nightly')).toBeNull();
  for (const tag of ['v0.9.15-beta.2', '0.9.15-beta.3', 'v0.9.15-beta.foo', 'v0.9.13', null])
    expect(choose(tag, 'v0.9.15-beta.2', 'nightly')).toBeNull();
});

test('numbers previews by their build and ranks 1.0 above all of them', () => {
  expect(orbisBuildNumber('v0.9.15-beta.26122401')).toBe('261224');
  expect(orbisBuildNumber('0.9.15-beta.26122402')).toBe('261224b');
  expect(orbisBuildNumber('v0.9.15-beta.27010826')).toBe('270108z');
  for (const other of [
    'v0.9.15-beta.1',
    'v1.0.0',
    'v0.9.15-rc.26122401',
    'v0.9.15-beta.26122400',
    'v0.9.15-beta.26122427',
    'v0.9.15-beta.26130101',
    undefined,
  ])
    expect(orbisBuildNumber(other), other).toBeNull();
  const sorted = ['v0.9.15-beta.1', 'v0.9.15-beta.26122401', 'v0.9.15-beta.26122402', 'v0.9.15-beta.27010801', 'v1.0.0'];
  for (const [index, tag] of sorted.slice(1).entries()) expect(orbisVersionOrder(tag, sorted[index] as string), tag).toBe(1);
  expect(recoveryReleaseOperation('v0.9.15-beta.26122401', 'v0.9.15-beta.27010801', 'nightly')).toBe('downgrade');
  expect(recoveryReleaseOperation('v0.9.15-beta.26122401', 'v0.9.15-beta.27010801', 'stable')).toBeNull();
  expect(recoveryReleaseOperation('v1.0.0', 'v0.9.15-beta.27010801', 'stable')).toBe('update');
});
