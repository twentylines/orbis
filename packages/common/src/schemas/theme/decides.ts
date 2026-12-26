import { hexLuminance, mergeTokens, type ThemeManifest } from './manifest.js';

/** What a theme can take over from the look of Orbis. Whatever it does not bring itself stays a choice of the account. */
export const lookParts = {
  palette: 'Colours: presets, own colours and black for OLED screens.',
  mode: 'Light and dark.',
  wallpaper: 'The picture behind everything and how it lies.',
  glass: 'Whether anything shows through.',
  bars: 'The bars and menus around the pages.',
  spacing: 'How far things stand apart.',
} as const;
export type LookPart = keyof typeof lookParts;

const colours = ['accent', 'background', 'chrome', 'ink', 'surface'] as const;
/** Its rules for dark, before and after Orbis wrote its selectors out. */
const dark = /\[(?:data-desktop-mode="dark"|dark)\]/;

/** Which of the two a theme with one mode only is, by what its pages stand on. */
export const modeOfSurface = (surface: string): 'light' | 'dark' => ((hexLuminance(surface) ?? 1) > 0.18 ? 'light' : 'dark');

export type Decided = { parts: LookPart[]; mode: 'light' | 'dark' | null };
/** What this theme decides with this colour scheme. `mode` is the only one it has. */
export function decidedBy(
  manifest: Pick<ThemeManifest, 'tokens' | 'dark' | 'schemes' | 'limits' | 'wallpaper'>,
  { css, scheme, windows }: { css: string; scheme: string | null; windows: boolean },
): Decided {
  const tokens = mergeTokens(manifest, scheme);
  const palette = colours.some((name) => tokens.light[name] !== undefined);
  const chosen = manifest.schemes.find(({ id }) => id === scheme);
  const own = Object.keys(tokens.dark).length > 0;
  const both = own ? colours.some((name) => (tokens.dark[name] ?? tokens.light[name]) !== tokens.light[name]) : dark.test(css);
  const surface = tokens.light.surface ?? tokens.light.background;
  const single = palette && !both && hexLuminance(surface) !== null;
  const parts: Record<LookPart, boolean> = {
    palette,
    mode: single,
    wallpaper: Boolean(chosen?.wallpaper ?? manifest.wallpaper) || tokens.light.background !== undefined,
    glass: tokens.light.glass === false,
    bars: windows,
    spacing: manifest.limits?.gap !== undefined,
  };
  return {
    parts: (Object.keys(parts) as LookPart[]).filter((part) => parts[part]),
    mode: single ? modeOfSurface(String(surface)) : null,
  };
}

/** Which saved preferences belong to a part. Everything else works with every look. */
const preferences: Record<LookPart, readonly string[]> = {
  palette: [
    'preset',
    'appearance.themeColour',
    'appearance.accent',
    'appearance.wallpaperColours',
    'appearance.oledDark',
    'appearance.materialMode',
    'appearance.surfaceOpacity',
    'appearance.chromeOpacity',
    'appearance.dockOpacity',
    'appearance.glassBlur',
    'appearance.chromeBlur',
    'appearance.glassTint',
  ],
  mode: ['mode'],
  wallpaper: [
    'wallpaper',
    'wallpaperMode',
    'wallpaperPreset',
    'appearance.wallpaperImage',
    'appearance.wallpaperFit',
    'appearance.wallpaperX',
    'appearance.wallpaperY',
    'appearance.wallpaperDim',
    'appearance.wallpaperBlur',
  ],
  glass: ['appearance.transparency', 'appearance.lightMaterial', 'appearance.darkMaterial'],
  bars: ['appearance.dockSize', 'appearance.dockAutoHide', 'appearance.dockCompactOnScroll'],
  spacing: ['density'],
};
type Tree = Record<string, unknown>;
const isTree = (value: unknown): value is Tree => typeof value === 'object' && value !== null && !Array.isArray(value);
const pathsOf = (parts: readonly LookPart[]) => parts.flatMap((part) => preferences[part]).map((path) => path.split('.'));

/** The preferences without what the theme decides. */
export function withoutDecided(saved: Tree, parts: readonly LookPart[]): Tree {
  const shown = structuredClone(saved);
  for (const path of pathsOf(parts)) {
    const name = path.at(-1) ?? '';
    const inside = path.length > 1 ? shown[path[0] ?? ''] : shown;
    if (isTree(inside)) delete inside[name];
  }
  return shown;
}
/** What was sent, with everything the theme decides as it was saved. It is there again when the theme goes. */
export function withSaved(sent: Tree, saved: Tree, parts: readonly LookPart[]): Tree {
  const next = structuredClone(sent);
  for (const path of pathsOf(parts)) {
    const name = path.at(-1) ?? '';
    const [from, to] = path.length > 1 ? [saved[path[0] ?? ''], next[path[0] ?? '']] : [saved, next];
    if (!isTree(from) || !isTree(to)) continue;
    if (Object.hasOwn(from, name)) to[name] = structuredClone(from[name]);
    else delete to[name];
  }
  return next;
}
