import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { keptFromContainers } from '../container-labels';

const label = vi.hoisted(() => vi.fn<(folder: string) => string | undefined>());
vi.mock('node:child_process', () => ({
  execFile: (_file: string, _args: string[], _options: unknown, done: (error: unknown, stdout: string) => void) => ({
    stdin: {
      on: () => undefined,
      end: (input: string) => {
        const headers = input
          .split('\0')
          .filter(Boolean)
          .map((folder) => label(folder));
        done(null, headers.map((one) => (one ? `71 SCHILY.xattr.security.selinux=${one}\0\n` : '\0')).join('\0'));
      },
    },
  }),
}));

const good = 'system_u:object_r:container_file_t:s0';
let root: string;
beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'orbis-labels-'));
  label.mockReset().mockReturnValue(good);
});
afterEach(() => fs.rm(root, { recursive: true, force: true }));

it('looks into the data of an app, and at the folder above when there is none yet', async () => {
  const data = path.join(root, 'store/app');
  expect(await keptFromContainers(data)).toBe(false);
  expect(label.mock.calls).toEqual([[root]]);
  await fs.mkdir(path.join(data, 'data/db'), { recursive: true });
  expect(await keptFromContainers(data)).toBe(false);
  label.mockImplementation((folder) => (folder.endsWith('/db') ? 'unconfined_u:object_r:admin_home_t:s0' : good));
  expect(await keptFromContainers(data)).toBe(true);
});
it('knows folders that belong to one other container only', async () => {
  label.mockReturnValue('system_u:object_r:container_file_t:s0:c12,c40');
  expect(await keptFromContainers(root)).toBe(true);
});
it('changes nothing where files have no label', async () => {
  label.mockReturnValue(undefined);
  expect(await keptFromContainers(root)).toBe(false);
});
