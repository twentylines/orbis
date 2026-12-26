import type { DesktopAppearance, DesktopMaterial } from '@runtipi/common/schemas/desktop-appearance';
import { applyAppearanceRuntime } from './appearance-runtime';
import { resolveColourMode } from './colour-mode';
import { ownColourNames, ownColoursKey, paintRememberedColours } from './own-colours';
import { resolveWallpaperKey, themePresets, type ThemePreset, type WallpaperChoice } from './wallpaper-presets';

// Legacy material overrides were shared and carry no mode provenance. Keep them
// in Dark, even if the last selected mode was Light. The shared device/solid
// preference still applies until a mode has its own transparency selection.
// This function is also embedded before hydration.
export function desktopMaterialForMode(appearance: Partial<DesktopAppearance>, mode: 'light' | 'dark'): Required<DesktopMaterial> {
  const scoped = mode === 'dark' ? appearance.darkMaterial : appearance.lightMaterial;
  const material = scoped ?? (mode === 'dark' ? appearance : {});
  const {
    surfaceOpacity = null,
    chromeOpacity = null,
    dockOpacity = chromeOpacity,
    glassBlur = null,
    chromeBlur = null,
    glassTint = null,
  } = material;
  const custom = [surfaceOpacity, chromeOpacity, dockOpacity, glassBlur, chromeBlur, glassTint].some((value) => typeof value === 'number');
  return {
    surfaceOpacity,
    chromeOpacity,
    dockOpacity,
    glassBlur,
    chromeBlur,
    glassTint,
    materialMode: material.materialMode ?? (custom ? 'custom' : 'default'),
    transparency: scoped?.transparency ?? appearance.transparency ?? 'system',
  };
}

const appearanceOptions = {
  presets: themePresets,
  modes: ['light', 'dark', 'system'],
  wallpapers: ['sandstone', 'tidal', 'canopy'],
} as const;

export type CachedAppearance = {
  preset: (typeof appearanceOptions.presets)[number];
  mode: (typeof appearanceOptions.modes)[number];
  wallpaper: (typeof appearanceOptions.wallpapers)[number];
  wallpaperMode: 'theme' | 'custom';
  wallpaperPreset: ThemePreset | null;
  /** Only the own preset that shows, and only what its picture needs. */
  colours?: WallpaperChoice['colours'];
  appearance?: {
    wallpaperImage?: string | null;
    wallpaperFit?: 'cover' | 'contain';
    wallpaperX?: number;
    wallpaperY?: number;
    wallpaperDim?: number;
    wallpaperBlur?: number;
    motion?: 'system' | 'reduced';
    lowEffects?: boolean;
  };
};

export const preferenceStorageKey = 'server-desktop-preferences-v1';
export const appearanceCacheEvent = 'orbis-browser-appearance-changed';
export const preferenceChangeEvent = 'orbis-desktop-preferences-changed';
export const preferenceCacheLimit = 256 * 1024;

export function appearanceFromStored(value: unknown, options = appearanceOptions): CachedAppearance {
  const stored = value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
  const preset = options.presets.includes(stored.preset as CachedAppearance['preset']) ? (stored.preset as CachedAppearance['preset']) : 'frost';
  const wallpaper = options.wallpapers.includes(stored.wallpaper as CachedAppearance['wallpaper'])
    ? (stored.wallpaper as CachedAppearance['wallpaper'])
    : 'sandstone';
  const appearance = stored.appearance && typeof stored.appearance === 'object' ? (stored.appearance as Record<string, unknown>) : null;
  const image = appearance?.wallpaperImage;
  const safeAppearance: NonNullable<CachedAppearance['appearance']> = {};
  if (typeof image === 'string' && /^[a-f0-9]{64}$/.test(image)) safeAppearance.wallpaperImage = image;
  if (appearance?.wallpaperFit === 'cover' || appearance?.wallpaperFit === 'contain') safeAppearance.wallpaperFit = appearance.wallpaperFit;
  if (appearance?.motion === 'system' || appearance?.motion === 'reduced') safeAppearance.motion = appearance.motion;
  if (typeof appearance?.lowEffects === 'boolean') safeAppearance.lowEffects = appearance.lowEffects;
  for (const [name, max] of [
    ['wallpaperX', 100],
    ['wallpaperY', 100],
    ['wallpaperDim', 70],
    ['wallpaperBlur', 24],
  ] as const) {
    const number = appearance?.[name];
    if (typeof number === 'number' && Number.isInteger(number) && number >= 0 && number <= max) safeAppearance[name] = number;
  }
  const colours = stored.colours as { chosen?: unknown; presets?: unknown } | undefined;
  const own = Array.isArray(colours?.presets) ? colours.presets.find((one) => typeof one?.id === 'string' && one.id === colours.chosen) : null;
  const isOwn = own && own.base === preset && options.presets.includes(own.wallpaper);
  return {
    preset,
    ...(isOwn ? { colours: { chosen: own.id, presets: [{ id: own.id, base: own.base, wallpaper: own.wallpaper }] } } : {}),
    mode: options.modes.includes(stored.mode as CachedAppearance['mode'])
      ? (stored.mode as CachedAppearance['mode'])
      : preset === 'graphite' || stored.preset !== preset
        ? 'dark'
        : 'system',
    wallpaper,
    wallpaperMode:
      stored.wallpaperMode === 'theme' || stored.wallpaperMode === 'custom'
        ? stored.wallpaperMode
        : options.presets.includes(stored.wallpaperPreset as ThemePreset) || (typeof image === 'string' && /^[a-f0-9]{64}$/.test(image))
          ? 'custom'
          : 'theme',
    ...(Object.keys(safeAppearance).length ? { appearance: safeAppearance } : {}),
    wallpaperPreset: options.presets.includes(stored.wallpaperPreset as ThemePreset) ? (stored.wallpaperPreset as ThemePreset) : null,
  };
}

export function readCachedAppearance(): CachedAppearance {
  try {
    const raw = window.localStorage.getItem(preferenceStorageKey);
    return appearanceFromStored(raw && raw.length <= preferenceCacheLimit ? JSON.parse(raw) : null);
  } catch {
    return appearanceFromStored(null);
  }
}

// Static code and a shared allowlist keep the first paint independent of the app bundle.
export const appearanceBootstrap = `(()=>{
  const appearanceOptions=${JSON.stringify(appearanceOptions)};
  const options=appearanceOptions;
  let stored={};
  try {
    const raw=localStorage.getItem(${JSON.stringify(preferenceStorageKey)});
    const value=raw&&raw.length<=${preferenceCacheLimit}?JSON.parse(raw):null;
    if(value&&typeof value==='object'&&!Array.isArray(value))stored=value;
  } catch {}
  const cached=(${appearanceFromStored.toString()})(stored,options);
  const {preset,mode:requested}=cached;
  let systemDark=false;
  if(requested==='system') {
    try { systemDark=matchMedia('(prefers-color-scheme: dark)').matches; } catch {}
  }
  const mode=(${resolveColourMode.toString()})(requested,systemDark);
  const root=document.documentElement;
  // Match the wake screen before the first frame, even while stylesheets load.
  const scale=stored.appearance?.textScale;
  if(Number.isInteger(scale)&&scale>=85&&scale<=150)root.style?.setProperty('--orbis-text-scale',String(scale/100));
  try { localStorage.removeItem('orbis-public-theme-appearance-v1'); } catch {}
  root.dataset.desktopPreset=preset;
  root.dataset.desktopMode=mode;
  root.dataset.desktopWallpaper=(${resolveWallpaperKey.toString()})(cached);
  if(cached.wallpaperMode==='custom'&&cached.appearance?.wallpaperImage)root.dataset.desktopLocalWallpaper='true';
  const apply=()=>{
    if(root.dataset.orbisAppearanceReady==='true'){
      if(typeof document.removeEventListener==='function')document.removeEventListener('load',apply,true);
      return;
    }
    if(typeof getComputedStyle!=='function')return;
    const personal=stored.appearance&&typeof stored.appearance==='object'?stored.appearance:{};
    let remembered=null;
    try { remembered=localStorage.getItem(${JSON.stringify(ownColoursKey)}); } catch {}
    if(!personal.wallpaperColours)(${paintRememberedColours.toString()})(remembered,cached.colours?.chosen,mode,${JSON.stringify(ownColourNames)});
    const appearance={...personal,...(${desktopMaterialForMode.toString()})(personal,mode)};
    (${applyAppearanceRuntime.toString()})(appearance,mode);
    if(root.dataset.orbisEffects&&typeof document.removeEventListener==='function')document.removeEventListener('load',apply,true);
  };
  if(typeof requestAnimationFrame==='function')requestAnimationFrame(apply);
  if(typeof document.addEventListener==='function')document.addEventListener('load',apply,true);
  if(typeof document.addEventListener==='function')document.addEventListener('DOMContentLoaded',apply,{once:true});
})();`;
