import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type Dockerode from 'dockerode';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { AppStorageWitness } from './app-storage-observation';

let root: string;
let data: string;
let self: { Id: string; Image: string; State: { Running: boolean; StartedAt: string }; Mounts: Record<string, unknown>[] };
const inspected = vi.fn();
const docker = {
  getContainer: (name: string) => ({
    inspect: async () => {
      inspected(name);
      return structuredClone(self);
    },
  }),
} as unknown as Dockerode;
const open = () => AppStorageWitness.open({ appUrn: 'demo:store', localDirectory: data, docker });

beforeEach(async () => {
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'app-storage-')));
  data = path.join(root, 'store', 'demo');
  await fs.mkdir(data, { recursive: true });
  self = {
    Id: '1'.repeat(64),
    Image: `sha256:${'2'.repeat(64)}`,
    State: { Running: true, StartedAt: 'now' },
    Mounts: [{ Type: 'bind', Source: '/srv/orbis/app-data', Destination: '/app-data', RW: true }],
  };
});
afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

it('finds the app data on the server by asking Docker about its own container', async () => {
  const witness = await open();
  await witness.use(async (client, observed) => {
    expect(client).toBe(docker);
    expect(observed).toMatchObject({
      appUrn: 'demo:store',
      controller: { id: self.Id, imageId: self.Image, startedAt: 'now' },
      hostBasePath: '/srv/orbis/app-data',
      hostPath: '/srv/orbis/app-data/store/demo',
      containerPath: '/app-data/store/demo',
    });
  });
  expect(inspected).toHaveBeenCalledWith(os.hostname());
  await witness.close();
  await expect(witness.use(async () => undefined)).rejects.toThrow();
});

it('stops when the data directory or the container is replaced', async () => {
  const moved = await open();
  await fs.rename(data, `${data}-old`);
  await fs.mkdir(data);
  await expect(moved.use(async () => undefined)).rejects.toThrow();
  await moved.close();
  const restarted = await open();
  await expect(
    restarted.use(async () => {
      self.State.StartedAt = 'later';
    }),
  ).rejects.toThrow();
  await restarted.close();
});

it.each([
  ['read only', { RW: false }],
  ['a Docker volume', { Type: 'volume' }],
  ['the whole server', { Source: '/' }],
])('refuses app data that is %s', async (_name, change) => {
  self.Mounts = [{ ...self.Mounts[0], ...change }];
  await expect(open()).rejects.toThrow('could not be verified');
});

it('refuses a linked data directory and another mount inside app data', async () => {
  await fs.rename(data, `${data}-old`);
  await fs.symlink(`${data}-old`, data);
  await expect(open()).rejects.toThrow();
  await fs.rm(data);
  await fs.rename(`${data}-old`, data);
  self.Mounts.push({ Type: 'bind', Source: '/other', Destination: '/app-data/store', RW: true });
  await expect(open()).rejects.toThrow();
});
