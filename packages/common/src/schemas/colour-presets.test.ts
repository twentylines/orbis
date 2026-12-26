import { describe, expect, it } from 'bun:test';
import { contrast, hexOf, hexFromLch, isHex, lchOf, rgbOf } from './colour-maths.js';
import {
  builtInPalettes,
  colourPresets,
  palettesFrom,
  paletteKeys,
  paletteVariables,
  readablePalette,
  wallpaperFor,
  wallpaperTint,
} from './colour-palette.js';
import {
  addPreset,
  choosePreset,
  chosenPalettes,
  deletePreset,
  editPreset,
  editShown,
  findPreset,
  isOwnColours,
  joinedOwnColours,
  maximumOwnPresets,
  mergedChoice,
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
  it('tints the neutral picture and the dark bars when no picture is near', () => {
    expect(wallpaperTint('graphite', purple.light)).toMatch(/^#[0-9a-f]{6}$/);
    expect(wallpaperTint('graphite', builtInPalettes('graphite').light)).toBeNull();
    expect(wallpaperTint('ocean', purple.light)).toBeNull();
    for (const hex of ['#7c3aed', '#facc15', '#06b6d4', '#ffffff', '#000000']) {
      const bars = paletteVariables('frost', 'dark', palettesFrom(hex).dark)['--desktop-base-chrome-rgb'] ?? '';
      expect(contrast('#ffffff', hexOf(bars.split(', ').map(Number)))).toBeGreaterThan(7);
    }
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
  it('keeps the names of the built-in ones for them', () => {
    const { colours, preset } = addPreset(noOwnColours, { name: 'Graphite!', base: 'ocean', ...purple });
    expect(preset).toMatchObject({ id: 'graphite-2', name: 'Graphite!' });
    for (const words of ['Graphite', 'graphite', 'my graphite preset']) expect(findPreset(colours, words)).toBe('graphite');
    expect(findPreset(colours, 'graphite!')).toBe(preset);
    expect(addPreset(noOwnColours, { name: 'Stone', base: 'ocean', ...purple }).preset.name).toBe('Stone 2');
    // Made before the names were kept.
    const old = { chosen: null, presets: [{ ...preset, id: 'graphite', name: 'Graphite' }] };
    expect(findPreset(old, 'Graphite')).toBe('graphite');
  });
  it('shows what can be read and lets an editor go on from what was chosen', () => {
    const [made] = own().presets;
    if (!made) throw new Error('No preset');
    const pale = { ...made, light: { ...made.light, text: made.light.surface } };
    const current = { preset: 'graphite' as const, colours: { chosen: made.id, presets: [pale] } };
    expect(chosenPalettes(current).light).toEqual(pale.light);
    expect(shownPalettes(current).light).toEqual(readablePalette(pale.light, 'light').palette);
    expect(shownPalettes(current).light.text).not.toBe(pale.light.text);
  });
});

const many = (count: number, name = 'Kept') => {
  let colours = noOwnColours;
  for (let at = 1; at <= count; at += 1) colours = addPreset(colours, { name: `${name} ${at}`, base: 'frost', ...purple }).colours;
  return colours;
};
const named = ({ presets }: OwnColours) => presets.map(({ name }) => name);

describe('presets from a file', () => {
  it('stand beside the ones it does not know', () => {
    const now = own('Violet');
    expect(named(joinedOwnColours(now))).toEqual(['Violet']);
    const file = { chosen: 'other', presets: [{ ...(own().presets[0] as OwnColours['presets'][number]), id: 'other', name: 'Violet' }] };
    expect(joinedOwnColours(now, file)).toMatchObject({ chosen: 'other', presets: [{ id: 'other' }, { id: 'violet', name: 'Violet 2' }] });
  });
  it('are refused with the names of those that do not fit', () => {
    expect(() => joinedOwnColours(own('Violet'), many(maximumOwnPresets))).toThrow('There is no room for Violet.');
  });
});

describe('two windows that change presets', () => {
  const start = { preset: 'graphite' as const, colours: own('Violet') };
  const add = (name: string, from = start) => {
    const added = addPreset(from.colours, { name, base: 'ocean', ...purple });
    return choosePreset({ ...from, colours: added.colours }, added.preset);
  };
  const paint = (accent: string) => ({ ...start, colours: editPreset(start.colours, 'violet', { light: { accent } }).colours });
  it('both keep what they did', () => {
    const both = mergedChoice(start, add('One'), add('Two'));
    expect(named(both.colours)).toEqual(['Violet', 'Two', 'One']);
    expect(both).toMatchObject({ preset: 'ocean', colours: { chosen: 'one' }, clashes: [] });
    const alike = mergedChoice(start, add('One'), choosePreset(add('One'), 'frost'));
    expect(named(alike.colours)).toEqual(['Violet', 'One']);
    const edited = mergedChoice(start, paint('#112233'), choosePreset(start, 'ocean'));
    expect(edited).toMatchObject({ preset: 'ocean', colours: { chosen: null, presets: [{ light: { accent: '#112233' } }] }, clashes: [] });
  });
  it('give two new presets of one name two names', () => {
    const mine = { ...add('One'), colours: editPreset(add('One').colours, 'one', { dark: { accent: '#abcdef' } }).colours };
    const both = mergedChoice(start, mine, add('One'));
    expect(named(both.colours)).toEqual(['Violet', 'One', 'One 2']);
    expect(both.colours.chosen).toBe('one-2');
    expect(isOwnColours(both.colours)).toBe(true);
  });
  it('ask only when both changed the same preset', () => {
    expect(mergedChoice(start, paint('#112233'), paint('#445566'))).toMatchObject({
      clashes: ['Violet'],
      colours: { presets: [{ light: { accent: '#112233' } }] },
    });
    const gone = { ...start, colours: deletePreset(start.colours, 'violet') };
    expect(mergedChoice(start, gone, paint('#445566'))).toMatchObject({ clashes: ['Violet'], colours: { presets: [] } });
    expect(mergedChoice(start, start, gone)).toMatchObject({ clashes: [], colours: { chosen: null, presets: [] } });
    expect(mergedChoice(start, paint('#112233'), paint('#112233')).clashes).toEqual([]);
  });
});
