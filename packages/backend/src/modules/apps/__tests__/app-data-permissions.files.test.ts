import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { makeAppDataWritable, openMediaFolders, prepareAppDataOwners, prepareSharedFolders } from '../app-data-permissions';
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

const failed = (error: Error) => {
  throw error;
};
async function ownerChanges() {
  const handle = await fs.open(directory);
  const changes = new Map<number, [number, number]>();
  vi.spyOn(Object.getPrototypeOf(handle) as typeof handle, 'chown').mockImplementation(async function (this: typeof handle, uid, gid) {
    changes.set((await this.stat()).ino, [uid, gid]);
  });
  await handle.close();
  return async (name: string) => changes.get((await fs.stat(path.join(directory, name))).ino);
}

it('gives a folder to the user of its container only if it is new, empty or closed to that user', async () => {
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
  const group = (await fs.stat(root)).gid;
  const volumes = ['db/files:/db', 'empty:/empty:rw', 'used:/used', 'closed:/closed', 'read:/read:ro'].map((item) => `\${APP_DATA_DIR}/${item}`);
  const services = {
    db: { user: '1000:1001', volumes: [...volumes, '/etc:/etc'] },
    web: { user: 'node', volumes: ['${APP_DATA_DIR}/web:/web'] },
  };
  const undo: (() => Promise<unknown>)[] = [];
  await prepareAppDataOwners(root, { services }, failed, undo);
  expect(await change('data/db/files')).toEqual([1000, 1001]);
  expect(await change('data/empty')).toEqual([1000, group]);
  expect(await change('data/closed')).toEqual([1000, group]);
  expect(await change('data/used')).toBeUndefined();
  expect((await fs.stat(path.join(root, 'closed'))).mode & 0o777).toBe(0o755);
  expect((await fs.stat(path.join(root, 'closed', 'kept'))).mode & 0o777).toBe(0o600);
  expect((await fs.stat(path.join(root, 'db'))).mode & 0o777).toBe(0o777);
  expect((await fs.readdir(root)).sort()).toEqual(['closed', 'db', 'empty', 'link', 'used']);

  const report = vi.fn();
  await prepareAppDataOwners(root, { services: { db: { user: '1000', volumes: ['${APP_DATA_DIR}/link/new:/x'] } } }, report, undo);
  expect(report).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ message: expect.stringContaining('is not a normal folder') }));
  expect(await fs.readdir(other)).toEqual([]);

  for (const step of undo.reverse()) await step();
  expect((await fs.readdir(root)).sort()).toEqual(['closed', 'empty', 'link', 'used']);
});

it('creates shared folders without following links, opening existing ones or serving read-only mounts', async () => {
  const media = path.join(directory, 'media');
  const other = path.join(directory, 'other');
  await fs.mkdir(path.join(media, 'downloads', 'private'), { recursive: true, mode: 0o755 });
  await fs.mkdir(path.join(other, 'inner'), { recursive: true, mode: 0o700 });
  await fs.symlink(other, path.join(media, 'downloads', 'link'));
  const volumes = ['downloads/new/music:/a', 'downloads/private:/b', 'downloads/link/made:/c', 'downloads/link/inner:/d', 'downloads/read:/e:ro'];
  const report = vi.fn();
  await prepareSharedFolders(media, { services: { app: { volumes: volumes.map((item) => `\${ROOT_FOLDER_HOST}/media/${item}`) } } }, report);
  const mode = async (name: string) => (await fs.stat(path.join(directory, name))).mode & 0o777;
  expect(await mode('media/downloads/new')).toBe(0o777);
  expect(await mode('media/downloads/new/music')).toBe(0o777);
  expect(await mode('media/downloads')).toBe(0o755);
  expect(await mode('media/downloads/private')).toBe(0o755);
  expect(await mode('other/inner')).toBe(0o700);
  expect(await fs.readdir(other)).toEqual(['inner']);
  expect((await fs.readdir(path.join(media, 'downloads'))).sort()).toEqual(['link', 'new', 'private']);
  expect(report).toHaveBeenCalledTimes(2);
});

describe('shared media folders', () => {
  const rights = async (file: string) => ((await fs.stat(file)).mode & 0o7777).toString(8);
  const make = async (relative: string, mode: number) => {
    const folder = path.join(directory, relative);
    await fs.mkdir(folder, { recursive: true });
    await fs.chmod(folder, mode);
    return folder;
  };
  const report = vi.fn();
  beforeEach(() => report.mockReset());

  it('opens the folders that Orbis made, also on a server that already has files', async () => {
    const downloads = await make('media/downloads', 0o755);
    const complete = await make('media/downloads/complete', 0o755);
    const books = await make('media/data/books', 0o755);
    await make('media/data', 0o755);
    const own = await make('media/downloads/complete/series', 0o755);
    const other = await make('media/photos', 0o755);
    const file = path.join(complete, 'film.mkv');
    await fs.writeFile(file, 'kept', { mode: 0o600 });
    const media = await make('media', 0o700);
    await openMediaFolders(media, report);
    expect(await Promise.all([media, downloads, complete, books, path.dirname(books)].map(rights))).toEqual(['755', '777', '777', '777', '777']);
    expect(await Promise.all([own, other, file].map(rights))).toEqual(['755', '755', '600']);
    expect(await fs.readFile(file, 'utf8')).toBe('kept');
    expect(report).not.toHaveBeenCalled();
  });

  it('leaves folders alone that somebody arranged differently', async () => {
    const modes = { 'media/downloads': 0o2775, 'media/usenet': 0o700, 'media/torrents': 0o750, media: 0o750 };
    for (const [folder, mode] of Object.entries(modes)) await make(folder, mode);
    await openMediaFolders(path.join(directory, 'media'), report);
    for (const [folder, mode] of Object.entries(modes)) expect(await rights(path.join(directory, folder))).toBe(mode.toString(8));
    vi.spyOn(process, 'geteuid').mockReturnValue(12345);
    const foreign = await make('media/data', 0o755);
    await openMediaFolders(path.join(directory, 'media'), report);
    expect(await rights(foreign)).toBe('755');
  });

  it('never opens a folder behind a link, but works when all media is on another disk', async () => {
    const hidden = await make('private', 0o755);
    const complete = await make('private/complete', 0o755);
    const disk = await make('disk/downloads', 0o755);
    await make('disk', 0o700);
    await fs.symlink(hidden, path.join(directory, 'disk/usenet'));
    const media = path.join(directory, 'media');
    await fs.symlink(path.join(directory, 'disk'), media);
    await openMediaFolders(media, report);
    expect(await Promise.all([hidden, complete, path.join(directory, 'disk'), disk].map(rights))).toEqual(['755', '755', '700', '777']);
    expect(report).not.toHaveBeenCalled();
  });

  it('goes on after a folder that cannot be changed', async () => {
    await make('media/torrents', 0o755);
    const data = await make('media/data', 0o755);
    const open = fs.open.bind(fs);
    vi.spyOn(fs, 'open').mockImplementation(async (...args: Parameters<typeof fs.open>) => {
      const handle = await open(...args);
      if (String(args[0]).endsWith('torrents')) vi.spyOn(handle, 'chmod').mockRejectedValue(new Error('Read-only file system'));
      return handle;
    });
    await openMediaFolders(path.join(directory, 'media'), report);
    expect(report).toHaveBeenCalledExactlyOnceWith(new Error('Read-only file system'));
    expect(await rights(data)).toBe('777');
  });
});
