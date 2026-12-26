import type { Palette, PaletteMode } from '@runtipi/common/schemas/colour-palette';
import { colourPresetLabels, paletteKeys, palettesFrom, visibleColourPresets } from '@runtipi/common/schemas/colour-palette';
import {
  addPreset,
  automaticName,
  choosePreset,
  deletePreset,
  describeFixes,
  editPreset,
  findPreset,
  noOwnColours,
  type OwnPreset,
  type PaletteChange,
  PresetProblem,
  presetName,
  presetNames,
  readableChange,
  renamePreset,
  shownColours,
  shownPalettes,
  shownPreset,
} from '@runtipi/common/schemas/colour-presets';
import { inBoth, nameOfCopy, themePalettesFrom } from '@runtipi/common/schemas/theme/recolour';
import type { AgentApi } from './agent-api';
import { type ToolInput, ToolError } from './agent-input';
import type { Tool } from './agent-tools';
import { type Desk, pictures, readDesk, type State, stateOf } from './desk';
import { find, type Look, type Planned } from './desktop-tools';
import { colourState, type DeskTheme, learnColours, lookName } from './look-state';

type Input = Record<string, unknown>;
export type BuiltInPicture = (typeof pictures)[number] | 'match-colours';
export function hangPicture(preferences: State['preferences'], picture: BuiltInPicture) {
  preferences.wallpaperMode = picture === 'match-colours' ? 'theme' : 'custom';
  if (picture === 'match-colours') return;
  preferences.wallpaperPreset = picture;
  preferences.appearance ??= {};
  preferences.appearance.wallpaperImage = null;
}

const presetChoices = (desk: Desk) => presetNames(desk.preferences.colours).join(', ');
const themeChoices = (desk: Desk) => desk.themes.map(({ name }) => name).join(', ') || 'none installed';
const whatThereIs = (desk: Desk) => `Colour presets: ${presetChoices(desk)}. Themes: ${themeChoices(desk)}. Or default for the plain Orbis look.`;

function wearTheme(next: State, desk: Desk, theme: DeskTheme, wanted: unknown) {
  if (theme.problem) throw new ToolError(`${theme.name} cannot be used. ${theme.problem} Choose another one. ${whatThereIs(desk)}`);
  const usual = wanted === undefined || /^(standard|default|usual|normal)?$/i.test(String(wanted).trim());
  const scheme = usual ? undefined : find(wanted, theme.schemes);
  if (!usual && !scheme)
    throw new ToolError(
      `${theme.name} has ${theme.schemes.length ? `the colour schemes standard, ${theme.schemes.map(({ name }) => name).join(', ')}` : 'no other colour schemes, so leave out scheme'}. change_colours gives it colours of its own.`,
    );
  next.theme = { theme: theme.id, scheme: scheme?.id ?? null, mode: next.theme.theme === theme.id ? next.theme.mode : null };
}
/** Exactly what a press on the preset does. */
function wearPreset(next: State, choice: Parameters<typeof choosePreset>[1]) {
  Object.assign(next.preferences, choosePreset(next.preferences, choice));
  next.theme = { theme: null, scheme: null, mode: null };
}

const plainLook =
  /^(?:the |my )?(?:orbis|default|normal|original|standard|usual|built[- ]?in|plain|none)(?: orbis)?(?: (?:look|theme|colou?rs?|preset|appearance))?$/i;
async function chooseLook(desk: Desk, { look, scheme, mode }: Input): Promise<Planned> {
  const next = stateOf(desk);
  if (look === undefined && scheme === undefined && mode === undefined) throw new ToolError(`Say which look. ${whatThereIs(desk)}`);
  const wanted = String(look ?? '').trim();
  const { colours, preset } = desk.preferences;
  if (look !== undefined) {
    const isNamed = colours?.presets.some(({ name }) => name.toLowerCase() === wanted.toLowerCase());
    const choice = !isNamed && (!wanted || plainLook.test(wanted)) ? preset : findPreset(colours, wanted);
    if (choice) {
      if (scheme !== undefined) throw new ToolError(`${presetName(choice)} is a colour preset. Only a theme has schemes, so leave out scheme.`);
      wearPreset(next, choice);
    } else {
      const theme = find(wanted, desk.themes);
      if (!theme) throw new ToolError(`There is no look called "${wanted}". ${whatThereIs(desk)}`);
      wearTheme(next, desk, theme, scheme);
    }
  } else if (scheme !== undefined) {
    const theme = desk.themes.find(({ id }) => id === desk.theme.theme);
    if (!theme) throw new ToolError(`Only a theme has schemes, and none is in use. ${whatThereIs(desk)}`);
    wearTheme(next, desk, theme, scheme);
  }
  if (mode !== undefined) {
    if (next.theme.theme) next.theme.mode = mode as State['theme']['mode'];
    else {
      next.theme.mode = null;
      next.preferences.mode = mode as PaletteMode | 'system';
    }
  }
  if (next.theme.theme) return { next };
  return { next, note: `${next.preferences.wallpaperMode === 'custom' ? 'Wallpaper, bars' : 'Bars'} and Home stay as they are.` };
}

const mended = (fixes: ReturnType<typeof readableChange>['fixes']) =>
  fixes.length
    ? `Some colours were moved so that text stays readable. ${(['light', 'dark'] as const)
        .flatMap((mode) => {
          const words = describeFixes(fixes.filter((fix) => fix.mode === mode)).join(', ');
          return words ? [`${mode === 'light' ? 'Light' : 'Dark'}: ${words}`] : [];
        })
        .join('. ')}.`
    : undefined;
const joined = (...notes: (string | undefined)[]) => notes.filter(Boolean).join(' ') || undefined;
const problems = <T>(work: () => T) => {
  try {
    return work();
  } catch (error) {
    throw error instanceof PresetProblem ? new ToolError(error.message) : error;
  }
};
const over = (palettes: Record<PaletteMode, Palette>, { light, dark }: PaletteChange): PaletteChange => ({
  light: { ...palettes.light, ...light },
  dark: { ...palettes.dark, ...dark },
});
const named = (desk: Desk, wanted: unknown) => {
  const found = findPreset(desk.preferences.colours, String(wanted));
  if (!found) throw new ToolError(`There is no colour preset called "${wanted}". There are ${presetChoices(desk)}.`);
  return found;
};

async function recolourTheme(desk: Desk, change: PaletteChange, colour: unknown, api: AgentApi): Promise<Planned | null> {
  const id = desk.theme.theme;
  const theme = desk.themes.find((one) => one.id === id);
  if (!id || !theme) return null;
  const { scheme } = desk.theme;
  const shown = await learnColours(api, desk, desk.theme);
  if (!shown?.hasColours) return null;
  const next = stateOf(desk);
  // A theme that looks the same by day and by night takes the colours of either mode.
  const wanted = shown.modes.length === 1 ? inBoth(change, shown.modes[0]) : change;
  const start = typeof colour === 'string' ? themePalettesFrom(shown.palettes, colour) : shown.palettes;
  const { palettes: painted, fixes } = readableChange(shown.palettes, over(start, wanted), true);
  const seen = fixes.filter(({ mode }) => shown.modes.includes(mode));
  if (theme.isCopy) {
    next.recolour = { ...next.recolour, [id]: painted };
    return { next, note: joined(mended(seen), 'The wallpaper follows when the theme has one that fits. Icons keep their colours.') };
  }
  const copy = nameOfCopy(
    theme,
    desk.themes.map((one) => one.id),
  );
  next.copy = { ...copy, from: id, scheme };
  next.recolour = { ...next.recolour, [copy.id]: painted };
  next.theme = { theme: copy.id, scheme: null, mode: desk.theme.mode };
  return {
    next,
    note: joined(
      mended(seen),
      `${theme.name} stays as it was. These colours are in ${copy.name}, which stays in your themes. The wallpaper follows when the theme has one that fits. Icons keep their colours.`,
    ),
  };
}

async function changeColours(desk: Desk, input: Input, api: AgentApi): Promise<Planned> {
  const { colour, light, dark, name, preset, wallpaper } = input;
  const change = { ...(light !== undefined && { light }), ...(dark !== undefined && { dark }) } as PaletteChange;
  if (colour === undefined && !Object.keys(change).length)
    throw new ToolError('Give colour for a whole new palette, or light and dark with the colours that change. get_look shows the ones in use.');
  if (preset === undefined) {
    const themed = await recolourTheme(desk, change, colour, api);
    if (themed) return themed;
  }
  const next = stateOf(desk);
  const { preferences } = next;
  if (preset !== undefined) wearPreset(next, named(desk, preset));
  const own = shownPreset(preferences);
  const before = shownPalettes(preferences);
  const start = typeof colour === 'string' ? palettesFrom(colour) : before;
  const { palettes, fixes } = readableChange(before, over(start, change));
  const called = typeof name === 'string' ? name.trim() : undefined;
  // One whole new colour never paints over an own preset that somebody made.
  const inPlace = own && (called === undefined ? colour === undefined : called.toLowerCase() === own.name.toLowerCase());
  const colours = preferences.colours ?? noOwnColours;
  const made = problems(() =>
    inPlace
      ? editPreset(colours, own.id, palettes)
      : addPreset(colours, {
          name: called || (colour === undefined && !own ? automaticName(preferences.preset) : 'My colours'),
          base: preferences.preset,
          ...palettes,
        }),
  );
  Object.assign(preferences, choosePreset({ ...preferences, colours: made.colours }, made.preset));
  // A whole new look takes its picture along, but never a photo that somebody chose.
  const hasPhoto = preferences.wallpaperMode === 'custom' && Boolean(preferences.appearance?.wallpaperImage);
  const picture = wallpaper ?? (colour === undefined || hasPhoto ? 'keep' : 'match-colours');
  if (picture !== 'keep') hangPicture(preferences, picture as BuiltInPicture);
  return {
    next,
    note: joined(
      mended(fixes),
      hasPhoto && wallpaper === undefined && colour !== undefined
        ? 'The own photo stays as wallpaper. wallpaper:"match-colours" changes that too.'
        : undefined,
      inPlace ? undefined : `Saved as the preset "${made.preset.name}". ${presetName(own ?? preferences.preset)} is still there.`,
    ),
  };
}

function changePresets(desk: Desk, { preset, do: does, name }: Input): Planned {
  const next = stateOf(desk);
  const { preferences } = next;
  const colours = preferences.colours ?? noOwnColours;
  const found = named(desk, preset);
  const own = typeof found === 'string' ? null : found;
  const shown = shownPreset(preferences);
  if (does === 'duplicate') {
    const palettes = own ?? shownPalettes({ preset: found as (typeof visibleColourPresets)[number] });
    const { light, dark } = palettes;
    const base = own?.base ?? (found as OwnPreset['base']);
    preferences.colours = problems(() => addPreset(colours, { name: String(name ?? presetName(found)), base, light, dark })).colours;
    return { next, note: 'It is not in use yet. choose_look shows it.' };
  }
  if (!own)
    throw new ToolError(
      `${presetName(found)} is built in and stays as it is. duplicate makes a copy, and change_colours changes its colours in one.`,
    );
  if (does === 'rename') {
    if (typeof name !== 'string') throw new ToolError('Give the new name.');
    preferences.colours = problems(() => renamePreset(colours, own.id, name)).colours;
    return { next };
  }
  preferences.colours = deletePreset(colours, own.id);
  if (shown?.id !== own.id) return { next };
  Object.assign(preferences, choosePreset(preferences, own.base));
  return { next, note: `${colourPresetLabels[own.base]}, which it was made from, shows instead.` };
}

const hex = { type: 'string', pattern: '^#[0-9a-fA-F]{6}$' } as const;
const palette = {
  type: 'object',
  properties: Object.fromEntries(paletteKeys.map((key) => [key, hex])),
} satisfies ToolInput[string];
const text = { type: 'string', maxLength: 80 } as const;

export const lookChanging: Record<string, Look> = {
  choose_look: {
    title: 'Choose the look',
    description:
      'Switch to a colour preset or an installed theme by its name, always with its clean colours. {look:"Graphite"}, {look:"Orbis XP", scheme:"Olive"}, {look:"default"} for the plain Orbis look, or {mode:"dark"} alone. get_look lists what there is. To take a change back use its undo instead.',
    input: {
      look: { ...text, description: 'Preset or theme by name, or default' },
      scheme: { ...text, description: 'Colour scheme of the theme by name, or standard' },
      mode: { type: 'string', enum: ['light', 'dark', 'system'] },
    },
    plan: chooseLook,
  },
  change_colours: {
    title: 'Change the colours',
    description:
      'Own colours for what is showing now, in one step and without a theme draft. {colour:"#7c3aed", name:"Purple"} recolours everything at once: panels, bars, text, accents and the wallpaper, light and dark. One call is enough for "make it purple". {dark:{accent:"#a78bfa"}} changes only that. Orbis keeps text readable. A built-in preset or theme stays as it is and a copy gets the colours.',
    input: {
      colour: { ...hex, description: 'One colour as hex, for "make it purple"' },
      name: {
        type: 'string',
        maxLength: 40,
        description: 'What to call the new preset, such as Purple. The name of an own preset changes that one.',
      },
      light: { ...palette, description: 'Single colours of the light palette as hex. raised is behind fields and bars, muted is quiet text.' },
      dark: { ...palette, description: 'Single colours of the dark palette as hex' },
      preset: { ...text, description: 'Start from this preset instead of what is showing' },
      wallpaper: {
        type: 'string',
        enum: [...pictures, 'match-colours', 'keep'],
        description: 'Left out, a whole new colour brings a matching one and only an own photo stays',
      },
    },
    plan: changeColours,
  },
  change_colour_presets: {
    title: 'Change the colour presets',
    description:
      'Rename, duplicate or delete an own colour preset. {preset:"Purple", do:"rename", name:"Violet"}. Built-in ones can only be duplicated.',
    input: {
      preset: { ...text, description: 'Preset by name' },
      do: { type: 'string', enum: ['rename', 'duplicate', 'delete'] },
      name: { type: 'string', maxLength: 40, description: 'The new name' },
    },
    required: ['preset', 'do'],
    plan: changePresets,
  },
};

export const lookReading: Record<string, Omit<Tool, 'access'>> = {
  get_look: {
    prepares: true,
    title: 'Look at the colours and the theme',
    description:
      'Which theme, colour preset, mode and palettes are really showing now, and every look that can be chosen. Change it with choose_look or change_colours.',
    run: async (_input, { api }) => {
      const desk = await readDesk(api);
      const { preferences, theme, themes } = desk;
      const { modes, ...shown } = colourState(desk, desk);
      const worn = themes.find(({ id }) => id === theme.theme);
      return {
        showing: lookName(desk, desk),
        mode: theme.mode ?? preferences.mode,
        colours: modes,
        ...(worn
          ? { theme: { id: worn.id, name: worn.name, scheme: theme.scheme ?? 'standard' }, preset_without_theme: shownColours(preferences) }
          : { preset: presetName(shownPreset(preferences) ?? preferences.preset) }),
        ...(shown.wallpaper && { wallpaper: shown.wallpaper.name }),
        ...(shown.theme && !worn?.isCopy && { changing_colours: 'makes a copy of the theme' }),
        can_choose: {
          default: 'The plain Orbis look',
          own_presets: (preferences.colours?.presets ?? []).map(({ name }) => name),
          presets: visibleColourPresets.map((preset) => colourPresetLabels[preset]),
          themes: themes.map(({ name, schemes, problem }) => ({
            name,
            ...(schemes.length && { schemes: schemes.map((scheme) => scheme.name) }),
            ...(problem && { problem }),
          })),
        },
      };
    },
  },
};
