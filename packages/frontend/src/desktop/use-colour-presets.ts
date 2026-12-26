import { builtInPalettes, type ColourPreset, type Palette } from '@runtipi/common/schemas/colour-palette';
import {
  addPreset,
  automaticName,
  choosePreset,
  chosenPalettes,
  deletePreset,
  editPreset,
  editShown,
  maximumOwnPresets,
  noOwnColours,
  type OwnPreset,
  type PaletteChange,
  presetName,
  renamePreset,
  shownPreset,
} from '@runtipi/common/schemas/colour-presets';
import { useDesktopPreferences } from './preferences';

/** Everything somebody can do with colour presets. The assistant does the same on the server, with the same functions. */
export function useColourPresets() {
  const { preferences, update } = useDesktopPreferences();
  const { preset: base, colours, appearance } = preferences;
  const own = shownPreset(preferences);
  const isPlain = !appearance.wallpaperColours && !appearance.themeColour && !appearance.accent;
  const isFull = colours.presets.length >= maximumOwnPresets;
  const canEdit = Boolean(own) || !isFull;
  return {
    own,
    isFull,
    /** Changing a built-in preset makes a copy, which needs room. */
    canEdit,
    presets: colours.presets,
    name: presetName(own ?? base),
    palettes: chosenPalettes(preferences),
    usual: builtInPalettes(base),
    isShown: (choice: ColourPreset | OwnPreset) => isPlain && (typeof choice === 'string' ? !own && base === choice : own?.id === choice.id),
    choose: (choice: ColourPreset | OwnPreset) => update(choosePreset(preferences, choice)),
    edit: (change: PaletteChange) => {
      const manual = { ...preferences, appearance: { ...appearance, wallpaperColours: false } };
      update(canEdit ? editShown(manual, change) : { appearance: manual.appearance });
    },
    /** Copies what shows, and shows the copy. */
    add: (name: string, from?: Record<'light' | 'dark', Palette>) => {
      const added = addPreset(colours, { name, base, ...(from ?? chosenPalettes(preferences)) });
      update(choosePreset({ ...preferences, colours: added.colours }, added.preset));
    },
    rename: (preset: OwnPreset, name: string) => update({ colours: renamePreset(colours, preset.id, name).colours }),
    remove: (preset: OwnPreset) => update({ colours: deletePreset(colours, preset.id) }),
    /** A copy that Orbis named itself goes away, so that the original shows again. */
    reset: (preset: OwnPreset) => {
      if (preset.name === automaticName(preset.base))
        update(choosePreset({ ...preferences, colours: deletePreset(colours, preset.id) }, preset.base));
      else update({ colours: editPreset(colours ?? noOwnColours, preset.id, builtInPalettes(preset.base)).colours });
    },
  };
}
export type ColourPresets = ReturnType<typeof useColourPresets>;
