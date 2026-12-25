import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  addPackagedFiles,
  checkAppMounts,
  createOpenFolder,
  makeAppDataWritable,
  prepareAppDataOwners,
  prepareSharedFolders,
} from '../app-data-permissions';
import { AppFilesManager } from '../app-files-manager';
import { FilesystemService } from '@/core/filesystem/filesystem.service';
import type { ConfigurationService } from '@/core/config/configuration.service';
import type { LoggerService } from '@/core/logger/logger.service';
import type { AppUrn } from '@runtipi/common/types';

let directory: string;
beforeEach(async () => {
  directory = await fs.mkdtemp(path.join(os.tmpdir(), 'app-mode-'));
});
afterEach(async () => {
  vi.restoreAllMocks();
  await fs.rm(directory, { recursive: true, force: true });
});

it('prepares nested data without following links or exposing the private interpolation file', async () => {
  const root = path.join(directory, 'data');
  const other = path.join(directory, 'other');
  await fs.mkdir(path.join(root, 'nested'), { recursive: true, mode: 0o700 });
  await fs.mkdir(other, { mode: 0o700 });
  await fs.writeFile(path.join(root, 'nested', 'seed'), 'data', { mode: 0o600 });
  await fs.writeFile(path.join(root, 'app.env'), 'APP_VALUE=retained', { mode: 0o600 });
  await fs.link(path.join(root, 'app.env'), path.join(root, 'nested', 'environment-alias'));
  await fs.writeFile(path.join(other, 'retained'), 'outside', { mode: 0o600 });
  await fs.symlink(other, path.join(root, 'directory-link'));
  await fs.symlink(path.join(other, 'retained'), path.join(root, 'file-link'));
  await fs.symlink(path.join(other, 'absent'), path.join(root, 'broken-link'));
  await makeAppDataWritable(root);
  expect((await fs.stat(path.join(root, 'nested', 'seed'))).mode & 0o777).toBe(0o777);
  expect((await fs.stat(path.join(root, 'nested'))).mode & 0o777).toBe(0o777);
  expect((await fs.stat(path.join(root, 'app.env'))).mode & 0o777).toBe(0o600);
  expect((await fs.stat(path.join(other, 'retained'))).mode & 0o777).toBe(0o600);
  expect((await fs.stat(other)).mode & 0o777).toBe(0o700);
  expect(await fs.readFile(path.join(root, 'app.env'), 'utf8')).toBe('APP_VALUE=retained');
});

it('refuses a linked or missing data root', async () => {
  const target = path.join(directory, 'target');
  await fs.mkdir(target, { mode: 0o700 });
  await fs.symlink(target, path.join(directory, 'link'));
  await expect(makeAppDataWritable(path.join(directory, 'link'))).rejects.toThrow();
  await expect(makeAppDataWritable(path.join(directory, 'absent'))).rejects.toThrow();
  expect((await fs.stat(target)).mode & 0o777).toBe(0o700);
});

it('propagates chmod errors and closes the opened descriptor', async () => {
  const open = fs.open.bind(fs);
  let closed = false;
  vi.spyOn(fs, 'open').mockImplementation(async (...args: Parameters<typeof fs.open>) => {
    const handle = await open(...args);
    vi.spyOn(handle, 'chmod').mockRejectedValue(new Error('Permission denied'));
    const close = handle.close.bind(handle);
    vi.spyOn(handle, 'close').mockImplementation(async () => {
      await close();
      closed = true;
    });
    return handle;
  });
  await expect(makeAppDataWritable(directory)).rejects.toThrow('Permission denied');
  expect(closed).toBe(true);
});

it.each(['regular', 'linked', 'directory'] as const)('handles a %s generated Compose destination without deleting existing files', async (kind) => {
  const logger = { error: vi.fn(), debug: vi.fn() } as unknown as LoggerService;
  const filesystem = new FilesystemService(logger);
  vi.spyOn(filesystem, 'getSafeFilePath').mockImplementation((name) => {
    if (name !== directory && !name.startsWith(directory + path.sep)) throw new Error('Outside test directory');
    return name;
  });
  const configuration = {
    getConfig: () => ({ directories: { dataDir: directory, appDataDir: path.join(directory, 'app-data') } }),
  } as unknown as ConfigurationService;
  const manager = new AppFilesManager(configuration, filesystem, logger);
  const urn = 'demo:store' as AppUrn;
  const installed = manager.getAppPaths(urn).appInstalledDir;
  await fs.mkdir(installed, { recursive: true });
  const file = path.join(installed, 'docker-compose.generated.yml');
  const target = path.join(directory, 'operator-compose.yml');
  if (kind === 'directory') {
    await fs.mkdir(file);
    await fs.writeFile(path.join(file, 'retained'), 'kept');
    await expect(manager.writeDockerComposeYml(urn, 'services: {}')).rejects.toThrow('Failed to write generated');
    expect(await fs.readFile(path.join(file, 'retained'), 'utf8')).toBe('kept');
  } else {
    await fs.writeFile(kind === 'linked' ? target : file, 'old', { mode: 0o600 });
    if (kind === 'linked') await fs.symlink(target, file);
    await manager.writeDockerComposeYml(urn, 'services: {}');
    expect(await fs.readFile(file, 'utf8')).toBe('services: {}\n');
    expect((await fs.stat(file)).mode & 0o777).toBe(0o600);
    if (kind === 'linked') expect((await fs.lstat(file)).isSymbolicLink()).toBe(true);
  }
});

it.skipIf(process.platform !== 'linux')('keeps Linux traversal on the opened directory if its pathname is replaced', async () => {
  const root = path.join(directory, 'data');
  const moved = path.join(directory, 'original');
  const external = path.join(directory, 'external');
  await fs.mkdir(root, { mode: 0o700 });
  await fs.mkdir(external, { mode: 0o700 });
  await fs.writeFile(path.join(root, 'seed'), 'data', { mode: 0o600 });
  await fs.writeFile(path.join(external, 'kept'), 'outside', { mode: 0o600 });
  const readdir = fs.readdir.bind(fs);
  let replaced = false;
  vi.spyOn(fs, 'readdir').mockImplementation((async (...args: Parameters<typeof fs.readdir>) => {
    if (!replaced) {
      replaced = true;
      await fs.rename(root, moved);
      await fs.symlink(external, root);
    }
    return readdir(...args);
  }) as typeof fs.readdir);
  await makeAppDataWritable(root);
  expect((await fs.stat(path.join(moved, 'seed'))).mode & 0o777).toBe(0o777);
  expect((await fs.stat(path.join(external, 'kept'))).mode & 0o777).toBe(0o600);
});

async function ownerChanges() {
  const handle = await fs.open(directory);
  const changes = new Map<number, [number, number]>();
  vi.spyOn(Object.getPrototypeOf(handle) as typeof handle, 'chown').mockImplementation(async function (this: typeof handle, uid, gid) {
    changes.set((await this.stat()).ino, [uid, gid]);
  });
  await handle.close();
  return async (name: string) => changes.get((await fs.stat(path.join(directory, name))).ino);
}

it('gives a folder to the user of its container only if it is new or empty', async () => {
  const change = await ownerChanges();
  const root = path.join(directory, 'data');
  const other = path.join(directory, 'other');
  for (const name of ['empty', 'used', 'closed']) await fs.mkdir(path.join(root, name), { recursive: true });
  for (const [name, mode] of [
    ['used', 0o777],
    ['closed', 0o755],
  ] as const) {
    await fs.writeFile(path.join(root, name, 'kept'), 'kept', { mode: 0o600 });
    await fs.chmod(path.join(root, name), mode);
  }
  await fs.mkdir(other);
  await fs.symlink(other, path.join(root, 'link'));
  const volumes = ['db/files:/db', 'empty:/empty:rw', 'used:/used', 'closed:/closed', 'read:/read:ro'].map((item) => `\${APP_DATA_DIR}/${item}`);
  const services = {
    db: { user: '1000:1001', volumes: [...volumes, '/etc:/etc'] },
    web: { user: 'node', volumes: ['${APP_DATA_DIR}/web:/web'] },
  };
  const undo: (() => Promise<unknown>)[] = [];
  await prepareAppDataOwners(root, { services }, undo);
  expect(await change('data/db/files')).toEqual([1000, 1001]);
  expect(await change('data/empty')).toEqual([1000, 1001]);
  expect(await change('data/closed')).toBeUndefined();
  expect(await change('data/used')).toBeUndefined();
  expect((await fs.stat(path.join(root, 'closed'))).mode & 0o777).toBe(0o755);
  expect((await fs.stat(path.join(root, 'closed', 'kept'))).mode & 0o777).toBe(0o600);
  expect((await fs.stat(path.join(root, 'db'))).mode & 0o777).toBe(0o777);
  expect((await fs.readdir(root)).sort()).toEqual(['closed', 'db', 'empty', 'link', 'used']);

  await expect(prepareAppDataOwners(root, { services: { db: { user: '1000', volumes: ['${APP_DATA_DIR}/link/new:/x'] } } }, undo)).rejects.toThrow(
    'is not a normal folder',
  );
  expect(await fs.readdir(other)).toEqual([]);

  for (const step of undo.reverse()) await step();
  expect((await fs.readdir(root)).sort()).toEqual(['closed', 'empty', 'link', 'used']);
});

it('rejects redirected mounts before starting Docker, including read-only and root-owned mounts', async () => {
  const other = path.join(directory, 'outside');
  const media = path.join(directory, 'downloads');
  await fs.mkdir(other);
  await fs.mkdir(media);
  await fs.symlink(other, path.join(media, 'link'));
  await fs.writeFile(path.join(directory, 'config'), 'known');
  const check = (volume: string) => checkAppMounts(directory, directory, { services: { app: { volumes: [volume] } } });
  for (const base of ['${APP_DATA_DIR}', '${ROOT_FOLDER_HOST}/media']) {
    await expect(check(`${base}/downloads/link:/data:ro`)).rejects.toThrow('not a normal file or folder');
    await expect(check(`${base}/downloads/link/child:/data`)).rejects.toThrow('not a normal folder');
    await expect(check(`${base}/downloads/new:/data`)).resolves.toBeUndefined();
  }
  await expect(check('${APP_DATA_DIR}/config:/config:ro')).resolves.toBeUndefined();
  await fs.link(path.join(directory, 'config'), path.join(directory, 'alias'));
  await expect(check('${APP_DATA_DIR}/alias:/config')).rejects.toThrow('not a normal file or folder');
  expect(await fs.readdir(other)).toEqual([]);
});

it('creates shared folders without following links, opening existing ones or serving read-only mounts', async () => {
  const media = path.join(directory, 'media');
  const other = path.join(directory, 'other');
  await fs.mkdir(path.join(media, 'downloads', 'private'), { recursive: true, mode: 0o755 });
  await fs.mkdir(path.join(other, 'inner'), { recursive: true, mode: 0o700 });
  await fs.symlink(other, path.join(media, 'downloads', 'link'));
  const volumes = ['downloads/new/music:/a', 'downloads/private:/b', 'downloads/link/made:/c', 'downloads/link/inner:/d', 'downloads/read:/e:ro'];
  await expect(
    prepareSharedFolders(media, { services: { app: { volumes: volumes.map((item) => `\${ROOT_FOLDER_HOST}/media/${item}`) } } }),
  ).rejects.toThrow('is not a normal folder');
  const mode = async (name: string) => (await fs.stat(path.join(directory, name))).mode & 0o777;
  expect(await mode('media/downloads/new')).toBe(0o777);
  expect(await mode('media/downloads/new/music')).toBe(0o777);
  expect(await mode('media/downloads')).toBe(0o755);
  expect(await mode('media/downloads/private')).toBe(0o755);
  expect(await mode('other/inner')).toBe(0o700);
  expect(await fs.readdir(other)).toEqual(['inner']);
  expect((await fs.readdir(path.join(media, 'downloads'))).sort()).toEqual(['link', 'new', 'private']);
});

it('opens a media folder only when Orbis makes it, and never what is already there or behind a link', async () => {
  const media = path.join(directory, 'media');
  const other = path.join(directory, 'other');
  const rights = async (file: string) => (await fs.stat(path.join(media, file))).mode & 0o777;
  await fs.mkdir(path.join(media, 'usenet'), { recursive: true, mode: 0o755 });
  await fs.mkdir(other);
  await fs.symlink(other, path.join(media, 'torrents'));
  await createOpenFolder(media, 'downloads/complete');
  await createOpenFolder(media, 'usenet/watch');
  await expect(createOpenFolder(media, 'torrents/watch')).rejects.toThrow('is not a normal folder');
  expect(await Promise.all(['downloads', 'downloads/complete', 'usenet', 'usenet/watch'].map(rights))).toEqual([0o777, 0o777, 0o755, 0o777]);
  expect(await fs.readdir(other)).toEqual([]);
  // Somebody closes it again.
  await fs.chmod(path.join(media, 'downloads'), 0o755);
  await createOpenFolder(media, 'downloads/complete');
  expect(await rights('downloads')).toBe(0o755);
});

it('does not publish partial settings after a failed write', async () => {
  const source = path.join(directory, 'package');
  await fs.mkdir(path.join(source, 'files'), { recursive: true });
  await fs.writeFile(path.join(source, 'files/settings'), 'complete');
  const handle = await fs.open(directory);
  vi.spyOn(Object.getPrototypeOf(handle) as typeof handle, 'sync').mockRejectedValueOnce(new Error('Disk full'));
  await handle.close();
  await expect(addPackagedFiles(source, directory, 'files', [])).rejects.toThrow('Disk full');
  expect(await fs.readdir(path.join(directory, 'files'))).toEqual([]);
  await addPackagedFiles(source, directory, 'files', []);
  expect(await fs.readFile(path.join(directory, 'files/settings'), 'utf8')).toBe('complete');
});

it('adds packaged files and takes them back only inside the folder it opened', async () => {
  const root = path.join(directory, 'data');
  const source = path.join(directory, 'package');
  const other = path.join(directory, 'other');
  await fs.mkdir(path.join(source, 'files/sub'), { recursive: true });
  await fs.writeFile(path.join(source, 'files/own.conf'), 'new');
  await fs.writeFile(path.join(source, 'files/sub/added.conf'), 'new');
  await fs.writeFile(path.join(source, 'files/link.conf'), 'new');
  await fs.mkdir(path.join(root, 'files'), { recursive: true });
  await fs.mkdir(other);
  await fs.writeFile(path.join(root, 'files/own.conf'), 'mine');
  await fs.symlink(path.join(other, 'absent'), path.join(root, 'files/link.conf'));
  const undo: (() => Promise<unknown>)[] = [];
  await addPackagedFiles(source, root, 'files', undo);
  expect(await fs.readFile(path.join(root, 'files/own.conf'), 'utf8')).toBe('mine');
  expect(await fs.readFile(path.join(root, 'files/sub/added.conf'), 'utf8')).toBe('new');
  expect(await fs.readdir(other)).toEqual([]);
  // The folder is swapped for a link before the change is taken back.
  await fs.rename(path.join(root, 'files/sub'), path.join(root, 'files/moved'));
  await fs.symlink(other, path.join(root, 'files/sub'));
  await fs.writeFile(path.join(other, 'added.conf'), 'of the server');
  const results = await Promise.allSettled(undo.reverse().map((step) => step()));
  expect(results.some(({ status }) => status === 'rejected')).toBe(true);
  expect(await fs.readFile(path.join(other, 'added.conf'), 'utf8')).toBe('of the server');
});
