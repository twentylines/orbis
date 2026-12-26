import { builtInPalette, colourPresets, palettesFrom, paletteVariables } from '@runtipi/common/schemas/colour-palette';
import { addPreset, noOwnColours } from '@runtipi/common/schemas/colour-presets';
import { expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { appearanceBootstrap, appearanceFromStored } from './appearance-cache';
import { ownColourNames, ownColourVariables, paintRememberedColours } from './own-colours';
import { resolveWallpaperKey } from './wallpaper-presets';

const styles = ['theme.css', 'preset-tints.css'].map((file) => readFileSync(new URL(file, import.meta.url), 'utf8')).join('\n');
function written(preset: string, dark: boolean) {
  const found: Record<string, string> = {};
  const heads = [`html[data-desktop-preset="${preset}"] {`, ...(dark ? [`html[data-desktop-preset="${preset}"][data-desktop-mode="dark"] {`] : [])];
  for (const head of heads)
    for (const block of styles.split(head).slice(1))
      for (const [, name, value] of block.slice(0, block.indexOf('}')).matchAll(/(--[\w-]+):\s*([^;]+);/g)) found[name as string] = value as string;
  return found;
}
const hex = (value = '') =>
  value.startsWith('#')
    ? value
    : `#${(value.match(/[\d.]+/g) ?? [])
        .slice(0, 3)
        .map((channel) => Number(channel).toString(16).padStart(2, '0'))
        .join('')}`;

it('knows the same built-in colours as the style sheet', () => {
  for (const preset of colourPresets)
    for (const mode of ['light', 'dark'] as const) {
      const sheet = written(preset, mode === 'dark');
      const palette = builtInPalette(preset, mode);
      expect([preset, mode, palette.text, palette.muted, palette.surface, palette.accent]).toEqual([
        preset,
        mode,
        hex(sheet['--desktop-base-ink']),
        hex(sheet['--desktop-base-muted']),
        hex(sheet['--desktop-base-surface']),
        hex(sheet['--desktop-base-accent']),
      ]);
    }
});

const { preset, colours } = addPreset(noOwnColours, { name: 'Purple', base: 'frost', ...palettesFrom('#7c3aed') });
const stored = { preset: 'frost' as const, colours: { ...colours, chosen: preset.id } };

it('clears every colour it can set', () => {
  for (const mode of ['light', 'dark'] as const)
    for (const name of Object.keys(paletteVariables('frost', mode, preset[mode]))) expect(ownColourNames).toContain(name as never);
});

it('shows a fitting picture, also before Orbis has loaded', () => {
  expect(resolveWallpaperKey({ ...stored, wallpaper: 'sandstone', wallpaperMode: 'theme' })).toBe('theme-graphite');
  expect(resolveWallpaperKey(appearanceFromStored(stored))).toBe('theme-graphite');
  expect(resolveWallpaperKey(appearanceFromStored({ ...stored, preset: 'ocean' }))).toBe('theme-ocean');
  expect(appearanceFromStored({ preset: 'frost' })).not.toHaveProperty('colours');
});

it('paints remembered colours at first sight, but nothing that is not a colour', () => {
  const set: Record<string, string> = {};
  const before = globalThis.document;
  globalThis.document = {
    documentElement: { style: { setProperty: (name: string, value: string) => Object.assign(set, { [name]: value }) } },
  } as never;
  try {
    const painted = ownColourVariables(stored);
    const raw = JSON.stringify({ id: preset.id, ...painted });
    paintRememberedColours(raw, 'another', 'dark', ownColourNames);
    expect(set).toEqual({});
    paintRememberedColours(raw, preset.id, 'dark', ownColourNames);
    expect(set).toEqual(painted?.dark ?? {});
    const bad = { id: preset.id, light: { '--desktop-line': 'url(https://a.example)', '--other': '#ffffff' } };
    for (const name of Object.keys(set)) delete set[name];
    paintRememberedColours(JSON.stringify(bad), preset.id, 'light', ownColourNames);
    expect(set).toEqual({});
  } finally {
    globalThis.document = before;
  }
  expect(appearanceBootstrap).toContain('orbis-own-colours-v1');
});
