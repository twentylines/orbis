import { hueDistance, lchOf, rgbOf } from '../colour-maths.js';
import type { Palette } from '../colour-palette.js';
import { mergeTokens, type ThemeManifest } from './manifest.js';

/** A wallpaper that comes with a theme, and the colours it was drawn for. */
export type ThemePicture = { name: string; wallpaper: string; accent: string; background: string };
const grey = 0.04;

/** Whether a main colour is another one than before, not only a shade of it. */
export function hasLeft(before: string, after: string) {
  const [[, was, from], [, is, to]] = [lchOf(rgbOf(before)), lchOf(rgbOf(after))];
  return was < grey || is < grey ? was < grey !== is < grey : hueDistance(from, to) > 0.4;
}

/** The wallpapers of a theme and of its colour schemes. */
export function themePictures(manifest: Pick<ThemeManifest, 'tokens' | 'dark' | 'schemes' | 'wallpaper'>): ThemePicture[] {
  const isColour = (value: unknown): value is string => typeof value === 'string' && /^#[\da-f]{6}$/i.test(value);
  return [null, ...manifest.schemes].flatMap((scheme) => {
    const { accent, background } = mergeTokens(manifest, scheme?.id ?? null).light;
    const wallpaper = scheme?.wallpaper ?? manifest.wallpaper;
    if (!wallpaper || !isColour(accent) || (scheme && wallpaper === manifest.wallpaper)) return [];
    return [{ name: scheme?.name ?? 'Standard', wallpaper, accent, background: isColour(background) ? background : accent }];
  });
}

/** Blue and what is next to it. A sky in it looks wrong behind purple, pink or red, although purple is not far from blue. */
const isBlue = (hue: number) => hueDistance(hue, 4.3) < 0.66;
/** The wallpaper that goes with new colours: the usual one for its own colour, then the nearest one, then a quiet one, or the usual one. */
export function pictureFor(pictures: readonly ThemePicture[], own: string, from: Palette, to: Palette): string {
  if (!hasLeft(from.accent, to.accent) || !pictures.some(({ wallpaper }) => wallpaper === own)) return own;
  const [, chroma, hue] = lchOf(rgbOf(to.accent));
  const known = pictures.map(({ wallpaper, accent, background }) => {
    const of = lchOf(rgbOf(accent))[2];
    const away = hueDistance(hue, of);
    return { wallpaper, strength: lchOf(rgbOf(background))[1], away, fits: away < 0.4 || (away < 1.15 && isBlue(hue) === isBlue(of)) };
  });
  const near = known.filter(({ strength, fits }) => chroma >= grey && strength >= 0.06 && fits).sort((a, b) => a.away - b.away)[0];
  const quiet = known.filter(({ strength }) => strength < 0.06).sort((a, b) => a.strength - b.strength)[0];
  return (near ?? quiet)?.wallpaper ?? own;
}
