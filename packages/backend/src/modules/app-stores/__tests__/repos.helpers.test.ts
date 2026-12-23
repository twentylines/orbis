import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR } from '@/common/constants';
import { ConfigurationService } from '@/core/config/configuration.service';
import { FilesystemService } from '@/core/filesystem/filesystem.service';
import { LoggerService } from '@/core/logger/logger.service';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mock } from 'vitest-mock-extended';
import { ReposHelpers } from '../repos.helpers';
import { withAppRepositoryCustody } from '../app-store-lock';

const nativeGit = vi.hoisted(() => ({
  clone: vi.fn(),
  currentBranch: vi.fn(),
  fetch: vi.fn(),
  resolveRef: vi.fn(),
  resetBranch: vi.fn(),
}));

vi.mock('../native-git', () => ({ nativeGit }));
vi.mock('node:child_process', () => ({ execFileSync: vi.fn() }));

const repoUrl = 'https://example.com/owned-fixture.git';
const slug = 'owned-fixture';
const reposPath = path.join(DATA_DIR, 'repos');
const repoPath = path.join(reposPath, slug);
const configPath = path.join(repoPath, 'apps', 'demo', 'config.json');
const refPath = path.join(repoPath, '.git', 'refs', 'heads', 'main');
const oldConfig = JSON.stringify({ id: 'demo', tipi_version: 1 });
const oldSha = '1'.repeat(40);
const newSha = '2'.repeat(40);

const writeCheckout = async (directory: string, config = oldConfig) => {
  await fs.promises.mkdir(path.join(directory, 'apps', 'demo'), { recursive: true });
  await fs.promises.mkdir(path.join(directory, '.git', 'refs', 'heads'), { recursive: true });
  await fs.promises.writeFile(path.join(directory, 'apps', 'demo', 'config.json'), config);
  await fs.promises.writeFile(path.join(directory, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  await fs.promises.writeFile(path.join(directory, '.git', 'refs', 'heads', 'main'), oldSha);
};

describe('ReposHelpers staged clones and offline refresh', () => {
  const configuration = mock<ConfigurationService>();
  const logger = mock<LoggerService>();
  const filesystem = new FilesystemService(logger);
  let helpers: ReposHelpers;

  afterEach(() => vi.restoreAllMocks());

  beforeEach(() => {
    vi.clearAllMocks();
    for (const method of Object.values(nativeGit)) method.mockReset();
    configuration.get.calledWith('directories').mockReturnValue({ dataDir: DATA_DIR } as never);
    configuration.get.calledWith('__prod__').mockReturnValue(true);
    nativeGit.currentBranch.mockResolvedValue('main');
    nativeGit.resolveRef.mockImplementation(async (_dir: string, ref: string) => (ref === 'origin/main' ? newSha : oldSha));
    nativeGit.fetch.mockResolvedValue(undefined);
    nativeGit.resetBranch.mockResolvedValue(undefined);
    nativeGit.clone.mockImplementation(async ({ dir }: { dir: string }) => writeCheckout(dir));
    helpers = new ReposHelpers(logger, configuration, filesystem);
  });

  it('logs why the catalogue could not be downloaded in one line', async () => {
    const stderr = "Cloning into 'x'...\nfatal: unable to access 'https://example.com/': Could not resolve host\n";
    nativeGit.clone.mockRejectedValue(Object.assign(new Error('Command failed: git -c a.very=long clone'), { stderr }));
    expect((await helpers.cloneRepo(repoUrl, slug)).success).toBe(false);
    expect(logger.error).toHaveBeenCalledExactlyOnceWith(
      "The app catalogue could not be downloaded: fatal: unable to access 'https://example.com/': Could not resolve host",
    );
  });

  it('does not call it an error when Orbis itself ends a download', async () => {
    nativeGit.clone.mockRejectedValue(Object.assign(new Error('The operation was aborted'), { name: 'AbortError' }));
    expect((await helpers.cloneRepo(repoUrl, slug)).success).toBe(false);
    expect(logger.error).not.toHaveBeenCalled();
    expect(logger.info).toHaveBeenCalledWith(expect.stringContaining('because Orbis stops'));
  });

  it('creates and reuses the same repository without changing native Git trust', async () => {
    const modes = vi.spyOn(fs.promises, 'chmod');
    expect(await helpers.cloneRepo(repoUrl, slug)).toEqual({ success: true, message: '' });
    expect(await helpers.cloneRepo(repoUrl, slug)).toEqual({ success: true, message: '' });
    expect(await helpers.pullRepo(repoUrl, slug)).toEqual({ success: true, message: '' });

    expect(nativeGit.clone).toHaveBeenCalledOnce();
    expect(nativeGit.fetch).toHaveBeenCalledExactlyOnceWith({ dir: repoPath, url: repoUrl, ref: 'main' });
    expect(modes).toHaveBeenCalledWith(reposPath, 0o755);
    expect(execFileSync).not.toHaveBeenCalled();
    expect(await fs.promises.readFile(configPath, 'utf8')).toBe(oldConfig);
  });

  it('holds Git refresh behind a package reader with repository custody', async () => {
    await writeCheckout(repoPath);
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const reading = withAppRepositoryCustody(path.resolve(repoPath), async () => {
      entered.resolve();
      await release.promise;
    });
    await entered.promise;
    const refresh = helpers.pullRepo(repoUrl, slug);
    await Promise.resolve();
    expect(nativeGit.fetch).not.toHaveBeenCalled();
    release.resolve();
    await reading;
    expect((await refresh).success).toBe(true);
    expect(nativeGit.fetch).toHaveBeenCalledOnce();
  });
  it('reports a failed filesystem removal and preserves the repository for retry', async () => {
    await writeCheckout(repoPath);
    vi.spyOn(filesystem, 'removeDirectory').mockResolvedValue(false);

    expect((await helpers.deleteRepo(slug)).success).toBe(false);
    expect(await fs.promises.readFile(configPath, 'utf8')).toBe(oldConfig);
    expect(await fs.promises.readFile(refPath, 'utf8')).toBe(oldSha);
  });

  it('allows retrying metadata removal when its repository is already absent', async () => {
    expect(await helpers.deleteRepo(slug)).toEqual({ success: true, message: '' });
  });

  it('does not mistake an inaccessible repository for an absent repository', async () => {
    await writeCheckout(repoPath);
    vi.spyOn(filesystem, 'pathExists').mockResolvedValue(false);
    const remove = vi.spyOn(filesystem, 'removeDirectory').mockResolvedValue(false);

    expect((await helpers.deleteRepo(slug)).success).toBe(false);
    expect(remove).toHaveBeenCalledExactlyOnceWith(repoPath);
    expect(await fs.promises.readFile(configPath, 'utf8')).toBe(oldConfig);
  });

  it.each(['..', '.', '../owned-fixture', 'owned-fixture/..', '/owned-fixture', ''])('refuses unsafe repository removal %s', async (id) => {
    await writeCheckout(repoPath);
    const remove = vi.spyOn(filesystem, 'removeDirectory');

    expect((await helpers.deleteRepo(id)).success).toBe(false);
    expect(remove).not.toHaveBeenCalled();
    expect(await fs.promises.readFile(configPath, 'utf8')).toBe(oldConfig);
  });

  it('publishes a completed clone from staging and leaves no staging directories', async () => {
    nativeGit.clone.mockImplementation(async ({ dir }: { dir: string }) => {
      expect(dir).not.toBe(repoPath);
      expect(path.dirname(dir)).toBe(reposPath);
      expect(await filesystem.pathExists(repoPath)).toBe(false);
      await writeCheckout(dir);
    });

    expect(await helpers.cloneRepo(`${repoUrl}/tree/rehearsal`, slug)).toMatchObject({ success: true });

    expect(nativeGit.clone).toHaveBeenCalledOnce();
    expect(nativeGit.clone).toHaveBeenCalledWith(expect.objectContaining({ url: repoUrl, ref: 'rehearsal' }));
    expect(await fs.promises.readFile(configPath, 'utf8')).toBe(oldConfig);
    expect(await fs.promises.readdir(reposPath)).toEqual([slug]);
  });

  it('removes a failed partial clone without publishing it as a repository', async () => {
    nativeGit.clone.mockImplementation(async ({ dir }: { dir: string }) => {
      await writeCheckout(dir, 'partial clone');
      throw new Error('fixture offline');
    });

    expect(await helpers.cloneRepo(repoUrl, slug)).toMatchObject({ success: false, message: expect.stringContaining('fixture offline') });

    expect(await filesystem.pathExists(repoPath)).toBe(false);
    expect(await fs.promises.readdir(reposPath)).toEqual([]);
  });

  it('retries a failed clone instead of treating its partial directory as a successful checkout', async () => {
    nativeGit.clone.mockImplementationOnce(async ({ dir }: { dir: string }) => {
      await writeCheckout(dir, 'partial clone');
      throw new Error('fixture offline');
    });

    expect((await helpers.cloneRepo(repoUrl, slug)).success).toBe(false);
    expect((await helpers.cloneRepo(repoUrl, slug)).success).toBe(true);

    expect(nativeGit.clone).toHaveBeenCalledTimes(2);
    expect(await fs.promises.readFile(configPath, 'utf8')).toBe(oldConfig);
    expect(await fs.promises.readdir(reposPath)).toEqual([slug]);
  });

  it('does not clone over an existing checkout', async () => {
    await writeCheckout(repoPath);

    expect((await helpers.cloneRepo(repoUrl, slug)).success).toBe(true);

    expect(nativeGit.clone).not.toHaveBeenCalled();
    expect(await fs.promises.readFile(configPath, 'utf8')).toBe(oldConfig);
    expect(await fs.promises.readFile(refPath, 'utf8')).toBe(oldSha);
  });

  it.each([true, false])('preserves the last good catalogue when fetch fails (production=%s)', async (production) => {
    configuration.get.calledWith('__prod__').mockReturnValue(production);
    await writeCheckout(repoPath);
    nativeGit.fetch.mockRejectedValue(new Error('fixture offline'));
    const remove = vi.spyOn(filesystem, 'removeDirectory');

    const result = await helpers.pullRepo(repoUrl, slug);

    expect(result).toMatchObject({ success: false, message: expect.stringContaining('fixture offline') });
    expect(await fs.promises.readFile(configPath, 'utf8')).toBe(oldConfig);
    expect(await fs.promises.readFile(refPath, 'utf8')).toBe(oldSha);
    expect(await fs.promises.readFile(path.join(repoPath, '.git', 'HEAD'), 'utf8')).toBe('ref: refs/heads/main\n');
    expect(nativeGit.clone).not.toHaveBeenCalled();
    expect(nativeGit.resetBranch).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalledWith(repoPath);
    remove.mockRestore();
  });

  it('returns failure when an absent repository cannot be cloned and does not fetch it', async () => {
    nativeGit.clone.mockImplementation(async ({ dir }: { dir: string }) => {
      await writeCheckout(dir, 'partial clone');
      throw new Error('fixture offline');
    });

    expect((await helpers.pullRepo(repoUrl, slug)).success).toBe(false);

    expect(nativeGit.clone).toHaveBeenCalledOnce();
    expect(nativeGit.fetch).not.toHaveBeenCalled();
    expect(nativeGit.currentBranch).not.toHaveBeenCalled();
    expect(await filesystem.pathExists(repoPath)).toBe(false);
    expect(await fs.promises.readdir(reposPath)).toEqual([]);
  });

  it('refreshes an existing checkout once on its current branch', async () => {
    await writeCheckout(repoPath);
    nativeGit.resetBranch.mockImplementation(async () => {
      await fs.promises.writeFile(configPath, JSON.stringify({ id: 'demo', tipi_version: 2 }));
      await fs.promises.writeFile(refPath, newSha);
    });

    expect((await helpers.pullRepo(`${repoUrl}/tree/main`, slug)).success).toBe(true);

    expect(nativeGit.clone).not.toHaveBeenCalled();
    expect(nativeGit.fetch).toHaveBeenCalledOnce();
    expect(nativeGit.fetch).toHaveBeenCalledWith({ url: repoUrl, dir: repoPath, ref: 'main' });
    expect(nativeGit.resetBranch).toHaveBeenCalledExactlyOnceWith({ dir: repoPath, branch: 'main', sha: newSha });
    expect(JSON.parse(await fs.promises.readFile(configPath, 'utf8')).tipi_version).toBe(2);
    expect(await fs.promises.readFile(refPath, 'utf8')).toBe(newSha);
  });

  it('serves retained package reads during a slow fetch and waits for those reads before checkout', async () => {
    await writeCheckout(repoPath);
    const fetching = Promise.withResolvers<void>();
    const allowFetch = Promise.withResolvers<void>();
    const reading = Promise.withResolvers<void>();
    const allowRead = Promise.withResolvers<void>();
    nativeGit.fetch.mockImplementation(async () => {
      fetching.resolve();
      await allowFetch.promise;
    });
    const resolvedTarget = Promise.withResolvers<void>();
    nativeGit.resolveRef.mockImplementation(async (_dir: string, ref: string) => {
      if (ref === 'origin/main') {
        resolvedTarget.resolve();
        return newSha;
      }
      return oldSha;
    });
    const refresh = helpers.pullRepo(repoUrl, slug);
    let timer: ReturnType<typeof setTimeout> | undefined;
    await fetching.promise;
    const read = withAppRepositoryCustody(repoPath, async () => {
      reading.resolve();
      await allowRead.promise;
      return fs.promises.readFile(configPath, 'utf8');
    });
    try {
      const deadline = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('A retained package read waited for its remote repository.')), 1000);
      });
      await Promise.race([reading.promise, deadline]);
      allowFetch.resolve();
      await resolvedTarget.promise;
      expect(nativeGit.resetBranch).not.toHaveBeenCalled();
      allowRead.resolve();
      expect(await read).toBe(oldConfig);
      expect((await refresh).success).toBe(true);
      expect(nativeGit.resetBranch).toHaveBeenCalledOnce();
    } finally {
      clearTimeout(timer);
      allowFetch.resolve();
      allowRead.resolve();
      await Promise.all([refresh, read]);
    }
  });

  it('restores the previous branch and catalogue after a checkout partially fails', async () => {
    await writeCheckout(repoPath);
    nativeGit.resetBranch.mockImplementation(async ({ sha }: { sha: string }) => {
      await fs.promises.writeFile(refPath, sha);
      if (sha === newSha) {
        await fs.promises.writeFile(configPath, 'partially applied v2');
        throw new Error('checkout interrupted');
      }
      expect(sha).toBe(oldSha);
      await fs.promises.writeFile(configPath, oldConfig);
    });

    const result = await helpers.pullRepo(repoUrl, slug);

    expect(result).toMatchObject({ success: false, message: 'checkout interrupted' });
    expect(nativeGit.resetBranch.mock.calls.map(([options]) => options.sha)).toEqual([newSha, oldSha]);
    expect(await fs.promises.readFile(refPath, 'utf8')).toBe(oldSha);
    expect(await fs.promises.readFile(configPath, 'utf8')).toBe(oldConfig);
    expect(nativeGit.clone).not.toHaveBeenCalled();
  });

  it('serializes concurrent refreshes through checkout while allowing another repository to refresh', async () => {
    const otherSlug = 'other-fixture';
    const otherPath = path.join(reposPath, otherSlug);
    await writeCheckout(repoPath);
    await writeCheckout(otherPath);
    const enteredCheckout = Promise.withResolvers<void>();
    const releaseCheckout = Promise.withResolvers<void>();
    const events: string[] = [];
    let primaryCheckouts = 0;
    nativeGit.resetBranch.mockImplementation(async ({ dir }: { dir: string }) => {
      if (dir !== repoPath) return;
      const checkout = ++primaryCheckouts;
      events.push(`start-${checkout}`);
      if (checkout === 1) {
        enteredCheckout.resolve();
        await releaseCheckout.promise;
      }
      events.push(`finish-${checkout}`);
    });

    const first = helpers.pullRepo(repoUrl, slug);
    await enteredCheckout.promise;
    const second = helpers.pullRepo(repoUrl, slug);
    try {
      expect((await helpers.pullRepo('https://example.com/other.git', otherSlug)).success).toBe(true);
      expect(nativeGit.fetch.mock.calls.filter(([options]) => options.dir === repoPath)).toHaveLength(1);
      expect(primaryCheckouts).toBe(1);
    } finally {
      releaseCheckout.resolve();
      const results = await Promise.all([first, second]);
      expect(results.every((result) => result.success)).toBe(true);
    }

    expect(events).toEqual(['start-1', 'finish-1', 'start-2', 'finish-2']);
    expect(nativeGit.fetch.mock.calls.filter(([options]) => options.dir === repoPath)).toHaveLength(2);
  });

  it('coalesces concurrent initial clones by checking the published checkout after the first clone finishes', async () => {
    const enteredClone = Promise.withResolvers<void>();
    const releaseClone = Promise.withResolvers<void>();
    nativeGit.clone.mockImplementation(async ({ dir, url }: { dir: string; url: string }) => {
      if (url === repoUrl) {
        enteredClone.resolve();
        await releaseClone.promise;
      }
      await writeCheckout(dir);
    });

    const first = helpers.cloneRepo(repoUrl, slug);
    await enteredClone.promise;
    const second = helpers.cloneRepo(repoUrl, slug);
    try {
      expect((await helpers.cloneRepo('https://example.com/other.git', 'other-fixture')).success).toBe(true);
      expect(nativeGit.clone.mock.calls.filter(([options]) => options.url === repoUrl)).toHaveLength(1);
      expect(await filesystem.pathExists(repoPath)).toBe(false);
    } finally {
      releaseClone.resolve();
      const results = await Promise.all([first, second]);
      expect(results.every((result) => result.success)).toBe(true);
    }

    expect(nativeGit.clone.mock.calls.filter(([options]) => options.url === repoUrl)).toHaveLength(1);
    expect(await fs.promises.readFile(configPath, 'utf8')).toBe(oldConfig);
    expect((await fs.promises.readdir(reposPath)).sort()).toEqual(['other-fixture', slug].sort());
  });
});
