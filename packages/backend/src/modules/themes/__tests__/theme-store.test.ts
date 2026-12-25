import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { ConfigurationService } from '@/core/config/configuration.service';
import type { LoggerService } from '@/core/logger/logger.service';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type Current, ThemeStoreService } from '../theme-store.service';
import { folder } from './theme-package.fixture';

vi.unmock('node:fs');
vi.unmock('node:fs/promises');

let dataDir: string;
const logger = { error: vi.fn(), warn: vi.fn() } as unknown as LoggerService;
const start = () => new ThemeStoreService({ get: () => ({ dataDir }) } as unknown as ConfigurationService, logger);
const themes = (...names: string[]) => path.join(dataDir, 'state', 'themes', ...names);
const list = async (store: ThemeStoreService) => (await store.installed()).themes.map(({ id, version }) => `${id} ${version}`);
const lookOf = async (store: ThemeStoreService, { look }: Current) => {
  const [, digest = '', name = ''] = /files\/([a-f0-9]{64})\/(.+)$/.exec(look?.url ?? '') ?? [];
  const found = await store.file(digest, name, true);
  return { digest, look: JSON.parse(found?.bytes.toString() ?? 'null') };
};

beforeEach(async () => {
  dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'orbis-themes-'));
  await fs.mkdir(path.join(dataDir, 'state'));
});
afterEach(async () => {
  vi.restoreAllMocks();
  await fs.rm(dataDir, { recursive: true, force: true });
});

describe('installed themes', () => {
  it('stay with their choices after a restart, and answer what the checker made of them', async () => {
    const store = start();
    expect(await store.current(7)).toEqual({ theme: null, mode: null, scheme: null, look: null });
    await store.install(folder(), 'file');
    await store.choose(7, { theme: 'hills', mode: 'dark' });
    await store.choose('sign-in', { theme: 'hills' });

    const after = start();
    const current = await after.current(7);
    expect(current).toMatchObject({
      theme: 'hills',
      mode: 'dark',
      scheme: null,
      look: { id: 'hills', name: 'Theme hills', version: '1.0.0', api: 1 },
    });
    expect(await after.current(8)).toMatchObject({ theme: null, look: null });
    const { digest, look } = await lookOf(after, current);
    expect(look.css).toContain('orbis-asset:assets/hills.png');
    expect(look.assets).toEqual({ 'assets/hills.png': `/api/themes/files/${digest}/assets/hills.png` });
    expect(await after.file(digest, 'assets/hills.png', true)).toEqual({ bytes: folder().get('assets/hills.png'), type: 'image/png' });
    for (const name of ['theme.json', 'theme.css', 'files.json', '../installed.json', 'assets/../theme.json', 'assets/none.png'])
      expect(await after.file(digest, name, true)).toBeNull();
    for (const file of ['installed.json', 'sign-in.json', 'accounts/7.json', `packs/${digest}.orbis`])
      expect((await fs.stat(themes(file))).mode & 0o777).toBe(0o600);
  });

  it('updates without changing who uses it, and forgets the old files', async () => {
    const store = start();
    await store.install(folder(), 'file');
    await store.choose(7, { theme: 'hills' });
    await store.install(folder('hills', '1.1.0'), 'file');
    expect((await store.current(7)).look?.version).toBe('1.1.0');
    expect(await fs.readdir(themes('packs'))).toHaveLength(1);
  });

  it('returns everybody to the Orbis look when their theme is removed, also when it comes back', async () => {
    const store = start();
    await store.install(folder('hills'), 'file');
    await store.install(folder('lake'), 'file');
    await store.choose(7, { theme: 'hills', mode: 'dark' });
    await store.choose(8, { theme: 'lake' });
    await store.choose('sign-in', { theme: 'hills' });
    await store.remove('hills');
    for (const who of [7, 'sign-in'] as const) expect(await store.current(who)).toEqual({ theme: null, mode: null, scheme: null, look: null });
    expect((await store.current(8)).look?.id).toBe('lake');
    await store.install(folder('hills'), 'file');
    expect((await store.current(7)).look).toBeNull();
    await expect(store.remove('gone')).rejects.toThrow('This theme is not installed.');
  });

  it('switches a withdrawn theme off, says why, and brings it back', async () => {
    const store = start();
    await store.install(folder(), 'file');
    await store.choose(7, { theme: 'hills' });
    await store.withdraw('hills', 'It hides a button.');
    expect(await store.current(7)).toMatchObject({
      theme: 'hills',
      look: null,
      problem: { name: 'Theme hills', reason: 'It was withdrawn: It hides a button.' },
    });
    await expect(store.choose(8, { theme: 'hills' })).rejects.toThrow('Theme hills cannot be used. It was withdrawn: It hides a button.');
    await store.withdraw('hills', null);
    expect((await store.current(7)).look?.id).toBe('hills');
  });

  it('refuses what the checker refuses, a widget, and more than a server can hold', async () => {
    const store = start();
    await expect(store.install(folder('hills', '1.0.0', { 'theme.css': '@import "https://example.com/a.css";' }), 'file')).rejects.toThrow(
      '@import is not allowed.',
    );
    await expect(store.install(folder('hills', '1.0.0', { 'assets/run.js': 'alert(1)' }), 'file')).rejects.toMatchObject({ status: 422 });
    const widget = new Map([['widget.json', Buffer.from('{ "api": 1, "id": "w", "name": "W", "version": "1.0.0", "sizes": ["small"] }')]]);
    await expect(store.install(widget, 'file')).rejects.toThrow('This is a widget.');
    expect(await list(store)).toEqual([]);
    for (let at = 0; at < 24; at++) await store.install(folder(`theme-${at}`), 'file');
    await expect(store.install(folder('one-more'), 'file')).rejects.toThrow('This server already has 24 themes.');
    await store.install(folder('theme-3', '2.0.0'), 'file');
  }, 60_000);

  it('refuses choices that are not there', async () => {
    const store = start();
    await store.install(folder(), 'file');
    await expect(store.choose(7, { theme: 'none' })).rejects.toThrow('This theme cannot be used. It is not installed.');
    await expect(store.choose(7, { theme: '../../x' })).rejects.toThrow('Choose one of the installed themes.');
    await expect(store.choose(7, { theme: 'hills', script: 'x' })).rejects.toThrow('Choose one of the installed themes.');
    await expect(store.choose(7, { theme: 'hills', scheme: 'sage' })).rejects.toThrow('no colour scheme with this name');
    await expect(store.choose(7, { theme: null, scheme: 'sage' })).rejects.toThrow('Only a theme has colour schemes.');
  });
});

describe('damaged files', () => {
  it('falls back to the Orbis look for a damaged package, and installing it again repairs it', async () => {
    const store = start();
    await store.install(folder(), 'file');
    await store.choose(7, { theme: 'hills' });
    const [name = ''] = await fs.readdir(themes('packs'));
    const bytes = await fs.readFile(themes('packs', name));
    bytes.writeUInt8((bytes[bytes.length >> 1] ?? 0) ^ 1, bytes.length >> 1);
    await fs.writeFile(themes('packs', name), bytes);
    const after = start();
    expect(await after.current(7)).toMatchObject({ look: null, problem: { name: 'Theme hills', reason: /damaged/ } });
    await after.install(folder(), 'file');
    expect((await after.current(7)).look?.id).toBe('hills');
  });

  it('never follows a link in place of a package or a choice', async () => {
    const store = start();
    await store.install(folder(), 'file');
    await store.choose(7, { theme: 'hills' });
    const [name = ''] = await fs.readdir(themes('packs'));
    await fs.rename(themes('packs', name), path.join(dataDir, 'elsewhere'));
    await fs.symlink(path.join(dataDir, 'elsewhere'), themes('packs', name));
    expect((await start().current(7)).look).toBeNull();
  });

  it('repairs a damaged list without forgetting where themes came from and what was withdrawn', async () => {
    const store = start();
    await store.install(folder('hills'), 'catalogue');
    await store.install(folder('lake', '2.0.0'), 'file');
    await store.choose(7, { theme: 'lake' });
    await store.withdraw('hills', 'It hides a button.');
    const { themes: before } = await store.installed();
    await fs.writeFile(themes('installed.json'), '{"version":');
    const after = start();
    expect((await after.current(7)).look).toBeNull();
    await after.onApplicationBootstrap();
    expect((await list(after)).sort()).toEqual(['hills 1.0.0', 'lake 2.0.0']);
    expect((await after.current(7)).look?.version).toBe('2.0.0');
    expect((await after.installed()).themes).toEqual(before);
  });

  it('uses no theme before an operator allows it when both copies of the list are lost', async () => {
    const store = start();
    await store.install(folder('hills'), 'file');
    await store.choose(7, { theme: 'hills' });
    for (const name of ['installed.json', 'installed.saved.json']) await fs.writeFile(themes(name), 'damaged');
    const after = start();
    await after.onApplicationBootstrap();
    expect(await after.current(7)).toMatchObject({
      theme: 'hills',
      look: null,
      problem: { reason: expect.stringContaining('Allow this theme again') },
    });
    await after.withdraw('hills', null);
    expect((await after.current(7)).look?.id).toBe('hills');
  });

  it('keeps the working version when the new package cannot be read back', async () => {
    const store = start();
    await store.install(folder('hills'), 'file');
    await store.choose(7, { theme: 'hills' });
    vi.spyOn(store, 'readPackageFile').mockRejectedValueOnce(new Error('The disk lies.'));
    await expect(store.install(folder('hills', '2.0.0'), 'file')).rejects.toThrow('could not be stored correctly. Nothing was changed.');
    expect((await start().current(7)).look?.version).toBe('1.0.0');
  });
});
