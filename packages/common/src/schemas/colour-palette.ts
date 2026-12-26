import { contrast, hexFromLch, hueDistance, isHex, lchOf, mixed, rgbOf } from './colour-maths.js';

export const colourPresets = ['frost', 'graphite', 'forest', 'stone', 'ocean', 'blush', 'burgundy', 'amber', 'rose', 'orange'] as const;
export type ColourPreset = (typeof colourPresets)[number];
export const visibleColourPresets = colourPresets.filter((preset) => preset !== 'rose');
export const colourPresetLabels: Record<ColourPreset, string> = {
  frost: 'Frost',
  graphite: 'Graphite',
  forest: 'Forest',
  stone: 'Warm stone',
  ocean: 'Ocean',
  blush: 'Blush',
  burgundy: 'Burgundy',
  amber: 'Amber',
  rose: 'Rose',
  orange: 'Orange',
};

export const paletteKeys = ['accent', 'background', 'surface', 'raised', 'text', 'muted', 'border'] as const;
export type PaletteKey = (typeof paletteKeys)[number];
export type Palette = Record<PaletteKey, string>;
export type PaletteMode = 'light' | 'dark';
export type PaletteFix = { key: PaletteKey; from: string; to: string };

/** Text, quieter text, panels, accent, tint and lines of theme.css. A test holds them together. */
const written: Record<ColourPreset, Record<PaletteMode, readonly [string, string, string, string, string, string]>> = {
  frost: {
    light: ['#123d34', '#365f54', '#f0faf6', '#076b5c', '#17a58b', '#1d4137'],
    dark: ['#edf5f1', '#bed0c8', '#101715', '#adcbbd', '#88aaa0', '#d8ebe0'],
  },
  graphite: {
    light: ['#25262b', '#5b5e67', '#fafafa', '#4c5159', '#777a82', '#2d2f36'],
    dark: ['#f1f1f3', '#c0c1c8', '#141518', '#c7c9d0', '#85878e', '#e1e2e9'],
  },
  forest: {
    light: ['#153b29', '#3e6350', '#f1faef', '#176c3e', '#38a65f', '#16422b'],
    dark: ['#f0f5ed', '#c0cfbd', '#121813', '#b1c9a8', '#819e86', '#deedd8'],
  },
  stone: {
    light: ['#432b19', '#705137', '#fff8ec', '#965013', '#db942f', '#4d3b2d'],
    dark: ['#f5efe6', '#d0c3b2', '#1a1511', '#d9c0a0', '#b0997e', '#ede1d2'],
  },
  ocean: {
    light: ['#173955', '#3f607a', '#eff8ff', '#125cad', '#2889dd', '#1d4b53'],
    dark: ['#edf2fb', '#becce0', '#101621', '#adc8e9', '#7a91b6', '#dbebf5'],
  },
  blush: {
    light: ['#43142f', '#794160', '#ffe8f5', '#a5216d', '#ec62a2', '#593444'],
    dark: ['#f8eef4', '#d6bfcc', '#191217', '#ddbad0', '#b18b9f', '#f3dce9'],
  },
  burgundy: {
    light: ['#450c1a', '#783b49', '#fde5ea', '#94213d', '#b43852', '#451629'],
    dark: ['#fff0f3', '#e3bac4', '#280c13', '#ff9bab', '#c84560', '#fbedf3'],
  },
  amber: {
    light: ['#3c2d06', '#645319', '#fff7d1', '#765800', '#e2bc25', '#3e3218'],
    dark: ['#fff6d7', '#dfce96', '#271e06', '#fbd767', '#daba39', '#faf3da'],
  },
  rose: {
    light: ['#4b2138', '#7d5268', '#fff4fa', '#a23b70', '#e988b3', '#4b2138'],
    dark: ['#fff0f8', '#dec2d3', '#1e131b', '#f1c4de', '#c7a0b7', '#fff0f8'],
  },
  orange: {
    light: ['#481b06', '#753b1d', '#ffe6d2', '#9a3400', '#f97329', '#4a2916'],
    dark: ['#fff1e6', '#edc6af', '#2e1307', '#ffad76', '#ff833b', '#fff0e3'],
  },
};
const washes = { light: 0.4, dark: 0.64 } as const;

export function builtInPalette(preset: ColourPreset, mode: PaletteMode): Palette {
  const [text, muted, surface, accent, tint, line] = written[preset][mode];
  return {
    accent,
    background: mode === 'dark' ? '#080808' : mixed(surface, tint, 0.2),
    surface,
    raised: mode === 'dark' ? mixed(surface, '#000000', 0.55) : surface,
    text,
    muted,
    border: mixed(surface, line, 0.17),
  };
}
export const builtInPalettes = (preset: ColourPreset): Record<PaletteMode, Palette> => ({
  light: builtInPalette(preset, 'light'),
  dark: builtInPalette(preset, 'dark'),
});

const black = '#000000';
const white = '#ffffff';
/** Goes from a colour towards another one only as far as the test needs. */
function towards(from: string, to: string, enough: (colour: string) => boolean) {
  for (let step = 0; step <= 50; step += 1) {
    const colour = mixed(from, to, step / 50);
    if (enough(colour)) return colour;
  }
  return to;
}

/** Letters moved as little as it takes to read them on everything that lies behind them. */
export function readableOn(letters: string, behind: readonly string[], least: number) {
  const worst = (colour: string) => Math.min(...behind.map((under) => contrast(colour, under)));
  return towards(letters, worst(white) > worst(black) ? white : black, (colour) => worst(colour) >= least);
}

/**
 * Nothing is refused: what could not be read is moved as little as it needs. The light colours keep light panels and the dark
 * ones dark panels. A theme decides that itself, so it has no mode here. Its background carries no text of a page, and its bars
 * only if `raisedText` says so.
 */
export function readablePalette(chosen: Palette, mode?: PaletteMode, raisedText = mode !== undefined): { palette: Palette; fixes: PaletteFix[] } {
  const palette = { ...chosen };
  const isDark = mode ? mode === 'dark' : contrast(white, chosen.surface) > contrast(black, chosen.surface);
  const far = isDark ? white : black;
  const near = isDark ? black : white;
  palette.surface = towards(chosen.surface, near, (colour) => contrast(far, colour) >= (mode ? 9 : 6));
  for (const key of ['raised', 'background'] as const)
    if (mode || (key === 'raised' && raisedText))
      palette[key] = towards(chosen[key], palette.surface, (colour) => contrast(far, colour) >= (mode ? 8 : 6));
  const behind = raisedText ? [palette.surface, palette.raised] : [palette.surface];
  palette.text = readableOn(chosen.text, behind, 5.2);
  palette.muted = readableOn(chosen.muted, behind, 4.65);
  palette.accent = readableOn(chosen.accent, behind, 3);
  const fixes = paletteKeys.flatMap((key) =>
    palette[key].toLowerCase() === chosen[key].toLowerCase() ? [] : [{ key, from: chosen[key], to: palette[key] }],
  );
  return { palette, fixes };
}

/** Whole light and dark colours made from one. */
export function palettesFrom(hex: string): Record<PaletteMode, Palette> {
  const [lightness, chroma, hue] = lchOf(rgbOf(hex));
  const at = (l: number, share: number, most: number) => hexFromLch([l, Math.min(chroma * share, most), hue]);
  const light: Palette = {
    accent: hexFromLch([Math.min(lightness, 0.52), chroma, hue]),
    background: at(0.88, 0.4, 0.07),
    surface: at(0.958, 0.2, 0.032),
    raised: at(0.98, 0.1, 0.016),
    text: at(0.27, 0.45, 0.07),
    muted: at(0.45, 0.45, 0.07),
    border: at(0.83, 0.3, 0.045),
  };
  const dark: Palette = {
    accent: hexFromLch([Math.max(lightness, 0.78), Math.min(chroma, 0.13), hue]),
    background: at(0.17, 0.4, 0.075),
    surface: at(0.22, 0.32, 0.058),
    raised: at(0.175, 0.3, 0.05),
    text: at(0.965, 0.06, 0.012),
    muted: at(0.82, 0.2, 0.035),
    border: at(0.38, 0.35, 0.065),
  };
  return { light: readablePalette(light, 'light').palette, dark: readablePalette(dark, 'dark').palette };
}

/** The picture that goes with a palette: the usual one of the preset, the nearest one, or the neutral one. */
export function wallpaperFor(base: ColourPreset, light: Palette): ColourPreset {
  const [, chroma, hue] = lchOf(rgbOf(light.accent));
  const [, usualChroma, usual] = lchOf(rgbOf(written[base].light[4]));
  if (chroma < 0.03) return usualChroma < 0.03 || light.accent === written[base].light[3] ? base : 'graphite';
  if (usualChroma < 0.03) return light.accent === written[base].light[3] ? base : nearest(hue);
  return hueDistance(hue, usual) < 0.45 ? base : nearest(hue);
}
function nearest(hue: number): ColourPreset {
  const found = visibleColourPresets
    .map((preset) => ({ preset, colour: lchOf(rgbOf(written[preset].light[4])) }))
    .filter(({ colour }) => colour[1] >= 0.03)
    .map(({ preset, colour }) => ({ preset, away: hueDistance(hue, colour[2]) }))
    .sort((a, b) => a.away - b.away)[0];
  return found && found.away < 0.26 ? found.preset : 'graphite';
}

/** When no picture is near enough, the neutral one is shown in the hue of the palette. */
export function wallpaperTint(picture: ColourPreset, light: Palette): string | null {
  const [, chroma, hue] = lchOf(rgbOf(light.accent));
  return picture === 'graphite' && chroma >= 0.03 ? hexFromLch([0.5, Math.min(chroma * 0.7, 0.13), hue]) : null;
}

const triple = (hex: string) => rgbOf(hex).join(', ');
/** White labels stand on this, so a pale accent gets darker in its own hue. */
function filled(accent: string) {
  const [lightness, chroma, hue] = lchOf(rgbOf(accent));
  for (let l = lightness; l > 0.1; l -= 0.01) {
    const colour = hexFromLch([l, chroma, hue]);
    if (contrast(white, colour) >= 4.65) return colour;
  }
  return black;
}

/** What the style sheet is told. A colour that is still the one of the built-in preset stays exactly as the style sheet has it. */
export function paletteVariables(base: ColourPreset, mode: PaletteMode, chosen: Palette): Record<string, string> {
  const usual = builtInPalette(base, mode);
  const { palette } = readablePalette(chosen, mode);
  const changed = (key: PaletteKey) => palette[key].toLowerCase() !== usual[key];
  const variables: Record<string, string> = {};
  if (changed('surface')) variables['--desktop-base-surface'] = `rgba(${triple(palette.surface)}, ${mode === 'dark' ? 0.98 : 0.97})`;
  if (changed('raised') || changed('surface')) variables['--desktop-base-raised'] = palette.raised;
  if (changed('text')) variables['--desktop-base-ink'] = palette.text;
  if (changed('muted')) variables['--desktop-base-muted'] = palette.muted;
  if (changed('border')) {
    variables['--desktop-line'] = palette.border;
    variables['--desktop-edge'] = palette.border;
  }
  if (changed('background')) {
    variables['--desktop-wallpaper-base'] = palette.background;
    variables['--desktop-wallpaper-tint'] = `rgba(${triple(palette.background)}, ${washes[mode]})`;
  }
  if (changed('accent')) {
    const action = filled(palette.accent);
    const [, chroma, hue] = lchOf(rgbOf(action));
    const bars = hexFromLch([0.3, Math.min(chroma * 0.6, 0.075), hue]);
    Object.assign(variables, {
      '--desktop-base-accent': palette.accent,
      '--desktop-base-preset-tint': palette.accent,
      '--desktop-base-action': action,
      '--desktop-base-action-rgb': triple(action),
      '--desktop-base-action-ink': white,
      ...(mode === 'light' && {
        '--desktop-base-chrome': `rgba(${triple(bars)}, 0.92)`,
        '--desktop-base-chrome-rgb': triple(bars),
        '--desktop-base-panel-dark': `rgba(${triple(bars)}, 0.97)`,
      }),
    });
  }
  if (mode === 'dark' && (changed('accent') || changed('raised'))) {
    const bars = triple(mixed(palette.raised, filled(palette.accent), 0.18));
    variables['--desktop-base-chrome'] = `rgba(${bars}, 0.94)`;
    variables['--desktop-base-chrome-rgb'] = bars;
    variables['--desktop-base-panel-dark'] = `rgba(${bars}, 0.98)`;
  }
  return variables;
}

export const isPalette = (value: unknown): value is Palette =>
  typeof value === 'object' &&
  value !== null &&
  Object.keys(value).length === paletteKeys.length &&
  paletteKeys.every((key) => isHex((value as Record<string, unknown>)[key]));
export const samePalette = (first: Palette, second: Palette) => paletteKeys.every((key) => first[key].toLowerCase() === second[key].toLowerCase());
