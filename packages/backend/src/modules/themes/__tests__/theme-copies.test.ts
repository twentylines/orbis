import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { ConfigurationService } from '@/core/config/configuration.service';
import type { LoggerService } from '@/core/logger/logger.service';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ThemeCopiesService } from '../theme-copies.service';
import { ThemeStoreService } from '../theme-store.service';
import { folder } from './theme-package.fixture';

vi.unmock('node:fs');
vi.unmock('node:fs/promises');

let dataDir: string;
let store: ThemeStoreService;
let copies: ThemeCopiesService;
const start = () => {
  const config = { get: () => ({ dataDir }) } as unknown as ConfigurationService;
  store = new ThemeStoreService(config, { error: vi.fn(), warn: vi.fn() } as unknown as LoggerService);
  copies = new ThemeCopiesService(config, store);
};
const tokens = { accent: '#316ac5', ink: '#000000', muted: '#55534a', surface: '#ece9d8', chrome: '#ece9d8', background: '#4a72cf', line: '#aca899' };
const xp = (version = '1.0.0', id = 'hills') =>
  folder(id, version, {
    'theme.json': JSON.stringify({
      api: 1,
      id,
      name: 'Hills',
      version,
      tokens,
      schemes: [{ id: 'sage', name: 'Sage', tokens: { accent: '#667440' } }],
    }),
    'theme.css': `[part="button"] { background: #316ac5 }\n:root[scheme="sage"] [part="button"] { background: #667440 }\n[part="wallpaper"] { background: url(assets/hills.png) }`,
  });
const cssOf = async (id: string) => {
  const found = (await store.installed()).themes.find((theme) => theme.id === id);
  if (!found) return '';
  const loaded = await store.load(found);
  return 'css' in loaded ? loaded.css : loaded.reason;
};

beforeEach(async () => {
  dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'orbis-copies-'));
  await fs.mkdir(path.join(dataDir, 'state'));
  start();
  await store.install(xp(), 'file');
});
afterEach(() => fs.rm(dataDir, { recursive: true, force: true }));

it('copies a theme with the colours on the screen and leaves the original', async () => {
  const before = (await store.installed()).themes[0]?.digest;
  expect(await copies.copy('hills', 'sage')).toEqual({ id: 'hills-copy', name: 'Hills copy' });
  expect(await copies.copy('hills')).toEqual({ id: 'hills-copy-2', name: 'Hills copy 2' });
  expect((await copies.colours('hills-copy')).palettes.light.accent).toBe('#667440');
  expect((await copies.colours('hills-copy-2')).palettes.light.accent).toBe('#316ac5');
  expect(await copies.colours('hills', 'sage')).toMatchObject({ isCopy: false, modes: ['light'], hasColours: true });
  const [original] = (await store.installed()).themes.filter(({ id }) => id === 'hills');
  expect(original?.digest).toBe(before);
  await store.install(xp('1.1.0'), 'file', { replace: before });
  expect((await store.installed()).themes.map(({ id, version }) => `${id} ${version}`)).toEqual([
    'hills 1.1.0',
    'hills-copy 1.0.0',
    'hills-copy-2 1.0.0',
  ]);
});

it('edits only a copy, always from its original colours, also after a restart', async () => {
  await copies.copy('hills');
  await expect(copies.recolour('hills', { light: { accent: '#7a3cff' } })).rejects.toThrow('Make an editable copy of it first.');
  await copies.recolour('hills-copy', { light: { accent: '#7a3cff' } });
  expect(await cssOf('hills-copy')).toContain('#7a3cff');
  expect(await cssOf('hills')).not.toContain('#7a3cff');
  start();
  const now = await copies.recolour('hills-copy', { light: { accent: '#0a7a3c' } });
  expect(now.palettes.light.accent).toBe('#0a7a3c');
  expect(now.usual.light.accent).toBe('#316ac5');
  const back = await copies.recolour('hills-copy', { light: now.usual.light });
  expect(back.palettes).toEqual(back.usual);
  expect(await cssOf('hills-copy')).toContain('#316ac5');
});

it('keeps what it shows readable, and refuses a change that somebody else overtook', async () => {
  await copies.copy('hills');
  const { digest } = await copies.colours('hills-copy');
  const { after, fixes } = await copies.planned('hills-copy', { light: { text: '#ece9d8' } });
  expect(fixes).toMatchObject([{ key: 'text', mode: 'light' }]);
  expect(after.light.text).not.toBe('#ece9d8');
  await copies.recolour('hills-copy', { light: { accent: '#7a3cff' } }, digest);
  await expect(copies.recolour('hills-copy', { light: { accent: '#0a7a3c' } }, digest)).rejects.toThrow('changed meanwhile');
});

it('starts afresh from the installed files when its record is damaged, and drops records of removed copies', async () => {
  await copies.copy('hills');
  await copies.copy('hills');
  await copies.recolour('hills-copy', { light: { accent: '#7a3cff' } });
  const file = (name: string) => path.join(dataDir, 'state', 'themes', 'copies', name);
  await fs.writeFile(file('hills-copy.json'), '{');
  expect((await copies.colours('hills-copy')).usual.light.accent).toBe('#7a3cff');
  await store.remove('hills-copy');
  await copies.recolour('hills-copy-2', { light: { accent: '#7a3cff' } });
  expect(await fs.readdir(path.dirname(file('x')))).toEqual(['hills-copy-2.json']);
});
