import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { AppFilesManager } from '@/modules/apps/app-files-manager';
import type { ConfigurationService } from '@/core/config/configuration.service';
import type { AppStore } from '@/core/database/drizzle/types';
import { FilesystemService } from '@/core/filesystem/filesystem.service';
import type { LoggerService } from '@/core/logger/logger.service';
import type { AppUrn } from '@runtipi/common/types';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppStoreFilesManager } from '../app-store-files-manager';

let directories: { appDataDir: string; appDir: string; dataDir: string };
let root: string;

const writeFile = async (filePath: string, content: string) => {
  await fs.promises.mkdir(path.dirname(filePath), { recursive: true });
  await fs.promises.writeFile(filePath, content);
};

const validAppConfig = {
  id: 'demo',
  available: true,
  name: 'Demo',
  tipi_version: 1,
  short_desc: 'Demo app',
  author: 'Runtipi',
  source: 'https://example.com/demo',
};

describe('AppStoreFilesManager file security', () => {
  let manager: AppStoreFilesManager;

  beforeEach(async () => {
    root = await fs.promises.mkdtemp(path.join(await fs.promises.realpath(os.tmpdir()), 'orbis-package-security-'));
    directories = { appDataDir: path.join(root, 'app-data'), appDir: path.join(root, 'app'), dataDir: path.join(root, 'data') };
    await writeFile(path.join(directories.dataDir, '.env'), 'ROOT_FOLDER_HOST=/fixture');
    const logger = {
      debug: vi.fn(),
      error: vi.fn(),
      warn: vi.fn(),
    } as unknown as LoggerService;

    const configuration = {
      get: vi.fn().mockReturnValue(directories),
      getConfig: vi.fn().mockReturnValue({ directories }),
    } as unknown as ConfigurationService;

    const filesystem = new FilesystemService(logger);
    vi.spyOn(filesystem, 'getSafeFilePath').mockImplementation((name) => {
      if (name !== root && !name.startsWith(root + path.sep)) throw new Error('Outside fixture');
      return name;
    });
    manager = new AppStoreFilesManager(configuration, filesystem, logger, { slug: 'evil' } as AppStore);

    await writeFile(path.join(directories.appDir, 'assets', 'default-app-logo.jpg'), 'default-logo');
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    if (root) await fs.promises.rm(root, { recursive: true, force: true });
  });

  it('lists only real app folders and checks each native manifest once per read', async () => {
    const apps = path.join(directories.dataDir, 'repos', 'evil', 'apps');
    await writeFile(path.join(apps, 'demo', 'config.json'), JSON.stringify(validAppConfig));
    await writeFile(path.join(apps, 'demo', 'umbrel-app.yml'), 'invalid');
    await writeFile(path.join(apps, 'README'), 'catalogue');
    await fs.promises.mkdir(path.join(apps, '__tests__'));
    await fs.promises.symlink(path.join(apps, 'demo'), path.join(apps, 'alias'));
    expect(await manager.getAvailableAppUrns()).toEqual(['demo:evil']);
    const checks = vi.spyOn(manager.filesystem, 'isFile');
    const info = await manager.getAppInfoFromAppStore('demo:evil' as AppUrn, { includeDescription: false });
    expect(info?.name).toBe('Demo');
    expect(checks.mock.calls).toEqual([[path.join(apps, 'demo', 'config.json')]]);
  });

  it('hides an app that its store withdrew, but not from the server that has it installed', async () => {
    const urn = 'demo:evil' as AppUrn;
    for (const directory of [path.join('repos', 'evil', 'apps', 'demo'), path.join('apps', 'evil', 'demo')])
      await writeFile(path.join(directories.dataDir, directory, 'config.json'), JSON.stringify({ ...validAppConfig, available: false }));
    const { configuration, filesystem, logger } = manager as unknown as Record<'configuration' | 'filesystem' | 'logger', never>;
    expect(await manager.getAppInfoFromAppStore(urn)).toBeFalsy();
    expect(await new AppFilesManager(configuration, filesystem, logger).getInstalledAppInfo(urn)).toMatchObject({ id: 'demo', available: false });
  });

  it('does not serve a repository logo symlink target', async () => {
    const logoPath = path.join(directories.dataDir, 'repos', 'evil', 'apps', 'demo', 'metadata', 'logo.jpg');
    await fs.promises.mkdir(path.dirname(logoPath), { recursive: true });
    await fs.promises.symlink(path.join(directories.dataDir, '.env'), logoPath);

    const { image } = await manager.getAppImage('demo:evil' as AppUrn);

    expect(image?.toString()).toBe('default-logo');
    expect(image?.toString()).not.toContain('ROOT_FOLDER_HOST');
  });

  it('does not serve an installed logo symlink target', async () => {
    const installedLogoPath = path.join(directories.dataDir, 'apps', 'evil', 'demo', 'metadata', 'logo.jpg');
    const repoLogoPath = path.join(directories.dataDir, 'repos', 'evil', 'apps', 'demo', 'metadata', 'logo.jpg');

    await fs.promises.mkdir(path.dirname(installedLogoPath), { recursive: true });
    await fs.promises.symlink(path.join(directories.dataDir, '.env'), installedLogoPath);
    await writeFile(repoLogoPath, 'repo-logo');

    const { image } = await manager.getAppImage('demo:evil' as AppUrn);

    expect(image?.toString()).toBe('repo-logo');
    expect(image?.toString()).not.toContain('ROOT_FOLDER_HOST');
  });

  it.each(['install', 'update'])('refuses to %s a package with a link to files of the server, and says why', async (action) => {
    const urn = 'demo:evil' as AppUrn;
    const repo = path.join(directories.dataDir, 'repos', 'evil', 'apps', 'demo');
    await writeFile(path.join(repo, 'config.json'), JSON.stringify(validAppConfig));
    await writeFile(path.join(repo, 'data', 'inside'), 'kept');
    await fs.promises.symlink('inside', path.join(repo, 'data', 'alias'));
    const target = path.join(directories.dataDir, action === 'install' ? 'apps/evil/demo' : 'staged');
    const copy = () => (action === 'install' ? manager.copyAppFromRepoToInstalled(urn) : manager.stageAppUpdate(urn, target));
    await fs.promises.symlink('../../../../..', path.join(repo, 'data', 'server'));
    await expect(copy()).rejects.toThrow('contains a file link that leads out of the app');
    expect(fs.existsSync(target)).toBe(false);
    await fs.promises.unlink(path.join(repo, 'data', 'server'));
    await copy();
    expect(await fs.promises.readFile(path.join(target, 'data', 'alias'), 'utf8')).toBe('kept');
  });

  it('reuses a verified icon until its bytes, link or file identity change', async () => {
    const urn = 'demo:evil' as AppUrn;
    const dir = path.join(directories.dataDir, 'repos', 'evil', 'apps', 'demo', 'metadata');
    const logo = path.join(dir, 'logo.jpg');
    const target = path.join(dir, 'real.jpg');
    await writeFile(target, 'first');
    await fs.promises.symlink('real.jpg', logo);
    const first = await manager.getAppImage(urn);
    expect(first.image?.toString()).toBe('first');
    const open = fs.promises.open.bind(fs.promises);
    const read = vi.fn();
    const spy = vi.spyOn(fs.promises, 'open').mockImplementation(async (...args) => {
      const handle = await open(...args);
      const original = handle.read.bind(handle);
      vi.spyOn(handle, 'read').mockImplementation((...input) => {
        read();
        return original(...input);
      });
      return handle;
    });
    expect(await manager.getAppImage(urn)).toEqual(first);
    expect(read).not.toHaveBeenCalled();
    expect(spy).toHaveBeenCalled();
    spy.mockRestore();
    await writeFile(target, 'other');
    const second = await manager.getAppImage(urn);
    expect(second.image?.toString()).toBe('other');
    expect(second.etag).not.toEqual(first.etag);
    await fs.promises.link(target, path.join(dir, 'hard.jpg'));
    expect((await manager.getAppImage(urn)).image?.toString()).toBe('default-logo');
    await fs.promises.unlink(logo);
    await fs.promises.symlink(path.join(directories.dataDir, '.env'), logo);
    expect((await manager.getAppImage(urn)).image?.toString()).toBe('default-logo');
  });

  it('rechecks a gallery redirect when the catalogue changes or an installed icon appears', async () => {
    manager.storeConfig.url = 'https://github.com/getumbrel/umbrel-apps';
    const urn = 'demo:evil' as AppUrn;
    const repo = path.join(directories.dataDir, 'repos', 'evil', 'demo');
    await writeFile(path.join(repo, 'umbrel-app.yml'), 'id: demo');
    const first = await manager.getAppImage(urn);
    expect(first.remoteUrl).toContain('/demo/icon.svg');
    const stat = vi.spyOn(fs.promises, 'lstat');
    expect(await manager.getAppImage(urn)).toEqual(first);
    expect(stat.mock.calls.length).toBeLessThan(6);
    stat.mockClear();
    expect(await manager.getAppImage(urn, 1)).toEqual(first);
    expect(stat.mock.calls.length).toBeGreaterThan(6);
    await writeFile(path.join(directories.dataDir, 'apps', 'evil', 'demo', 'metadata', 'icon.png'), 'installed');
    expect((await manager.getAppImage(urn, 1)).image?.toString()).toBe('installed');
  });

  it('still serves regular repository logo files', async () => {
    await writeFile(path.join(directories.dataDir, 'repos', 'evil', 'apps', 'demo', 'metadata', 'logo.jpg'), 'repo-logo');

    const { image } = await manager.getAppImage('demo:evil' as AppUrn);

    expect(image?.toString()).toBe('repo-logo');
  });

  it('does not expose repository description symlink targets in app info', async () => {
    await writeFile(path.join(directories.dataDir, 'repos', 'evil', 'apps', 'demo', 'config.json'), JSON.stringify(validAppConfig));

    const descriptionPath = path.join(directories.dataDir, 'repos', 'evil', 'apps', 'demo', 'metadata', 'description.md');
    await fs.promises.mkdir(path.dirname(descriptionPath), { recursive: true });
    await fs.promises.symlink(path.join(directories.dataDir, '.env'), descriptionPath);

    const appInfo = await manager.getAppInfoFromAppStore('demo:evil' as AppUrn);

    expect(appInfo?.description).toBe('');
  });

  it('does not read repository compose symlink targets', async () => {
    await writeFile(
      path.join(directories.dataDir, 'outside-compose.yml'),
      ['services:', '  leak:', '    image: alpine', 'x-runtipi:', '  schema_version: 1'].join('\n'),
    );

    const composePath = path.join(directories.dataDir, 'repos', 'evil', 'apps', 'demo', 'docker-compose.yml');
    await fs.promises.mkdir(path.dirname(composePath), { recursive: true });
    await fs.promises.symlink(path.join(directories.dataDir, 'outside-compose.yml'), composePath);

    const { content } = await manager.getSourceDockerComposeYaml('demo:evil' as AppUrn);

    expect(JSON.stringify(content)).not.toContain('leak');
  });
});
