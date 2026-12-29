import type { ServerColour, ServerPicture } from '@runtipi/common/schemas/cluster';
import type { DesktopPreferences } from '@/desktop/preferences';
import { presetLabels, presetWallpaperColours, type ThemePreset } from '@/desktop/wallpaper-presets';

export const setupLooks = ['frost', 'ocean', 'forest', 'amber', 'burgundy', 'graphite'] as const satisfies ThemePreset[];
/** Light enough for dark text on it, on every wallpaper. */
const tints: Partial<Record<ThemePreset, string>> = {
  frost: '#b5d0c4',
  ocean: '#a9c8e6',
  forest: '#b0d3b8',
  amber: '#ecd58a',
  burgundy: '#eeb0bd',
  graphite: '#cdd0d6',
};
export const lookColours = (preset: ThemePreset) => ({
  theme: presetWallpaperColours[preset].themeColour,
  tint: tints[preset] ?? `color-mix(in srgb, ${presetWallpaperColours[preset].themeColour} 45%, white)`,
});
export const lookName = (preset: ThemePreset) => presetLabels[preset];
export const anyLook = (chance = Math.random()) => setupLooks[Math.floor(chance * setupLooks.length)] ?? 'frost';

export const setupModes: { mode: DesktopPreferences['mode']; label: string }[] = [
  { mode: 'dark', label: 'Dark' },
  { mode: 'light', label: 'Light' },
  { mode: 'system', label: 'System' },
];
/** `left` and `right` are the empty sides of the picture, out of 48, so that its visible edge lines up with the text. */
export const setupDevices: { device: ServerPicture; label: string; left: number; right: number }[] = [
  { device: 'server', label: 'Server', left: 2, right: 2 },
  { device: 'tower', label: 'Tower', left: 12, right: 12 },
  { device: 'mini', label: 'Mini PC', left: 3, right: 3 },
  { device: 'nas', label: 'NAS', left: 5, right: 5 },
  { device: 'laptop', label: 'Laptop', left: 2, right: 2 },
  { device: 'desktop', label: 'Desktop', left: 3, right: 3 },
  { device: 'board', label: 'Small board', left: 3, right: 0 },
  { device: 'home', label: 'Home', left: 3, right: 3 },
];
export type Picture = { device: ServerPicture; colour: ServerColour };
