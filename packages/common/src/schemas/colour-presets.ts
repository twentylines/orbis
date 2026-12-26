import { isHex, mixed } from './colour-maths.js';
import {
  builtInPalettes,
  colourPresetLabels,
  colourPresets,
  isPalette,
  type ColourPreset,
  type Palette,
  type PaletteFix,
  type PaletteKey,
  type PaletteMode,
  paletteKeys,
  readablePalette,
  samePalette,
  visibleColourPresets,
  wallpaperFor,
} from './colour-palette.js';

/** An own preset. `base` is the built-in one it came from, which an Orbis without own presets shows instead. */
export type OwnPreset = { id: string; name: string; base: ColourPreset; wallpaper: ColourPreset; light: Palette; dark: Palette };
export type OwnColours = { chosen: string | null; presets: OwnPreset[] };
export const maximumOwnPresets = 24;
export const maximumPresetName = 40;
export const noOwnColours: OwnColours = { chosen: null, presets: [] };

const isPreset = (value: unknown): value is ColourPreset => colourPresets.some((preset) => preset === value);
const isPresetId = (value: unknown): value is string => typeof value === 'string' && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(value) && value.length <= 60;
// biome-ignore lint/suspicious/noControlCharactersInRegex: invisible and direction characters can make a name look like another one.
const hidden = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/;
const isPresetName = (value: unknown): value is string =>
  typeof value === 'string' && value === value.trim() && value.length >= 1 && value.length <= maximumPresetName && !hidden.test(value);
const isOwnPreset = (value: unknown): value is OwnPreset => {
  if (typeof value !== 'object' || value === null || Object.keys(value).length !== 6) return false;
  const { id, name, base, wallpaper, light, dark } = value as Record<string, unknown>;
  return isPresetId(id) && isPresetName(name) && isPreset(base) && isPreset(wallpaper) && isPalette(light) && isPalette(dark);
};
export const isOwnColours = (value: unknown): value is OwnColours => {
  if (typeof value !== 'object' || value === null || Object.keys(value).length !== 2) return false;
  const { chosen, presets } = value as Record<string, unknown>;
  if (!Array.isArray(presets) || presets.length > maximumOwnPresets || !presets.every(isOwnPreset)) return false;
  const names = new Set(presets.map(({ name }) => name.toLowerCase()));
  if (names.size !== presets.length || new Set(presets.map(({ id }) => id)).size !== presets.length) return false;
  return chosen === null || presets.some(({ id }) => id === chosen);
};

type Chosen = { accent?: string | null | undefined; themeColour?: string | null | undefined; wallpaperColours?: boolean | undefined };
export type ColourChoice<Appearance extends Chosen = Chosen> = {
  preset: ColourPreset;
  appearance?: Appearance | undefined;
  colours?: OwnColours | undefined;
};

/** The own preset that shows. A built-in one chosen in an Orbis without own presets comes first. */
export function shownPreset({ preset, colours }: Pick<ColourChoice, 'preset' | 'colours'>): OwnPreset | null {
  return colours?.presets.find(({ id, base }) => id === colours.chosen && base === preset) ?? null;
}

/** The one way to choose a preset, for a person and for the assistant. It always gives exactly its clean colours. */
export function choosePreset<Appearance extends Chosen>(current: ColourChoice<Appearance>, choice: ColourPreset | OwnPreset) {
  const own = typeof choice === 'string' ? null : choice;
  return {
    preset: own ? own.base : (choice as ColourPreset),
    colours: { chosen: own?.id ?? null, presets: current.colours?.presets ?? [] } as OwnColours,
    appearance: { ...current.appearance, themeColour: null, accent: null, wallpaperColours: false } as Appearance,
  };
}

/** Colours from a backup come first. Presets made since then stay as well. */
export function joinedOwnColours(current: OwnColours, saved: OwnColours = noOwnColours): OwnColours {
  const isKnown = ({ id, name }: OwnPreset) => saved.presets.some((one) => one.id === id || one.name.toLowerCase() === name.toLowerCase());
  return { chosen: saved.chosen, presets: [...saved.presets, ...current.presets.filter((one) => !isKnown(one))].slice(0, maximumOwnPresets) };
}

/** What the older two colour settings made of a preset, so that editing goes on from what is on the screen. */
function withEarlierColours(palettes: Record<PaletteMode, Palette>, appearance: Chosen = {}): Record<PaletteMode, Palette> {
  const { themeColour, accent } = appearance;
  if (!isHex(themeColour) && !isHex(accent)) return palettes;
  const next = { light: { ...palettes.light }, dark: { ...palettes.dark } };
  for (const mode of ['light', 'dark'] as const) {
    if (isHex(themeColour)) {
      const surface = mixed(themeColour, mode === 'dark' ? '#000000' : '#ffffff', mode === 'dark' ? 0.84 : 0.88);
      Object.assign(next[mode], {
        surface,
        raised: mode === 'dark' ? mixed(surface, '#000000', 0.55) : surface,
        text: mixed(themeColour, mode === 'dark' ? '#ffffff' : '#000000', mode === 'dark' ? 0.95 : 0.85),
        border: mixed(surface, themeColour, 0.3),
        background: mode === 'dark' ? next.dark.background : mixed(surface, themeColour, 0.2),
        accent: themeColour.toLowerCase(),
      });
    }
    if (isHex(accent)) next[mode].accent = accent.toLowerCase();
    next[mode] = readablePalette(next[mode], mode).palette;
  }
  return next;
}

export function shownPalettes(current: ColourChoice): Record<PaletteMode, Palette> {
  const own = shownPreset(current);
  return withEarlierColours(own ? { light: own.light, dark: own.dark } : builtInPalettes(current.preset), current.appearance);
}

function freeName(wanted: string, taken: readonly string[]) {
  const used = new Set([...taken, ...colourPresets.map((preset) => colourPresetLabels[preset])].map((name) => name.toLowerCase()));
  const start = wanted.trim().slice(0, maximumPresetName).trim() || 'My colours';
  for (let number = 1; ; number += 1) {
    const end = number === 1 ? '' : ` ${number}`;
    const name = `${start.slice(0, maximumPresetName - end.length).trim()}${end}`;
    if (!used.has(name.toLowerCase())) return name;
  }
}
function freeId(name: string, taken: readonly string[]) {
  const start =
    name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 50)
      .replace(/-+$/, '') || 'colours';
  for (let number = 1; ; number += 1) {
    const id = number === 1 ? start : `${start}-${number}`;
    if (!taken.includes(id)) return id;
  }
}

export class PresetProblem extends Error {}
const full = () => new PresetProblem(`You can keep up to ${maximumOwnPresets} own presets. Delete one first.`);

/** Adds a preset. The name and the id get a number when they are taken. */
export function addPreset(kept: OwnColours | undefined, wanted: { name: string; base: ColourPreset; light: Palette; dark: Palette }) {
  const colours = kept ?? noOwnColours;
  if (colours.presets.length >= maximumOwnPresets) throw full();
  const name = freeName(
    wanted.name,
    colours.presets.map((preset) => preset.name),
  );
  const id = freeId(
    name,
    colours.presets.map((preset) => preset.id),
  );
  const preset: OwnPreset = {
    id,
    name,
    base: wanted.base,
    wallpaper: wallpaperFor(wanted.base, wanted.light),
    light: wanted.light,
    dark: wanted.dark,
  };
  return { preset, colours: { chosen: colours.chosen, presets: [...colours.presets, preset] } };
}

const replaced = (colours: OwnColours, next: OwnPreset): OwnColours => ({
  ...colours,
  presets: colours.presets.map((preset) => (preset.id === next.id ? next : preset)),
});

export type PaletteChange = Partial<Record<PaletteMode, Partial<Record<PaletteKey, string>>>>;
const merged = (palettes: Record<PaletteMode, Palette>, change: PaletteChange) => ({
  light: { ...palettes.light, ...change.light },
  dark: { ...palettes.dark, ...change.dark },
});

/** The colours after a change, moved where they could not be read. A mode that nobody touched stays as it is. */
export function readableChange(before: Record<PaletteMode, Palette>, change: PaletteChange, isTheme = false) {
  const wanted = merged(before, change);
  const fixes: (PaletteFix & { mode: PaletteMode })[] = [];
  const one = (mode: PaletteMode) => {
    if (samePalette(wanted[mode], before[mode])) return before[mode];
    const readable = readablePalette(wanted[mode], isTheme ? undefined : mode);
    fixes.push(...readable.fixes.map((fix) => ({ ...fix, mode })));
    return readable.palette;
  };
  return { palettes: { light: one('light'), dark: one('dark') }, fixes };
}

/** What Orbis calls the copy of a built-in preset that somebody changed. */
export const automaticName = (preset: ColourPreset) => `${colourPresetLabels[preset]} (edited)`;

/** Changes colours of what shows. A built-in preset stays as it is, and the change goes into a copy of it. */
export function editShown<Appearance extends Chosen>(current: ColourChoice<Appearance>, change: PaletteChange) {
  const own = shownPreset(current);
  const { light, dark } = merged(shownPalettes(current), change);
  if (own) {
    const next = { ...own, light, dark, wallpaper: wallpaperFor(own.base, light) };
    return choosePreset({ ...current, colours: replaced(current.colours ?? noOwnColours, next) }, next);
  }
  const { preset, colours } = addPreset(current.colours, {
    name: automaticName(current.preset),
    base: current.preset,
    light,
    dark,
  });
  return choosePreset({ ...current, colours }, preset);
}

export function editPreset(colours: OwnColours, id: string, change: PaletteChange) {
  const found = colours.presets.find((preset) => preset.id === id);
  if (!found) throw new PresetProblem('This preset is no longer there.');
  const { light, dark } = merged(found, change);
  const preset = { ...found, light, dark, wallpaper: wallpaperFor(found.base, light) };
  return { preset, colours: replaced(colours, preset) };
}

export function renamePreset(colours: OwnColours, id: string, wanted: string) {
  const found = colours.presets.find((preset) => preset.id === id);
  if (!found) throw new PresetProblem('This preset is no longer there.');
  const name = wanted.trim();
  if (!isPresetName(name)) throw new PresetProblem(`Use a name between 1 and ${maximumPresetName} characters.`);
  if (found.name === name) return { preset: found, colours };
  const others = colours.presets.filter((preset) => preset !== found).map((preset) => preset.name);
  if (freeName(name, others) !== name) throw new PresetProblem(`There is already a preset called "${name}". Choose another name.`);
  const preset = { ...found, name };
  return { preset, colours: replaced(colours, preset) };
}

/** Without the preset that shows, the built-in one it came from shows. */
export const deletePreset = (colours: OwnColours, id: string): OwnColours => ({
  chosen: colours.chosen === id ? null : colours.chosen,
  presets: colours.presets.filter((preset) => preset.id !== id),
});

const plain = (name: string) =>
  name
    .toLowerCase()
    .replace(/\b(?:the|my|colou?rs?|presets?|palettes?|themes?|looks?)\b/g, ' ')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
/** A preset by the name somebody uses for it. An own one comes first. */
export function findPreset(colours: OwnColours | undefined, name: string): ColourPreset | OwnPreset | null {
  const wanted = name.trim().toLowerCase();
  const own = colours?.presets ?? [];
  const loose = plain(name);
  return (
    own.find((preset) => preset.id === wanted || preset.name.toLowerCase() === wanted) ??
    colourPresets.find((preset) => preset === wanted || colourPresetLabels[preset].toLowerCase() === wanted) ??
    (loose ? (own.find((preset) => plain(preset.name) === loose) ?? colourPresets.find((preset) => plain(preset) === loose)) : undefined) ??
    null
  );
}

export const presetName = (choice: ColourPreset | OwnPreset) => (typeof choice === 'string' ? colourPresetLabels[choice] : choice.name);

/** What the colours on the screen really are, in words. */
export function shownColours(current: ColourChoice): string {
  const own = shownPreset(current);
  const name = presetName(own ?? current.preset);
  const { wallpaperColours, themeColour, accent } = current.appearance ?? {};
  if (wallpaperColours) return `Colours taken from the wallpaper, over ${name}`;
  const over = [themeColour && `own theme colour ${themeColour}`, accent && `own accent ${accent}`].filter(Boolean).join(' and ');
  const made = own ? `${name} (own preset, made from ${colourPresetLabels[own.base]})` : name;
  return over ? `${made} with ${over}` : made;
}

export const presetNames = (colours?: OwnColours) => [...(colours?.presets.map(({ name }) => name) ?? []), ...visibleColourPresets.map(presetName)];
export const isChanged = (own: OwnPreset) => {
  const usual = builtInPalettes(own.base);
  return !samePalette(own.light, usual.light) || !samePalette(own.dark, usual.dark);
};

export const paletteLabels: Record<PaletteKey, string> = {
  accent: 'Main colour',
  background: 'Background',
  surface: 'Surface',
  raised: 'Raised',
  text: 'Text',
  muted: 'Muted',
  border: 'Border',
};
export const describeFixes = (fixes: readonly PaletteFix[]) => fixes.map(({ key, from, to }) => `${paletteLabels[key]}: ${from} became ${to}`);
export { paletteKeys };
