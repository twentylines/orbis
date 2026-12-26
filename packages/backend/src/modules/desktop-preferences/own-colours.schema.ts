import { colourPresets, paletteKeys } from '@runtipi/common/schemas/colour-palette';
import { isOwnColours, maximumOwnPresets, maximumPresetName } from '@runtipi/common/schemas/colour-presets';
import { type } from 'arktype';

const colour = type(/^#[0-9a-fA-F]{6}$/).describe('a colour such as "#7c3aed"');
type Fields<Names extends readonly string[]> = { [Name in Names[number]]: typeof colour };
export const paletteSchema = type(Object.fromEntries(paletteKeys.map((key) => [key, colour])) as Fields<typeof paletteKeys>).onUndeclaredKey(
  'reject',
);
const ownPresetSchema = type({
  id: 'string',
  name: `1 <= string <= ${maximumPresetName}`,
  base: type.enumerated(...colourPresets),
  wallpaper: type.enumerated(...colourPresets),
  light: paletteSchema,
  dark: paletteSchema,
}).onUndeclaredKey('reject');
export const ownColoursSchema = type({ chosen: 'string | null', presets: ownPresetSchema.array().atMostLength(maximumOwnPresets) })
  .onUndeclaredKey('reject')
  .narrow((value) => isOwnColours(value));

const someColours = type(
  Object.fromEntries(paletteKeys.map((key) => [`${key}?`, colour])) as { [Name in (typeof paletteKeys)[number] as `${Name}?`]: typeof colour },
).onUndeclaredKey('reject');
export const paletteChangeSchema = type({ 'light?': someColours, 'dark?': someColours }).onUndeclaredKey('reject');
