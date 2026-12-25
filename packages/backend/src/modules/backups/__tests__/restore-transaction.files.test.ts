import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createAppUrn } from '@/common/helpers/app-helpers';
import { FilesystemService } from '@/core/filesystem/filesystem.service';
import type { LoggerService } from '@/core/logger/logger.service';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type RestoreRequest, RestoreTransaction } from '../restore-transaction';

const groups = ['app-data', 'app', 'user-config'] as const;
const urn = createAppUrn('demo', 'store');

describe('Restore transaction real filesystem and process interruptions', () => {
  let root: string;
  let locations: Record<(typeof groups)[number], string>;
  let sources: typeof locations;
  let transaction: RestoreTransaction;
  let filesystem: FilesystemService;
  const payload = Buffer.from([0, 255, 128, 10]);

  const journalRoot = () => path.join(root, 'data', 'state', 'app-restores');
  const prepare = async (directory: string) => {
    for (const name of groups) await fs.promises.cp(sources[name], path.join(directory, name), { recursive: true, preserveTimestamps: true });
    return Object.fromEntries(groups.map((name) => [name, path.join(directory, name)])) as typeof sources;
  };
  const makeTransaction = (reconcile?: () => Promise<void>) =>
    new RestoreTransaction(filesystem, { warn: vi.fn() } as unknown as LoggerService, journalRoot, () => locations, reconcile);

  beforeEach(async () => {
    root = await fs.promises.mkdtemp(path.join(tmpdir(), 'orbis-restore-transaction-'));
    locations = Object.fromEntries(groups.map((name) => [name, path.join(root, 'live', name, 'store', 'demo')])) as typeof locations;
    sources = Object.fromEntries(groups.map((name) => [name, path.join(root, 'source', name)])) as typeof sources;
    await fs.promises.mkdir(path.join(root, 'data'), { recursive: true });
    for (const name of groups) {
      await fs.promises.mkdir(locations[name], { recursive: true });
      await fs.promises.mkdir(sources[name], { recursive: true });
      await fs.promises.writeFile(path.join(locations[name], 'record'), `old-${name}`);
      await fs.promises.writeFile(path.join(sources[name], 'record'), `new-${name}`);
      await fs.promises.writeFile(path.join(sources[name], '.binary'), payload);
    }
    filesystem = new FilesystemService({ error: vi.fn() } as unknown as LoggerService);
    const safePath = filesystem.getSafeFilePath.bind(filesystem);
    vi.spyOn(filesystem, 'getSafeFilePath').mockImplementation((file) =>
      path.resolve(file).startsWith(root + path.sep) ? path.resolve(file) : safePath(file),
    );
    transaction = makeTransaction();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.promises.rm(root, { recursive: true, force: true });
  });

  const expectFiles = async (version: 'old' | 'new', missing?: (typeof groups)[number]) => {
    for (const name of groups) {
      if (name === missing) await expect(fs.promises.lstat(locations[name])).rejects.toMatchObject({ code: 'ENOENT' });
      else expect(await fs.promises.readFile(path.join(locations[name], 'record'), 'utf8')).toBe(`${version}-${name}`);
    }
  };

  const expectClean = async () => {
    expect(await transaction.pendingApps()).toEqual([]);
    for (const name of groups) expect(await fs.promises.readdir(path.dirname(locations[name]))).toEqual(['demo']);
  };

  it('commits complete directories, binary contents, file modes and modification times together', async () => {
    const source = path.join(sources['app-data'], '.binary');
    await fs.promises.chmod(source, 0o640);
    await fs.promises.utimes(source, 1700000000, 1700000000);
    await transaction.replace(urn, prepare);
    await expectFiles('new');
    const file = path.join(locations['app-data'], '.binary');
    expect(await fs.promises.readFile(file)).toEqual(payload);
    const original = await fs.promises.stat(source);
    const copied = await fs.promises.stat(file);
    expect(copied.mode & 0o7777).toBe(0o640);
    expect(copied.mtimeMs).toBe(original.mtimeMs);
    expect([copied.uid, copied.gid]).toEqual([original.uid, original.gid]);
    await expectClean();
  });

  const points = groups.flatMap((name) => [`old-${name}`, `new-${name}`]);
  for (const timing of ['before', 'after'])
    it.each(points)(`rolls back every directory after a ${timing}-rename failure at %s`, async (boundary) => {
      const rename = fs.promises.rename.bind(fs.promises);
      let failed = false;
      vi.spyOn(fs.promises, 'rename').mockImplementation(async (source, destination) => {
        const hit = groups.some(
          (name) =>
            (boundary === `old-${name}` && String(source) === locations[name]) ||
            (boundary === `new-${name}` && String(destination) === locations[name] && String(source).endsWith('/incoming')),
        );
        if (hit && !failed) {
          failed = true;
          if (timing === 'after') await rename(source, destination);
          throw new Error('Injected rename I/O failure');
        }
        await rename(source, destination);
      });
      await expect(transaction.replace(urn, prepare)).rejects.toThrow('Injected rename I/O failure');
      expect(failed).toBe(true);
      await expectFiles('old');
      await expectClean();
    });

  const interrupt = async (boundary: string) => {
    const child = spawn('bun', ['src/modules/backups/__tests__/restore-crash-child.ts', root, boundary], { stdio: ['ignore', 'pipe', 'pipe'] });
    const exited = once(child, 'exit');
    let stderr = '';
    child.stderr.on('data', (data) => {
      stderr += String(data).slice(0, 8192);
    });
    try {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`Crash fixture checkpoint timed out: ${stderr}`)), 10000);
        child.once('error', reject);
        child.stdout.on('data', (data) => {
          if (String(data).includes('CHECKPOINT')) {
            clearTimeout(timer);
            resolve();
          }
        });
        child.once('exit', () => {
          clearTimeout(timer);
          reject(new Error(`Crash fixture exited before its checkpoint: ${stderr}`));
        });
      });
      expect(child.kill('SIGKILL')).toBe(true);
      const [code, signal] = await exited;
      expect(code).toBeNull();
      expect(signal).toBe('SIGKILL');
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      await exited;
    }
  };

  it.each(['extracting', ...points, 'committed', 'cleanup'])(
    'recovers from a real SIGKILL at %s using a new transaction instance',
    async (boundary) => {
      await interrupt(boundary);
      transaction = makeTransaction();
      expect(await transaction.pendingApps()).toEqual([urn]);
      await transaction.recover(urn);
      await expectFiles(boundary === 'committed' || boundary === 'cleanup' ? 'new' : 'old');
      await expectClean();
      await transaction.recover(urn);
      await expectClean();
    },
    15000,
  );

  it.each(groups)(
    'restores the original absence of %s after a real interruption',
    async (name) => {
      await fs.promises.rm(locations[name], { recursive: true });
      await interrupt(`new-${name}`);
      transaction = makeTransaction();
      await transaction.recover(urn);
      await expectFiles('old', name);
      expect(await transaction.pendingApps()).toEqual([]);
    },
    15000,
  );

  it('retains a committed journal until database metadata reconciliation succeeds', async () => {
    transaction = makeTransaction(async () => {
      throw new Error('Database unavailable');
    });
    await expect(transaction.replace(urn, prepare)).rejects.toThrow('Database unavailable');
    await expectFiles('new');
    expect(await transaction.pendingApps()).toEqual([urn]);
    const reconcile = vi.fn().mockResolvedValue(undefined);
    transaction = makeTransaction(reconcile);
    await transaction.recover(urn);
    expect(reconcile).toHaveBeenCalledExactlyOnceWith(urn, expect.objectContaining({ phase: 'committed' }));
    await expectFiles('new');
    await expectClean();
  });

  it('retains the committed journal after cleanup fails and keeps the complete restored data', async () => {
    const remove = fs.promises.rm.bind(fs.promises);
    let failed = false;
    const failure = vi.spyOn(fs.promises, 'rm').mockImplementation(async (file, options) => {
      if (!failed && path.basename(String(file)).includes('.orbis-restore-')) {
        failed = true;
        throw new Error('Cleanup storage unavailable');
      }
      await remove(file, options);
    });
    await transaction.replace(urn, prepare);
    expect(failed).toBe(true);
    await expectFiles('new');
    expect(await transaction.pendingApps()).toEqual([urn]);
    failure.mockRestore();
    transaction = makeTransaction();
    await transaction.recover(urn);
    await expectFiles('new');
    await expectClean();
  });

  const busy = () => {
    const remove = fs.promises.rm.bind(fs.promises);
    return vi.spyOn(fs.promises, 'rm').mockImplementation(async (file, options) => {
      if (path.basename(String(file)).includes('.orbis-restore-')) throw Object.assign(new Error('Device or resource busy'), { code: 'EBUSY' });
      await remove(file, options);
    });
  };

  it('no longer holds an app whose restore is complete except for leftovers, and does not settle it again', async () => {
    const reconcile = vi.fn().mockResolvedValue(undefined);
    transaction = makeTransaction(reconcile);
    const failure = busy();
    await transaction.replace(urn, prepare);
    expect(await transaction.isPending(urn)).toBe(false);
    await transaction.recover(urn);
    expect(reconcile).toHaveBeenCalledOnce();

    await fs.promises.writeFile(path.join(locations.app, 'record'), 'used since');
    await expect(transaction.replace(urn, prepare)).rejects.toThrow(path.join(journalRoot(), urn));
    expect(await fs.promises.readFile(path.join(locations.app, 'record'), 'utf8')).toBe('used since');
    failure.mockRestore();
    await makeTransaction(reconcile).recover(urn);
    expect(reconcile).toHaveBeenCalledOnce();
    expect(await fs.promises.readFile(path.join(locations.app, 'record'), 'utf8')).toBe('used since');
    await expectClean();
  });

  it('does not hold an app whose journal is gone except for its directory', async () => {
    await fs.promises.mkdir(path.join(journalRoot(), urn), { recursive: true, mode: 0o700 });
    expect(await transaction.isPending(urn)).toBe(false);
    expect(await transaction.recover(urn)).toBe(false);
    await expectClean();
  });

  it('keeps the only proof of a finished restore until its own request has recorded it', async () => {
    const request = (id: string, replaced = vi.fn().mockResolvedValue(undefined)) => ({ id, replaced }) satisfies RestoreRequest;
    await transaction.replace(urn, prepare, request('one', vi.fn().mockRejectedValue(new Error('Database unavailable'))));
    expect(await transaction.isPending(urn)).toBe(false);
    expect(await transaction.pendingApps()).toEqual([urn]);
    const retried = request('one');
    expect(await makeTransaction().recover(urn, retried)).toBe(true);
    expect(retried.replaced).toHaveBeenCalledOnce();
    await expectClean();
  });

  it('never takes the restore of another request for its own', async () => {
    const failure = busy();
    await transaction.replace(urn, prepare, { id: 'one', replaced: async () => undefined });
    failure.mockRestore();
    const other = { id: 'two', replaced: vi.fn() };
    expect(await makeTransaction().recover(urn, other)).toBe(false);
    expect(other.replaced).not.toHaveBeenCalled();
    await expectClean();
  });

  it('keeps originals untouched if staged file contents cannot be synced', async () => {
    const open = fs.promises.open.bind(fs.promises);
    let failed = false;
    vi.spyOn(fs.promises, 'open').mockImplementation(async (file, flags, mode) => {
      const handle = await open(file, flags, mode);
      if (!failed && String(file).endsWith('/incoming/record')) {
        failed = true;
        vi.spyOn(handle, 'sync').mockRejectedValueOnce(new Error('Staged file sync failed'));
      }
      return handle;
    });
    await expect(transaction.replace(urn, prepare)).rejects.toThrow('Staged file sync failed');
    expect(failed).toBe(true);
    await expectFiles('old');
    await expectClean();
  });

  it('copies files that cannot be moved within one filesystem', async () => {
    const rename = fs.promises.rename.bind(fs.promises);
    vi.spyOn(fs.promises, 'rename').mockImplementation(async (source, destination) => {
      if (String(source).includes('/extracted/')) throw Object.assign(new Error('Cross-device link'), { code: 'EXDEV' });
      await rename(source, destination);
    });
    await fs.promises.chmod(path.join(sources.app, 'record'), 0o640);
    await transaction.replace(urn, prepare);
    await expectFiles('new');
    expect((await fs.promises.stat(path.join(locations.app, 'record'))).mode & 0o777).toBe(0o640);
    await expectClean();
  });

  it('rejects overlapping restore or recovery while a directory copy is active', async () => {
    let releaseCopy: () => void = () => undefined;
    let copyStarted: () => void = () => undefined;
    const started = new Promise<void>((resolve) => {
      copyStarted = resolve;
    });
    const released = new Promise<void>((resolve) => {
      releaseCopy = resolve;
    });
    const first = transaction.replace(urn, async (directory) => {
      copyStarted();
      await released;
      return prepare(directory);
    });
    try {
      await started;
      await expect(transaction.replace(urn, prepare)).rejects.toThrow('already in progress');
      await expect(transaction.recover(urn)).rejects.toThrow('already in progress');
      await expectFiles('old');
    } finally {
      releaseCopy();
      await first;
    }
    await expectFiles('new');
    await expectClean();
  });

  it('rejects a live destination symlink without touching its target', async () => {
    const outside = path.join(root, 'unrelated');
    await fs.promises.mkdir(outside);
    await fs.promises.writeFile(path.join(outside, 'record'), 'unrelated');
    await fs.promises.rename(locations['app-data'], path.join(root, 'held-original'));
    await fs.promises.symlink(outside, locations['app-data']);
    await expect(transaction.replace(urn, prepare)).rejects.toThrow('not a regular directory');
    expect(await fs.promises.readFile(path.join(outside, 'record'), 'utf8')).toBe('unrelated');
    expect(await fs.promises.readFile(path.join(root, 'held-original', 'record'), 'utf8')).toBe('old-app-data');
    expect(await transaction.pendingApps()).toEqual([]);
  });

  it('rejects a replaced recovery workspace symlink without touching unrelated files', async () => {
    await interrupt('old-app-data');
    const file = path.join(journalRoot(), urn, 'journal.json');
    const journal = JSON.parse(await fs.promises.readFile(file, 'utf8')) as { id: string };
    const workspace = path.join(path.dirname(locations['app-data']), `.demo.orbis-restore-${journal.id}`);
    await fs.promises.rename(workspace, path.join(root, 'held-workspace'));
    const outside = path.join(root, 'unrelated');
    await fs.promises.mkdir(outside);
    await fs.promises.writeFile(path.join(outside, 'record'), 'unrelated');
    await fs.promises.symlink(outside, workspace);
    await expect(makeTransaction().recover(urn)).rejects.toThrow('not a regular directory');
    expect(await fs.promises.readFile(path.join(outside, 'record'), 'utf8')).toBe('unrelated');
    expect(await fs.promises.readFile(path.join(root, 'held-workspace', 'previous', 'record'), 'utf8')).toBe('old-app-data');
    expect(await transaction.pendingApps()).toEqual([urn]);
  }, 15000);

  it('keeps the original directories and journal when rollback itself fails, then recovers on retry', async () => {
    const rename = fs.promises.rename.bind(fs.promises);
    const failure = vi.spyOn(fs.promises, 'rename').mockImplementation(async (source, destination) => {
      if ((String(source).endsWith('/incoming') && String(destination) === locations.app) || String(source).endsWith('/previous'))
        throw new Error('Storage unavailable');
      await rename(source, destination);
    });
    await expect(transaction.replace(urn, prepare)).rejects.toThrow('Restore recovery is incomplete');
    expect(await transaction.pendingApps()).toEqual([urn]);
    failure.mockRestore();
    transaction = makeTransaction();
    await transaction.recover(urn);
    await expectFiles('old');
    await expectClean();
  });

  it('rejects altered recovery paths and leaves unrelated data untouched', async () => {
    await interrupt('old-app');
    const file = path.join(journalRoot(), urn, 'journal.json');
    const journal = JSON.parse(await fs.promises.readFile(file, 'utf8'));
    journal.entries[0].target = path.join(root, 'unrelated');
    await fs.promises.writeFile(file, JSON.stringify(journal));
    await fs.promises.writeFile(path.join(root, 'unrelated'), 'untouched');
    await expect(makeTransaction().recover(urn)).rejects.toThrow('Restore locations changed');
    expect(await fs.promises.readFile(path.join(root, 'unrelated'), 'utf8')).toBe('untouched');
    expect(await transaction.pendingApps()).toEqual([urn]);
  }, 15000);

  describe('once the app itself is removed', () => {
    const removeApp = () => Promise.all(groups.map((name) => fs.promises.rm(locations[name], { recursive: true, force: true })));
    const left = async () => {
      const names = await Promise.all(groups.map((name) => fs.promises.readdir(path.dirname(locations[name]))));
      return names.flat().filter((name) => name !== 'demo');
    };

    it.each([...points, 'unreadable'])(
      'leaves nothing of a restore that was cut off at %s',
      async (boundary) => {
        await interrupt(boundary === 'unreadable' ? 'old-app' : boundary);
        if (boundary === 'unreadable') await fs.promises.writeFile(path.join(journalRoot(), urn, 'journal.json'), '{');
        transaction = makeTransaction();
        await removeApp();
        await transaction.discard(urn);
        expect([await left(), await transaction.pendingApps()]).toEqual([[], []]);
        await transaction.discard(urn);
      },
      15000,
    );

    it('keeps the last copy of the data until then, so that it can still be recovered', async () => {
      await interrupt('old-app-data');
      transaction = makeTransaction();
      await expect(fs.promises.lstat(locations['app-data'])).rejects.toMatchObject({ code: 'ENOENT' });
      await fs.promises.rm(locations['user-config'], { recursive: true });
      await expect(transaction.recover(urn)).rejects.toThrow('missing');
      await fs.promises.mkdir(locations['user-config']);
      await fs.promises.writeFile(path.join(locations['user-config'], 'record'), 'old-user-config');
      await transaction.recover(urn);
      await expectFiles('old');
    }, 15000);

    it('keeps what something still mounts, and frees the app anyway', async () => {
      await interrupt('old-app');
      const mounted = (directory: string) =>
        directory.startsWith(path.dirname(locations.app) + path.sep) ? Promise.reject(new Error('Still mounted')) : Promise.resolve();
      transaction = new RestoreTransaction(
        filesystem,
        { warn: vi.fn() } as unknown as LoggerService,
        journalRoot,
        () => locations,
        undefined,
        mounted,
      );
      await removeApp();
      await transaction.discard(urn);
      expect(await left()).toEqual([expect.stringMatching(/^\.demo\.orbis-restore-/)]);
      expect(await transaction.isPending(urn)).toBe(false);
    }, 15000);

    it('touches nothing that only looks alike', async () => {
      await interrupt('old-app');
      const id = '00000000-0000-4000-8000-000000000001';
      const others = [`.demo2.orbis-restore-${id}`, `.my.demo.orbis-restore-${id}`, '.demo.orbis-restore-mine', `demo.orbis-restore-${id}`];
      for (const name of others) await fs.promises.mkdir(path.join(path.dirname(locations.app), name));
      const linked = path.join(path.dirname(locations.app), `.demo.orbis-restore-${id}`);
      await fs.promises.symlink(sources.app, linked);
      transaction = makeTransaction();
      await removeApp();
      await transaction.discard(urn);
      expect((await left()).sort()).toEqual([...others, path.basename(linked)].sort());
      expect(await fs.promises.readFile(path.join(sources.app, 'record'), 'utf8')).toBe('new-app');
    }, 15000);
  });
});
