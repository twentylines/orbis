import { describe, expect, it } from 'bun:test';
import { contrast, hexFromLch, isHex, lchOf, rgbOf } from './colour-maths.js';
import { builtInPalettes, colourPresets, palettesFrom, paletteKeys, paletteVariables, readablePalette, wallpaperFor } from './colour-palette.js';
import {
  addPreset,
  choosePreset,
  deletePreset,
  editShown,
  findPreset,
  isOwnColours,
  maximumOwnPresets,
  noOwnColours,
  type OwnColours,
  presetNames,
  renamePreset,
  shownColours,
  shownPalettes,
  shownPreset,
} from './colour-presets.js';

const purple = palettesFrom('#7c3aed');
const own = (name = 'Purple'): OwnColours => {
  const { colours, preset } = addPreset(noOwnColours, { name, base: 'graphite', ...purple });
  return { ...colours, chosen: preset.id };
};

describe('palettes', () => {
  it('keeps a colour through the round trip', () => {
    for (const hex of ['#7c3aed', '#808080', '#ff0000', '#0a0a0a', '#fefefe']) expect(hexFromLch(lchOf(rgbOf(hex)))).toBe(hex);
  });
  it('makes light and dark colours that can be read from any single colour', () => {
    for (const hex of ['#7c3aed', '#ffff00', '#000000', '#ffffff', '#00ff00', '#0000ff', '#777777']) {
      const palettes = palettesFrom(hex);
      for (const mode of ['light', 'dark'] as const) {
        const palette = palettes[mode];
        for (const key of paletteKeys) expect(isHex(palette[key])).toBe(true);
        for (const under of [palette.surface, palette.raised]) {
          expect(contrast(palette.text, under)).toBeGreaterThanOrEqual(5);
          expect(contrast(palette.muted, under)).toBeGreaterThanOrEqual(4.6);
        }
        expect(contrast(mode === 'light' ? '#000000' : '#ffffff', palette.surface)).toBeGreaterThanOrEqual(9);
      }
    }
  });
  it('leaves every built-in preset alone', () => {
    for (const preset of colourPresets)
      for (const mode of ['light', 'dark'] as const) {
        const palette = builtInPalettes(preset)[mode];
        expect(readablePalette(palette, mode).fixes).toEqual([]);
        expect(paletteVariables(preset, mode, palette)).toEqual({});
      }
  });
  it('moves what could not be read and says so', () => {
    const { palette, fixes } = readablePalette({ ...purple.light, text: '#ffffff', surface: '#101010' }, 'light');
    expect(fixes.map(({ key }) => key)).toContain('text');
    expect(contrast(palette.text, palette.surface)).toBeGreaterThanOrEqual(5);
    expect(contrast('#000000', palette.surface)).toBeGreaterThanOrEqual(9);
  });
  it('tells the style sheet only about colours, and white labels stay readable on the buttons', () => {
    const variables = paletteVariables('frost', 'dark', purple.dark);
    for (const value of Object.values(variables)) expect(value).toMatch(/^(#[0-9a-f]{6}|rgba\([\d., ]+\)|\d+, \d+, \d+)$/);
    expect(contrast('#ffffff', variables['--desktop-base-action'] as string)).toBeGreaterThanOrEqual(4.6);
  });
  it('picks a picture that goes with the colours', () => {
    expect(wallpaperFor('ocean', builtInPalettes('ocean').light)).toBe('ocean');
    expect(wallpaperFor('frost', purple.light)).toBe('graphite');
    expect(wallpaperFor('graphite', palettesFrom('#1464bc').light)).toBe('ocean');
  });
});

describe('own presets', () => {
  it('changes a built-in preset in a copy and keeps the original', () => {
    const first = editShown({ preset: 'graphite', appearance: { accent: null }, colours: noOwnColours }, { light: { accent: '#7c3aed' } });
    expect(shownPreset(first)?.name).toBe('Graphite (edited)');
    expect(first.preset).toBe('graphite');
    const second = editShown(first, { dark: { text: '#eeeeee' } });
    expect(second.colours.presets).toHaveLength(1);
    expect(shownPalettes(second).light.accent).toBe('#7c3aed');
    const back = choosePreset(second, 'graphite');
    expect(shownPalettes(back)).toEqual(builtInPalettes('graphite'));
    expect(back.colours.presets).toHaveLength(1);
  });
  it('gives the clean colours whatever was painted over them', () => {
    const chosen = choosePreset(
      { preset: 'graphite', appearance: { themeColour: '#112233', accent: '#ff0000', wallpaperColours: true } },
      'graphite',
    );
    expect(chosen.appearance).toEqual({ themeColour: null, accent: null, wallpaperColours: false });
  });
  it('goes on from the two older colour settings', () => {
    const current = { preset: 'frost' as const, appearance: { themeColour: '#8844cc', accent: '#cc2200' } };
    const next = editShown(current, {});
    expect(next.appearance).toMatchObject({ themeColour: null, accent: null });
    expect(shownPalettes(next)).toEqual(shownPalettes(current));
  });
  it('respects a built-in preset that an older Orbis chose meanwhile', () => {
    const colours = own();
    expect(shownPreset({ preset: 'graphite', colours })?.name).toBe('Purple');
    expect(shownPreset({ preset: 'ocean', colours })).toBeNull();
  });
  it('finds a preset by the words somebody uses', () => {
    const colours = own('Evening purple');
    expect(findPreset(colours, 'Graphite')).toBe('graphite');
    expect(findPreset(colours, 'my graphite preset')).toBe('graphite');
    expect(findPreset(colours, 'warm stone')).toBe('stone');
    expect(findPreset(colours, 'evening purple')).toMatchObject({ id: 'evening-purple' });
    expect(findPreset(colours, 'nothing like it')).toBeNull();
    expect(presetNames(colours)).toContain('Evening purple');
  });
  it('says what is really showing', () => {
    expect(shownColours({ preset: 'graphite', appearance: { accent: '#ff0000' } })).toBe('Graphite with own accent #ff0000');
    expect(shownColours({ preset: 'graphite', colours: own() })).toBe('Purple (own preset, made from Graphite)');
  });
  it('keeps names apart and stops at the limit', () => {
    let colours = own();
    expect(() => renamePreset(colours, 'purple', 'Graphite')).toThrow('already');
    expect(renamePreset(colours, 'purple', 'Violet').preset).toMatchObject({ id: 'purple', name: 'Violet' });
    while (colours.presets.length < maximumOwnPresets) colours = addPreset(colours, { name: 'Purple', base: 'frost', ...purple }).colours;
    expect(isOwnColours(colours)).toBe(true);
    expect(() => addPreset(colours, { name: 'One more', base: 'frost', ...purple })).toThrow('up to 24');
    expect(deletePreset(colours, 'purple').chosen).toBeNull();
  });
  it('takes nothing but colours', () => {
    const [preset] = own().presets;
    const bad = (change: object) => isOwnColours({ chosen: null, presets: [{ ...preset, ...change }] });
    expect(bad({})).toBe(true);
    expect(bad({ light: { ...purple.light, text: 'red;}body{display:none' } })).toBe(false);
    expect(bad({ light: { ...purple.light, text: 'url(https://a.example)' } })).toBe(false);
    expect(bad({ light: { ...purple.light, extra: '#ffffff' } })).toBe(false);
    expect(bad({ name: ' ' })).toBe(false);
    expect(bad({ base: 'nothing' })).toBe(false);
    expect(bad({ id: '../1' })).toBe(false);
  });
});
