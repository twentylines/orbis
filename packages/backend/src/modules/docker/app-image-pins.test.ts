import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  discardAppImagePinUpdate,
  appUpdateStorage,
  requireAppImagePinUpdate,
  requireStagedAppUpdateActivation,
  appImagePinSourceSha256,
  readAppImagePins,
  readStagedAppUpdate,
  removeAppImagePins,
  writeAppImagePins,
} from './app-image-pins';
import { AppUpdateStage, type AppUpdateContext } from './app-update-stage';

const source = { appUrn: 'app:test', project: 'app_test', sourceSha256: 'a'.repeat(64) };
const image = `sha256:${'9'.repeat(64)}`;
const input = { version: 1 as const, pointId: '12345678-1234-4123-8123-123456789abc', sourceSha256: source.sourceSha256, services: { web: image } };
let root: string;
let directory: string;
beforeEach(async () => {
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'app-image-pins-')));
  directory = path.join(root, 'pins');
});
afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

const pendingUpdates = async () => (await fs.readdir(directory).catch(() => [])).filter((name) => name.endsWith('.update.json'));

describe('retained app image pins', () => {
  it('never creates directories on an ordinary missing-pin read', async () => {
    expect(await readAppImagePins(directory, source)).toBeNull();
    await expect(fs.stat(directory)).rejects.toMatchObject({ code: 'ENOENT' });
  });
  it('atomically persists one private Compose overlay with bound metadata and immutable images', async () => {
    const saved = await writeAppImagePins(directory, source, input);
    expect((await fs.stat(directory)).mode & 0o777).toBe(0o700);
    expect((await fs.stat(saved.path)).mode & 0o777).toBe(0o600);
    expect(await fs.readdir(directory)).toEqual([path.basename(saved.path)]);
    expect(JSON.parse(await fs.readFile(saved.path, 'utf8')).services).toEqual({ web: { image, pull_policy: 'never' } });
    expect((await readAppImagePins(directory, source))?.pins).toEqual({ ...input, ...source });
    await writeAppImagePins(directory, source, { ...input, services: { web: `sha256:${'b'.repeat(64)}` } });
    expect((await readAppImagePins(directory, source))?.pins.services.web).toBe(`sha256:${'b'.repeat(64)}`);
  });
  it('rejects changed source, unknown fields, mutable refs, unsafe services and app selectors', async () => {
    const saved = await writeAppImagePins(directory, source, input);
    await expect(readAppImagePins(directory, { ...source, sourceSha256: 'b'.repeat(64) })).rejects.toThrow();
    for (const bad of [
      { ...input, services: { web: 'nginx:latest' } },
      { ...input, services: { '../web': image } },
      { ...input, extra: true },
    ])
      await expect(writeAppImagePins(directory, source, bad as never)).rejects.toThrow();
    await expect(writeAppImagePins(directory, { ...source, appUrn: '../app:test' }, input)).rejects.toThrow();
    const record = JSON.parse(await fs.readFile(saved.path, 'utf8'));
    record['x-orbis-image-pin'].services = {};
    await fs.writeFile(saved.path, JSON.stringify(record));
    await expect(readAppImagePins(directory, source)).rejects.toThrow();
  });
  it('rejects symlink ancestors, symlink overlays, hard links and public permissions', async () => {
    const target = path.join(root, 'target');
    await fs.mkdir(target, { mode: 0o700 });
    await fs.symlink(target, directory);
    await expect(writeAppImagePins(directory, source, input)).rejects.toThrow();
    await fs.unlink(directory);
    const saved = await writeAppImagePins(directory, source, input);
    const file = path.join(root, 'copy');
    await fs.rename(saved.path, file);
    await fs.symlink(file, saved.path);
    await expect(readAppImagePins(directory, source)).rejects.toThrow();
    await fs.unlink(saved.path);
    await fs.link(file, saved.path);
    await expect(readAppImagePins(directory, source)).rejects.toThrow();
    await fs.unlink(file);
    await fs.chmod(saved.path, 0o644);
    await expect(readAppImagePins(directory, source)).rejects.toThrow();
  });
  it('bounds service inventories and rejects oversized stored overlays before parsing', async () => {
    const services = Object.fromEntries(Array.from({ length: 257 }, (_, index) => [`service${index}`, image]));
    await expect(writeAppImagePins(directory, source, { ...input, services })).rejects.toThrow();
    const saved = await writeAppImagePins(directory, source, input);
    await fs.writeFile(saved.path, ' '.repeat(128 * 1024 + 1));
    await expect(readAppImagePins(directory, source)).rejects.toThrow();
  });
  it('retires only the selected app overlay and leaves sibling app pins intact', async () => {
    await writeAppImagePins(directory, source, input);
    const other = { ...source, appUrn: 'other:test', project: 'other_test' };
    await writeAppImagePins(directory, other, input);
    await removeAppImagePins(directory, source.appUrn);
    expect(await readAppImagePins(directory, source)).toBeNull();
    expect((await readAppImagePins(directory, other))?.pins.appUrn).toBe(other.appUrn);
  });
  it('binds both source content and enabled user overrides with stable object ordering', () => {
    const first = appImagePinSourceSha256({ services: { web: { image: 'a', port: 80 } } }, 'services: {}');
    expect(appImagePinSourceSha256({ services: { web: { port: 80, image: 'a' } } }, 'services: {}')).toBe(first);
    expect(appImagePinSourceSha256({ services: { web: { image: 'b', port: 80 } } }, 'services: {}')).not.toBe(first);
    expect(appImagePinSourceSha256({ services: { web: { image: 'a', port: 80 } } }, null)).not.toBe(first);
  });
});

describe('retained update metadata barrier', () => {
  const requestId = '00000000-0000-4000-8000-000000000001';
  const stages: AppUpdateStage[] = [];
  afterEach(async () => {
    for (const stage of stages.splice(0)) await stage.close();
  });

  const fixture = async (name = 'installed') => {
    const metadata = path.join(root, name);
    const data = path.join(root, `${name}-data`);
    const env = path.join(data, 'app.env');
    await fs.mkdir(metadata, { mode: 0o750 });
    await fs.mkdir(data, { mode: 0o700 });
    await fs.writeFile(path.join(metadata, 'source.json'), 'old-source', { mode: 0o640 });
    await fs.writeFile(env, 'OLD_SETTING=kept', { mode: 0o600 });
    await fs.writeFile(path.join(data, 'accepted-write'), 'original-data');
    return { metadata, data, env };
  };

  const binding = { activationSha256: '6'.repeat(64), imageIds: { demo: `sha256:${'4'.repeat(64)}` } };
  const context: AppUpdateContext = {
    appId: 1,
    appCreatedAt: 1,
    fromVersion: 1,
    toVersion: 2,
    requestInputSha256: '7'.repeat(64),
    authoritySha256: '8'.repeat(64),
    previousLedger: { baselined: false, migrationIds: [] },
    targetMigrationIds: [],
    updateStatus: 'running',
    originalContainers: [{ id: '9'.repeat(64), imageId: image, service: 'demo', running: true, paused: false, restarting: false }],
  };
  const begin = async (f: { metadata: string; env: string }, appUrn = source.appUrn) => {
    const stage = await AppUpdateStage.create({ directory, appUrn, metadata: f.metadata, env: f.env, requestId });
    stages.push(stage);
    return stage;
  };

  const staged = async ({ pulled = true, prepare }: { pulled?: boolean; prepare?: (metadata: string) => Promise<void> } = {}) => {
    const f = await fixture();
    await prepare?.(f.metadata);
    const original = await fs.stat(f.metadata);
    const transaction = await begin(f);
    await fs.mkdir(transaction.targetDirectory, { mode: 0o750 });
    await fs.writeFile(path.join(transaction.targetDirectory, 'source.json'), 'new-source', { mode: 0o640 });
    await transaction.stageTarget('services: {}', 'NEW_SETTING=fixture');
    if (pulled) {
      await transaction.recordPulledImages(binding);
      await transaction.recordContext(context);
    }
    const expectOriginal = async () => {
      expect((await fs.stat(f.metadata)).ino).toBe(original.ino);
      expect((await fs.stat(path.join(f.metadata, 'source.json'))).mode & 0o777).toBe(0o640);
      expect(await fs.readFile(path.join(f.metadata, 'source.json'), 'utf8')).toBe('old-source');
      expect(await fs.readFile(f.env, 'utf8')).toBe('OLD_SETTING=kept');
      expect(await fs.readFile(path.join(f.data, 'accepted-write'), 'utf8')).toBe('original-data');
    };
    return { ...f, transaction, expectOriginal };
  };

  it('releases the verified reset target without touching another app, live data or pins', async () => {
    const f = await staged();
    const sibling = await begin(await fixture('sibling'), 'other:test');
    await writeAppImagePins(directory, source, input);
    await expect(requireAppImagePinUpdate(directory, source.appUrn)).rejects.toThrow();
    await discardAppImagePinUpdate(directory, source.appUrn, f.metadata, f.env);
    await expect(requireAppImagePinUpdate(directory, source.appUrn)).resolves.toBeNull();
    await expect(fs.stat(f.transaction.targetDirectory)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await requireAppImagePinUpdate(directory, 'other:test', sibling.id)).toBeTruthy();
    expect(await readAppImagePins(directory, source)).toBeTruthy();
    await f.expectOriginal();
  });

  it('blocks on an update left by an older version until a reset releases it', async () => {
    const f = await fixture();
    const id = '12345678-1234-4123-8123-123456789abc';
    const staging = path.join(directory, `update-${id}`);
    const guard = { version: 1, appUrn: source.appUrn, id, phase: 'switching' };
    await fs.mkdir(staging, { recursive: true, mode: 0o700 });
    await fs.chmod(directory, 0o700);
    await fs.writeFile(path.join(staging, 'journal.json'), JSON.stringify({ ...guard, metadata: f.metadata, env: f.env }), { mode: 0o600 });
    await fs.writeFile(appUpdateStorage.updatePath(directory, source.appUrn), JSON.stringify(guard), { mode: 0o600 });
    await expect(requireAppImagePinUpdate(directory, source.appUrn)).rejects.toThrow('explicit recovery');
    await expect(begin(f)).rejects.toThrow('needs recovery');
    await expect(discardAppImagePinUpdate(directory, source.appUrn, f.metadata, `${f.env}-other`)).rejects.toThrow('explicit recovery');
    await discardAppImagePinUpdate(directory, source.appUrn, f.metadata, f.env);
    expect(await fs.readdir(directory)).toEqual([]);
    expect(await fs.readFile(path.join(f.metadata, 'source.json'), 'utf8')).toBe('old-source');
  });

  it('releases a removed app even when an earlier attempt already took part of its update away', async () => {
    const f = await staged();
    await fs.unlink(path.join(directory, `update-${f.transaction.id}`, 'journal.json'));
    await expect(discardAppImagePinUpdate(directory, source.appUrn, f.metadata, f.env)).rejects.toThrow();
    await discardAppImagePinUpdate(directory, source.appUrn, f.metadata, null);
    await expect(requireAppImagePinUpdate(directory, source.appUrn)).resolves.toBeNull();
    await expect(fs.stat(f.transaction.targetDirectory)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await fs.readdir(directory)).toEqual([]);
    await f.expectOriginal();
  });

  it('preserves malformed guards and staging that cannot be bound to this reset target', async () => {
    const f = await staged();
    const guard = appUpdateStorage.updatePath(directory, source.appUrn);
    const discard = () => discardAppImagePinUpdate(directory, source.appUrn, f.metadata, f.env);
    const journal = path.join(directory, `update-${f.transaction.id}`, 'journal.json');
    const data = JSON.parse(await fs.readFile(journal, 'utf8'));
    await fs.writeFile(journal, JSON.stringify({ ...data, appUrn: 'other:test' }));
    await expect(discard()).rejects.toThrow();
    await fs.writeFile(guard, '{');
    await expect(discard()).rejects.toThrow();
    expect(await fs.readFile(guard, 'utf8')).toBe('{');
    expect(await fs.stat(f.transaction.targetDirectory)).toBeTruthy();
  });

  it('gates publication on durable evidence of immutable image IDs', async () => {
    const f = await staged({ pulled: false });
    const files = await readStagedAppUpdate(directory, source.appUrn, f.transaction.id);
    expect((await fs.stat(files.env)).mode & 0o777).toBe(0o600);
    await f.expectOriginal();
    await expect(f.transaction.publishTarget()).rejects.toThrow('needs recovery');
    await expect(f.transaction.recordPulledImages({ ...binding, imageIds: { demo: 'fixture:latest' } })).rejects.toThrow('needs recovery');
    await f.transaction.recordPulledImages(binding);
    await f.transaction.recordContext(context);
    const journal = path.join(files.staging, 'journal.json');
    expect((await fs.stat(journal)).mode & 0o777).toBe(0o600);
    expect(JSON.parse(await fs.readFile(journal, 'utf8')).pulledImages).toEqual(binding);
    await f.transaction.publishTarget();
    await f.transaction.activationAttempted();
    const altered = { ...binding, activationSha256: '7'.repeat(64) };
    await expect(requireStagedAppUpdateActivation(directory, source.appUrn, f.transaction.id, altered)).rejects.toThrow('explicit recovery');
    await expect(requireStagedAppUpdateActivation(directory, source.appUrn, f.transaction.id, binding)).resolves.toBeUndefined();
  });

  it('can restore the exact original directory and environment after promotion and before activation', async () => {
    const f = await staged();
    await f.transaction.publishTarget();
    expect(await fs.readFile(path.join(f.metadata, 'source.json'), 'utf8')).toBe('new-source');
    expect(await fs.readFile(f.env, 'utf8')).toBe('NEW_SETTING=fixture');
    await f.transaction.restoreMetadata();
    await f.expectOriginal();
  });

  it.each(['target', 'environment'])('restores the inode and old bytes after a partial %s promotion failure', async (failure) => {
    const f = await staged();
    const rename = fs.rename.bind(fs);
    const fault = vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
      if ((failure === 'target' && from === f.transaction.targetDirectory) || (failure === 'environment' && to === f.env))
        throw new Error('Synthetic rename failure');
      return rename(from, to);
    });
    try {
      await expect(f.transaction.publishTarget()).rejects.toThrow('needs recovery');
    } finally {
      fault.mockRestore();
    }
    await expect(requireAppImagePinUpdate(directory, source.appUrn)).rejects.toThrow('explicit recovery');
    await f.transaction.restoreMetadata();
    await f.expectOriginal();
    expect(await pendingUpdates()).toEqual([]);
  });

  it('rejects substituting an equivalent-looking staged directory', async () => {
    const f = await staged();
    const target = f.transaction.targetDirectory;
    await fs.rename(target, `${target}-previous`);
    await fs.cp(`${target}-previous`, target, { recursive: true });
    await expect(readStagedAppUpdate(directory, source.appUrn, f.transaction.id)).rejects.toThrow('explicit recovery');
    await expect(f.transaction.publishTarget()).rejects.toThrow('needs recovery');
    await f.expectOriginal();
  });

  it('seals and restores portable package links without following them', async () => {
    const f = await staged({
      prepare: async (metadata) => {
        await fs.writeFile(path.join(metadata, 'logo.jpg'), 'old-image', { mode: 0o640 });
        await fs.symlink('logo.jpg', path.join(metadata, 'image.jpg'));
      },
    });
    await f.transaction.publishTarget();
    await f.transaction.restoreMetadata();
    expect(await fs.readlink(path.join(f.metadata, 'image.jpg'))).toBe('logo.jpg');
    expect(await fs.readFile(path.join(f.metadata, 'image.jpg'), 'utf8')).toBe('old-image');
  });

  it('durably blocks ordinary operations after activation and preserves any accepted new writes', async () => {
    const f = await staged();
    await f.transaction.publishTarget();
    await f.transaction.activationAttempted();
    await fs.writeFile(path.join(f.data, 'accepted-write'), 'accepted-new-data');
    await expect(f.transaction.restoreMetadata()).rejects.toThrow('needs recovery');
    await expect(requireAppImagePinUpdate(directory, source.appUrn)).rejects.toThrow('explicit recovery');
    expect(await pendingUpdates()).toHaveLength(1);
    expect(await fs.readFile(path.join(f.metadata, 'source.json'), 'utf8')).toBe('new-source');
    expect(await fs.readFile(f.env, 'utf8')).toBe('NEW_SETTING=fixture');
    expect(await fs.readFile(path.join(f.data, 'accepted-write'), 'utf8')).toBe('accepted-new-data');
    expect((await requireAppImagePinUpdate(directory, source.appUrn, f.transaction.id))?.phase).toBe('activation-attempted');
    await expect(requireAppImagePinUpdate(directory, 'other:test')).resolves.toBeNull();
  });

  it('cleans only owned partial staging when unsafe metadata fails before the mutation guard', async () => {
    const f = await fixture();
    await fs.symlink(path.join(f.data, 'accepted-write'), path.join(f.metadata, 'untrusted-link'));
    await expect(begin(f)).rejects.toThrow('needs recovery');
    expect(await fs.readdir(directory)).toEqual([]);
    expect((await fs.readdir(root)).sort()).toEqual(['installed', 'installed-data', 'pins']);
    expect(await fs.readFile(path.join(f.data, 'accepted-write'), 'utf8')).toBe('original-data');
  });

  it('retains recovery evidence if published metadata changed rather than overwriting it', async () => {
    const f = await staged();
    await f.transaction.publishTarget();
    await fs.writeFile(path.join(f.metadata, 'source.json'), 'accepted-metadata-edit');
    await expect(f.transaction.restoreMetadata()).rejects.toThrow('needs recovery');
    expect(await fs.readFile(path.join(f.metadata, 'source.json'), 'utf8')).toBe('accepted-metadata-edit');
    await expect(requireAppImagePinUpdate(directory, source.appUrn)).rejects.toThrow('explicit recovery');
  });
});
