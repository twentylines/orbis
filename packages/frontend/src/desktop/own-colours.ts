import { type PaletteMode, paletteVariables, wallpaperTint } from '@runtipi/common/schemas/colour-palette';
import { type ColourChoice, shownPreset } from '@runtipi/common/schemas/colour-presets';

export const ownColoursKey = 'orbis-own-colours-v1';
export const ownColourNames = [
  '--desktop-base-surface',
  '--desktop-base-raised',
  '--desktop-base-ink',
  '--desktop-base-muted',
  '--desktop-line',
  '--desktop-edge',
  '--desktop-wallpaper-base',
  '--desktop-wallpaper-tint',
  '--desktop-wallpaper-hue',
  '--desktop-base-accent',
  '--desktop-base-preset-tint',
  '--desktop-base-action',
  '--desktop-base-action-rgb',
  '--desktop-base-action-ink',
  '--desktop-base-chrome',
  '--desktop-base-chrome-rgb',
  '--desktop-base-panel-dark',
] as const;

type Painted = Record<PaletteMode, Record<string, string>>;

type Current = Pick<ColourChoice, 'preset' | 'colours'> & { wallpaperMode?: 'theme' | 'custom' };
export function ownColourVariables(current: Current): Painted | null {
  const own = shownPreset(current);
  if (!own) return null;
  const hue = current.wallpaperMode === 'custom' ? null : wallpaperTint(own.wallpaper, own.light);
  const picture = hue ? { '--desktop-wallpaper-hue': hue } : undefined;
  return {
    light: { ...paletteVariables(own.base, 'light', own.light), ...picture },
    dark: { ...paletteVariables(own.base, 'dark', own.dark), ...picture },
  };
}

export function paintOwnColours(root: HTMLElement, colours: Record<string, string> = {}) {
  for (const name of ownColourNames) {
    const value = colours[name];
    if (value) root.style.setProperty(name, value);
    else root.style.removeProperty(name);
  }
}

/** The first paint has no time to work the colours out, so it finds them here. */
export function rememberOwnColours(current: Current) {
  const painted = ownColourVariables(current);
  if (painted) localStorage.setItem(ownColoursKey, JSON.stringify({ id: current.colours?.chosen, ...painted }));
  else localStorage.removeItem(ownColoursKey);
}

/** This function is also embedded before hydration; keep it self-contained. */
export function paintRememberedColours(raw: string | null, chosen: unknown, mode: string, names: readonly string[]) {
  try {
    const saved = raw && raw.length < 8192 ? JSON.parse(raw) : null;
    if (!saved || !chosen || saved.id !== chosen) return;
    const colours = mode === 'dark' ? saved.dark : saved.light;
    for (const name of names) {
      const value = colours?.[name];
      if (typeof value === 'string' && /^(#[0-9a-f]{6}|rgba\([\d., ]{5,40}\)|[\d, ]{5,20})$/i.test(value))
        document.documentElement.style.setProperty(name, value);
    }
  } catch {
    // The built-in preset stays until Orbis has loaded.
  }
}
