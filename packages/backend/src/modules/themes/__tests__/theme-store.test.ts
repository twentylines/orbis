import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { ConfigurationService } from '@/core/config/configuration.service';
import type { LoggerService } from '@/core/logger/logger.service';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type Current, ThemeStoreService } from '../theme-store.service';
import { folder, replacing } from './theme-package.fixture';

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
    for (const file of ['installed.json', 'accounts/7.json', `packs/${digest}.orbis`]) expect((await fs.stat(themes(file))).mode & 0o777).toBe(0o600);
  });

  it('know whether their desktop has a bin and widgets', async () => {
    const store = start();
    const shell = (inside: string) =>
      `<part name="desktop.icons">${inside}</part><slot name="windows"/><part name="taskbar"><part name="taskbar.start">Start</part><repeat items="windows"><part name="taskbar.task">{title}</part></repeat><slot name="tray"/></part>`;
    expect(await store.desktopOf(7)).toEqual({ bin: false, widgets: false });
    await store.install(folder('hills', '1.0.0', { 'templates/shell.html': `<slot name="widgets"/>${shell('')}` }), 'file');
    await store.choose(7, { theme: 'hills', mode: null });
    expect(await store.desktopOf(7)).toEqual({ bin: false, widgets: true });
    await store.install(
      folder('dunes', '1.0.0', { 'templates/shell.html': shell('<part name="desktop.icon" action="open-page" target="bin">Bin</part>') }),
      'file',
    );
    await store.choose(7, { theme: 'dunes', mode: null });
    expect(await store.desktopOf(7)).toEqual({ bin: true, widgets: false });
  });

  it('does not let the store replace a copy that was installed from a file', async () => {
    const store = start();
    await store.install(folder('hills'), 'file');
    await expect(store.install(folder('hills', '2.0.0'), 'catalogue')).rejects.toThrow('Your own copy of Theme hills is installed here.');
    await store.remove('hills');
    await store.install(folder('hills', '2.0.0'), 'catalogue');
    expect(await list(store)).toEqual(['hills 2.0.0']);
  });

  it('updates without changing who uses it, and forgets the old files', async () => {
    const store = start();
    await store.install(folder(), 'file');
    await store.choose(7, { theme: 'hills' });
    await store.install(folder('hills', '1.1.0'), 'file', await replacing(store));
    expect((await store.current(7)).look?.version).toBe('1.1.0');
    expect(await fs.readdir(themes('packs'))).toHaveLength(1);
  });

  it('returns everybody to the Orbis look when their theme is removed, also when it comes back', async () => {
    const store = start();
    await store.install(folder('hills'), 'file');
    await store.install(folder('lake'), 'file');
    await store.choose(7, { theme: 'hills', mode: 'dark' });
    await store.choose(8, { theme: 'lake' });
    await store.choose(9, { theme: 'hills' });
    await store.remove('hills');
    for (const who of [7, 9]) expect(await store.current(who)).toEqual({ theme: null, mode: null, scheme: null, look: null });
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
    await expect(store.install(folder('catalogue'), 'file')).rejects.toThrow('Orbis uses the id "catalogue" itself. Choose another id.');
    expect(await list(store)).toEqual([]);
    for (let at = 0; at < 24; at++) await store.install(folder(`theme-${at}`), 'file');
    await expect(store.install(folder('one-more'), 'file')).rejects.toThrow('This server already has 24 themes.');
    await store.install(folder('theme-3', '2.0.0'), 'file', await replacing(store, 'theme-3'));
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
    await after.install(folder(), 'file', await replacing(after));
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

  it.each(['damaged', 'missing'])('makes a %s list again without forgetting where themes came from and what was withdrawn', async (how) => {
    const store = start();
    await store.install(folder('hills'), 'catalogue');
    await store.install(folder('lake', '2.0.0'), 'file');
    await store.install(folder('sea'), 'catalogue');
    await store.choose(7, { theme: 'lake' });
    await store.withdraw('hills', 'It hides a button.');
    await store.heed({ key: 'k', issue: 1, withdrawn: [{ id: 'sea', reason: 'Harmful.' }] });
    const before = (await store.installed()).themes.map(({ id, source, withdrawn }) => ({ id, source, withdrawn }));
    if (how === 'missing') await fs.rm(themes('installed.json'));
    else await fs.writeFile(themes('installed.json'), '{"version":');
    const after = start();
    const known = await after.installed();
    expect(known.state).toBe('repaired');
    expect(known.themes.map(({ id, source, withdrawn }) => ({ id, source, withdrawn }))).toEqual(before);
    expect(before.map(({ withdrawn }) => withdrawn?.reason)).toEqual(['It hides a button.', undefined, 'Harmful.']);
    expect((await after.current(7)).look?.version).toBe('2.0.0');
    await after.install(folder('extra'), 'file');
    expect(await list(after)).toEqual(['extra 1.0.0', 'hills 1.0.0', 'lake 2.0.0', 'sea 1.0.0']);
    expect((await after.installed()).state).toBe('healthy');
  });

  it.each(['damaged', 'missing'])(
    'uses, changes and deletes nothing while the record of withdrawals is %s, until an operator repairs it',
    async (how) => {
      const store = start();
      await store.install(folder('hills'), 'file');
      await store.withdraw('hills', 'It hides a button.');
      await store.install(folder('lake'), 'file');
      await store.choose(7, { theme: 'lake' });
      if (how === 'missing') await fs.rm(themes('withdrawals.json'));
      else await fs.writeFile(themes('withdrawals.json'), 'damaged');
      const files = async () => (await fs.readdir(themes(), { recursive: true })).sort();
      const before = await files();
      const after = start();
      await after.onApplicationBootstrap();
      expect(await after.installed()).toMatchObject({ state: 'unknown', themes: [] });
      expect(await after.current(7)).toMatchObject({
        theme: 'lake',
        look: null,
        problem: { reason: expect.stringContaining('an operator can repair') },
      });
      for (const change of [
        () => after.install(folder('extra'), 'file'),
        () => after.remove('lake'),
        () => after.withdraw('lake', null),
        () => after.heed({ key: 'k', issue: 1, withdrawn: [] }),
      ])
        await expect(change()).rejects.toThrow('changes nothing');
      expect(await files()).toEqual(before);

      expect((await after.repair()).state).toBe('repaired');
      expect((await after.installed()).themes.map(({ id, withdrawn }) => [id, withdrawn?.reason])).toEqual([
        ['hills', expect.stringContaining('Allow this theme again')],
        ['lake', expect.stringContaining('Allow this theme again')],
      ]);
      await after.withdraw('lake', null);
      expect((await after.current(7)).look?.id).toBe('lake');
    },
  );

  it('stays careful with themes that were removed before the record of withdrawals was lost', async () => {
    const store = start();
    await store.install(folder('hills'), 'file');
    await store.withdraw('hills', 'It hides a button.');
    await store.remove('hills');
    await store.install(folder('lake'), 'file');
    await fs.writeFile(themes('withdrawals.json'), 'damaged');
    const after = start();
    await after.repair();
    expect(await after.install(folder('hills'), 'file')).toMatchObject({ withdrawn: expect.stringContaining('Allow this theme again') });
    await after.withdraw('hills', null);
    await after.install(folder('hills', '2.0.0'), 'file', await replacing(after));
    expect((await after.choose(7, { theme: 'hills' })).look?.version).toBe('2.0.0');
  });

  it('does not use a package that is not what the list says', async () => {
    const store = start();
    await store.install(folder('hills'), 'catalogue');
    await store.choose(7, { theme: 'hills' });
    await store.heed({ key: 'k', issue: 1, withdrawn: [{ id: 'hills', versions: ['1.0.0'], reason: 'Harmful.' }] });
    const list = await fs.readFile(themes('installed.json'), 'utf8');
    await fs.writeFile(themes('installed.json'), list.replace('"version":"1.0.0"', '"version":"1.0.1"'));
    expect(await start().current(7)).toMatchObject({ look: null, problem: { reason: /damaged/ } });
  });

  it('puts a package that cannot be read aside instead of deleting it', async () => {
    const store = start();
    await store.install(folder('hills'), 'file');
    const [name = ''] = await fs.readdir(themes('packs'));
    await fs.appendFile(themes('packs', name), 'x');
    await fs.rm(themes('installed.json'));
    const after = start();
    await after.install(folder('lake'), 'file');
    await after.install(folder('sea'), 'file');
    expect(await fs.readdir(themes('packs'))).toContain(`${name}.aside`);
  });

  it('keeps a withdrawal through removing, installing again and updating', async () => {
    const store = start();
    await store.install(folder('hills'), 'file');
    await store.withdraw('hills', 'It hides a button.');
    await store.remove('hills');
    expect(await store.install(folder('hills', '2.0.0'), 'file', await replacing(store))).toMatchObject({ withdrawn: 'It hides a button.' });
    await expect(store.choose(7, { theme: 'hills' })).rejects.toThrow('It was withdrawn: It hides a button.');
    await store.withdraw('hills', null);
    expect((await store.choose(7, { theme: 'hills' })).look?.version).toBe('2.0.0');
  });

  it('keeps the working version when the new package cannot be read back', async () => {
    const store = start();
    await store.install(folder('hills'), 'file');
    await store.choose(7, { theme: 'hills' });
    vi.spyOn(store, 'readPackageFile').mockRejectedValueOnce(new Error('The disk lies.'));
    await expect(store.install(folder('hills', '2.0.0'), 'file', await replacing(store))).rejects.toThrow(
      'could not be stored correctly. Nothing was changed.',
    );
    expect((await start().current(7)).look?.version).toBe('1.0.0');
  });

  it('takes no memory for a theme that nobody asks for', async () => {
    const store = start();
    await store.install(folder('hills'), 'file');
    await store.choose(7, { theme: 'hills' });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const read = vi.spyOn(store, 'readPackageFile');
      await store.current(7);
      vi.advanceTimersByTime(50 * 60_000);
      await store.current(7);
      vi.advanceTimersByTime(50 * 60_000);
      await store.current(7);
      expect(read).not.toHaveBeenCalled();
      vi.advanceTimersByTime(61 * 60_000);
      expect((await store.current(7)).look?.id).toBe('hills');
      expect(read).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
