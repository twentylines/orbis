import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { ConfigurationService } from '@/core/config/configuration.service';
import type { LoggerService } from '@/core/logger/logger.service';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ThemeCopiesService } from '../theme-copies.service';
import { ThemeStoreService } from '../theme-store.service';
import { crc32, deflateSync, inflateSync } from 'node:zlib';
import { readPackage } from '../theme-files';
import { repaintPng } from '../theme-png';
import { folder, png } from './theme-package.fixture';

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
  expect(await copies.copy('hills', 'sage')).toMatchObject({ id: 'hills-copy', name: 'Hills copy' });
  expect(await copies.copy('hills')).toMatchObject({ id: 'hills-copy-2', name: 'Hills copy 2' });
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
  const { after } = await copies.planned('hills-copy', { light: { text: '#ece9d8' } });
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

/** Two pixels wide, one line for each way to store a line. */
const picture = () => {
  const lines = [0, 1, 2, 3, 4].map((filter) => [filter, 53, 140, 40, 255, filter === 1 ? 0 : 10, 0, 0, 0]);
  const chunk = (type: string, data: Buffer) => {
    const named = Buffer.concat([Buffer.from(type), data]);
    const [length, sum] = [Buffer.alloc(4), Buffer.alloc(4)];
    length.writeUInt32BE(data.length);
    sum.writeUInt32BE(crc32(named));
    return Buffer.concat([length, named, sum]);
  };
  const header = Buffer.from([0, 0, 0, 2, 0, 0, 0, 5, 8, 6, 0, 0, 0]);
  const packed = deflateSync(Buffer.from(lines.flat()));
  return Buffer.concat([png().subarray(0, 8), chunk('IHDR', header), chunk('IDAT', packed), chunk('IEND', Buffer.alloc(0))]);
};
const pixelsOf = (bytes: Uint8Array) => {
  const file = Buffer.from(bytes);
  const at = file.indexOf('IDAT');
  return inflateSync(file.subarray(at + 4, at + 4 + file.readUInt32BE(at - 4)));
};

it('paints a small picture, however its lines are stored', () => {
  const seen: number[][] = [];
  const same = repaintPng(picture(), (rgb) => {
    seen.push([...rgb]);
    return rgb;
  });
  // The lines as a png reader shows them: each one is added to the neighbours that its filter names.
  expect(pixelsOf(repaintPng(same, (rgb) => rgb))).toEqual(pixelsOf(same));
  expect([...pixelsOf(same).subarray(0, 18)]).toEqual([0, 53, 140, 40, 255, 10, 0, 0, 0, 0, 53, 140, 40, 255, 53, 140, 40, 255]);
  expect(seen).toContainEqual([106, 24, 80]);
  expect([...pixelsOf(repaintPng(picture(), () => [1, 2, 3])).subarray(0, 5)]).toEqual([0, 1, 2, 3, 255]);
  const damaged = picture().subarray(0, 60);
  expect(repaintPng(damaged, () => [0, 0, 0])).toBe(damaged);
});

it('takes the wallpaper and the arrows that go with new colours, and gives them back with the old ones', async () => {
  const pink = { id: 'pink', name: 'Pink', tokens: { accent: '#b93e75', background: '#a8557f' }, wallpaper: 'assets/pink.png' };
  await store.install(
    folder('sky', '1.0.0', {
      'theme.json': JSON.stringify({ api: 1, id: 'sky', name: 'Sky', version: '1.0.0', tokens, wallpaper: 'assets/hills.png', schemes: [pink] }),
      'theme.css': `:root { --go: url("assets/go.png") }\n:root[scheme="pink"] { --go: url("assets/go-pink.png") }\n[part="button"] { background: var(--go) }`,
      'assets/pink.png': png(),
      'assets/go.png': picture(),
      'assets/go-pink.png': png(5, 5),
    }),
    'file',
  );
  const partsOf = async () => {
    const theme = (await store.installed()).themes.find(({ id }) => id === 'sky-copy');
    const files = await readPackage(await store.readPackageFile(theme?.digest ?? ''));
    return {
      wallpaper: JSON.parse(Buffer.from(files.get('theme.json') ?? '').toString()).wallpaper,
      go: Buffer.from(files.get('assets/go.png') ?? ''),
    };
  };
  const { digest } = await copies.copy('sky');
  const { usual, wallpapers } = await copies.colours('sky-copy');
  expect(wallpapers).toMatchObject({ own: 'assets/hills.png', all: [{ name: 'Standard' }, { name: 'Pink' }] });
  const source = (await store.installed()).themes.find(({ id }) => id === 'sky');
  expect(wallpapers?.all[1]?.url).toBe(`/api/themes/files/${source?.digest}/assets/pink.png`);
  await copies.recolour('sky-copy', { light: { accent: '#dc2626' } });
  const red = await partsOf();
  expect(red.wallpaper).toBe('assets/pink.png');
  const [, r = 0, g = 0] = pixelsOf(red.go);
  expect(r).toBeGreaterThan(g * 2);
  // The theme it came from is not needed any more.
  await store.remove('sky');
  start();
  await copies.recolour('sky-copy', { light: { accent: '#e0218a' } });
  expect((await partsOf()).wallpaper).toBe('assets/pink.png');
  const back = await copies.recolour('sky-copy', { light: usual.light });
  expect(back.digest).toBe(digest);
  expect(await partsOf()).toEqual({ wallpaper: 'assets/hills.png', go: picture() });
});
