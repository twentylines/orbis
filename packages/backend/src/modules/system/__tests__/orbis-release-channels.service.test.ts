import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ConfigurationService } from '@/core/config/configuration.service';
import { OrbisReleaseChannelsService } from '../orbis-release-channels.service';

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  const { fsMock } = await import('../../../tests/__mocks__/fs');
  return { ...fsMock, constants: actual.constants };
});

const revision = 'a65a9a64-f57e-4c73-9dc8-8d35d0b5b5a1';
const initial = { version: 1, channel: 'stable', revision: 'initial' };
const record = (channel = 'nightly') => ({ version: 1, channel, revision });
let root: string;
let current: string;
let legacy: string;
let service: OrbisReleaseChannelsService;

const write = async (file: string, value: unknown, mode = 0o600) => {
  await fs.writeFile(file, typeof value === 'string' ? value : JSON.stringify(value));
  await fs.chmod(file, mode);
};

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'orbis-release-channel-test-'));
  const state = path.join(root, 'state');
  current = path.join(state, 'orbis-update-policy', 'channel.json');
  legacy = path.join(state, 'orbis-release-channel.json');
  await fs.mkdir(path.dirname(current), { recursive: true });
  service = new OrbisReleaseChannelsService({ get: vi.fn(() => ({ dataDir: root })) } as unknown as ConfigurationService);
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await fs.rm(root, { recursive: true, force: true });
});

it('starts on Stable and writes nothing', async () => {
  expect(await service.read()).toEqual(initial);
  await expect(fs.lstat(current)).rejects.toMatchObject({ code: 'ENOENT' });
  await fs.rm(path.join(root, 'state'), { recursive: true });
  expect(await service.read()).toEqual(initial);
});

it('prefers the current file and still reads the one older versions wrote', async () => {
  await write(legacy, record('stable'));
  expect(await service.read()).toEqual(record('stable'));
  await write(current, record());
  expect(await service.read()).toEqual(record());
});

it.each([
  ['damaged text', '{not-json', 0o600],
  ['an unknown channel', { ...record(), channel: ['nightly'] }, 0o600],
  ['a file anyone can change', record(), 0o666],
])('treats %s as never chosen instead of stopping updates', async (_label, value, mode) => {
  await write(current, value, mode);
  expect(await service.read()).toEqual(initial);
});

it('does not follow a link', async () => {
  const target = path.join(root, 'elsewhere.json');
  await write(target, record());
  await fs.symlink(target, current);
  expect(await service.read()).toEqual(initial);
});

it('asks for a stable version only when a Nightly one is installed on Nightly', async () => {
  vi.stubEnv('ORBIS_VERSION', 'v1.0.1-beta.1');
  await write(current, record());
  expect(await service.status()).toMatchObject({ current: 'nightly', installedVersion: 'v1.0.1-beta.1', requiresStableInstall: true });
  await write(current, record('stable'));
  expect(await service.status()).toMatchObject({ current: 'stable', requiresStableInstall: false });
});
