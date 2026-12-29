import { builtInPalettes } from '@runtipi/common/schemas/colour-palette';
import type { OwnPreset } from '@runtipi/common/schemas/colour-presets';
import { expect, it } from 'vitest';
import { type DesktopPreferences, defaultDesktopPreferences, normalisePreferences } from '@/desktop/preferences';
import { deviceName } from './device-name';
import { packed, preferencesFrom, readSettingsFile, unpacked, writeSettingsFile } from './settings-file';

const presets = (count: number, name: string): OwnPreset[] =>
  Array.from({ length: count }, (_, index) => ({
    id: `${name.toLowerCase()}-${index}`,
    name: `${name} ${index}`,
    base: 'frost',
    wallpaper: 'frost',
    ...builtInPalettes('frost'),
  }));
const withPresets = (count: number, name: string, more: Partial<DesktopPreferences> = {}): DesktopPreferences => ({
  ...defaultDesktopPreferences,
  ...more,
  colours: { chosen: null, presets: presets(count, name) },
});

it('reads back what it wrote, with the files whole', async () => {
  const bytes = Uint8Array.from({ length: 70_000 }, (_, index) => index % 256);
  const wallpaper = await packed('wallpaper', new Blob([bytes], { type: 'image/webp' }));
  const contents = {
    parts: ['look' as const],
    preferences: normalisePreferences(withPresets(2, 'Mine')),
    widgets: {},
    wallpaper,
    themes: [{ id: 'hills', name: 'Hills', version: '1.0.0', file: await packed('hills.zip', new Blob([bytes])) }],
  };
  const read = readSettingsFile(await writeSettingsFile(contents).text());
  expect(read).toEqual(contents);
  const image = unpacked(read.wallpaper as typeof wallpaper);
  expect(image.type).toBe('image/webp');
  expect(new Uint8Array(await image.arrayBuffer())).toEqual(bytes);
});

it('reads a file from before, and keeps the own presets', () => {
  const { colours: _colours, ...older } = { ...defaultDesktopPreferences, preset: 'ocean' as const };
  const { preferences, parts } = readSettingsFile(JSON.stringify(older));
  const current = withPresets(2, 'Mine');
  expect(preferencesFrom(current, preferences as DesktopPreferences, parts, null)).toMatchObject({
    preset: 'ocean',
    colours: { chosen: null, presets: current.colours.presets },
  });
});

it('changes only the chosen part and never the name of the server', () => {
  const current = { ...defaultDesktopPreferences, preset: 'graphite' as const, density: 'compact' as const };
  const saved = { ...defaultDesktopPreferences, preset: 'ocean' as const, serverName: 'Elsewhere' } as DesktopPreferences;
  const look = preferencesFrom(current, saved, ['look'], '/new');
  expect(look).toMatchObject({ preset: 'ocean', appearance: { wallpaperImage: '/new', dockPins: current.appearance.dockPins } });
  expect(look).not.toHaveProperty('workspace');
  const home = preferencesFrom(current, saved, ['home'], null);
  expect(home).toMatchObject({ workspace: saved.workspace, appearance: { wallpaperImage: current.appearance.wallpaperImage } });
  expect(home).not.toHaveProperty('preset');
  for (const change of [look, home]) expect(change).not.toHaveProperty('serverName');
});

it('says which presets do not fit', () => {
  expect(() => preferencesFrom(withPresets(20, 'Mine'), withPresets(5, 'File'), ['look'], null)).toThrow(
    'There is no room for Mine 19. You can keep up to 24 own presets. Delete 1 first. Nothing was changed.',
  );
});

it.each([
  '',
  '{}',
  '[]',
  '{"orbis":"settings","version":1}',
  '{"orbis":"settings","version":1,"parts":["look"],"widgets":{},"wallpaper":null,"themes":[]}',
])('refuses %s', (text) => {
  expect(() => readSettingsFile(text)).toThrow('This is not a settings file of Orbis.');
});
it('says when the file is newer', () => {
  expect(() => readSettingsFile('{"orbis":"settings","version":2}')).toThrow('Update Orbis first');
});

it.each([
  ['Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36', 'Chrome on macOS'],
  [
    'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1',
    'Safari on iPhone',
  ],
  [
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36 Edg/140.0.0.0',
    'Edge on Windows',
  ],
  ['Mozilla/5.0 (X11; Linux x86_64; rv:140.0) Gecko/20100101 Firefox/140.0', 'Firefox on Linux'],
  ['curl/8.0', 'Unknown device'],
  [null, 'Unknown device'],
])('%s is %s', (agent, name) => {
  expect(deviceName(agent)).toBe(name);
});
