import type { AppLaunchPreferences } from '@runtipi/common/schemas/app-launch';
import type { DesktopAppearance, DesktopMaterial } from '@runtipi/common/schemas/desktop-appearance';
import type { WeatherPlace } from '@runtipi/common/schemas/weather';
import type { DesktopWindows } from '@runtipi/common/schemas/desktop-windows';

const isRecord = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === 'object';
const isIntIn = (v: unknown, min: number, max: number): v is number => typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max;
const hasOnlyKeys = (obj: Record<string, unknown>, allowed: Set<string>) => Object.keys(obj).every((k) => allowed.has(k));
const opt = (obj: Record<string, unknown>, key: string, check: (v: unknown) => boolean) => !Object.hasOwn(obj, key) || check(obj[key]);

const WEATHER_KEYS = new Set(['name', 'region', 'latitude', 'longitude', 'unit']);
const isShortText = (v: unknown) => typeof v === 'string' && v.length >= 1 && v.length <= 80;
const isWithin = (v: unknown, most: number) => typeof v === 'number' && Math.abs(v) <= most;

export function isWeatherPlace(v: unknown): v is WeatherPlace {
  return (
    isRecord(v) &&
    hasOnlyKeys(v, WEATHER_KEYS) &&
    isShortText(v.name) &&
    opt(v, 'region', isShortText) &&
    isWithin(v.latitude, 90) &&
    isWithin(v.longitude, 180) &&
    (v.unit === 'celsius' || v.unit === 'fahrenheit')
  );
}

const BOUNDS_KEYS = new Set(['x', 'y', 'width', 'height']);
const WINDOW_KEYS = new Set(['mode', 'bounds', 'restoreMode']);
const WINDOWS_KEYS = new Set(['apps', 'app-store', 'monitor', 'updates', 'settings', 'tasks']);
const WINDOW_MODES = new Set(['focused', 'floating', 'maximized', 'left', 'right']);
const RESTORE_MODES = new Set(['focused', 'floating', 'left', 'right']);

function isBounds(v: unknown): boolean {
  return (
    isRecord(v) &&
    hasOnlyKeys(v, BOUNDS_KEYS) &&
    isIntIn(v.x, 0, 16384) &&
    isIntIn(v.y, 0, 16384) &&
    isIntIn(v.width, 240, 8192) &&
    isIntIn(v.height, 200, 8192)
  );
}

function isDesktopWindow(v: unknown): boolean {
  return (
    isRecord(v) &&
    hasOnlyKeys(v, WINDOW_KEYS) &&
    typeof v.mode === 'string' &&
    WINDOW_MODES.has(v.mode) &&
    isBounds(v.bounds) &&
    opt(v, 'restoreMode', (value) => typeof value === 'string' && RESTORE_MODES.has(value))
  );
}

export function isDesktopWindows(v: unknown): v is DesktopWindows {
  if (!isRecord(v) || !hasOnlyKeys(v, WINDOWS_KEYS)) return false;
  return Object.values(v).every(isDesktopWindow);
}

const APP_LAUNCH_KEYS = new Set(['mode', 'apps']);
const APP_OPENING_KEYS = new Set(['mode', 'bounds']);
const APP_KEY_RE = /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{1,179}$/;

export const defaultAppLaunch: AppLaunchPreferences = { mode: 'window', apps: {} };

export function isAppLaunchPreferences(v: unknown): v is AppLaunchPreferences {
  if (!isRecord(v) || !hasOnlyKeys(v, APP_LAUNCH_KEYS)) return false;
  if (v.mode !== 'window' && v.mode !== 'tab') return false;
  if (!isRecord(v.apps)) return false;
  const keys = Object.keys(v.apps);
  if (keys.length > 512) return false;
  for (const key of keys) {
    if (!key.includes(':') || !APP_KEY_RE.test(key)) return false;
    const entry = v.apps[key];
    if (!isRecord(entry) || !hasOnlyKeys(entry, APP_OPENING_KEYS)) return false;
    if (!opt(entry, 'mode', (value) => value === 'window' || value === 'tab')) return false;
    if (!opt(entry, 'bounds', isBounds)) return false;
  }
  return true;
}

const MATERIAL_KEYS = new Set([
  'surfaceOpacity',
  'chromeOpacity',
  'dockOpacity',
  'glassBlur',
  'chromeBlur',
  'glassTint',
  'materialMode',
  'transparency',
]);
const APPEARANCE_KEYS = new Set([
  'accent',
  'themeColour',
  'wallpaperImage',
  'wallpaperUnsplash',
  'wallpaperFit',
  'wallpaperColours',
  'wallpaperX',
  'wallpaperY',
  'wallpaperDim',
  'wallpaperBlur',
  ...MATERIAL_KEYS,
  'lightMaterial',
  'darkMaterial',
  'textScale',
  'timeFormat',
  'motion',
  'lowEffects',
  'oledDark',
  'dockPlacement',
  'dockSize',
  'dockAutoHide',
  'dockCompactOnScroll',
  'dockPins',
]);

const isBool = (v: unknown) => typeof v === 'boolean';
const isNullableInt = (v: unknown, min: number, max: number) => v === null || isIntIn(v, min, max);
const isColour = (v: unknown) => v === null || (typeof v === 'string' && /^#[0-9a-f]{6}$/i.test(v));
const isImageHash = (v: unknown) => v === null || (typeof v === 'string' && /^[a-f0-9]{64}$/.test(v));
const isUnsplash = (v: unknown) => v === null || (typeof v === 'string' && /^[A-Za-z0-9_-]{1,48}$/.test(v));

function isMaterialFields(v: Record<string, unknown>): boolean {
  return (
    opt(v, 'surfaceOpacity', (value) => isNullableInt(value, 0, 100)) &&
    opt(v, 'chromeOpacity', (value) => isNullableInt(value, 0, 100)) &&
    opt(v, 'dockOpacity', (value) => isNullableInt(value, 0, 100)) &&
    opt(v, 'glassBlur', (value) => isNullableInt(value, 0, 40)) &&
    opt(v, 'chromeBlur', (value) => isNullableInt(value, 0, 64)) &&
    opt(v, 'glassTint', (value) => isNullableInt(value, 0, 30)) &&
    opt(v, 'materialMode', (value) => value === 'default' || value === 'custom') &&
    opt(v, 'transparency', (value) => value === 'system' || value === 'glass' || value === 'solid')
  );
}

function isMaterial(v: unknown): v is DesktopMaterial | null {
  return v === null || (isRecord(v) && hasOnlyKeys(v, MATERIAL_KEYS) && isMaterialFields(v));
}

function isDockPins(v: unknown): v is string[] {
  return (
    Array.isArray(v) &&
    v.length <= 6 &&
    new Set(v).size === v.length &&
    v.every((item) => typeof item === 'string' && item.length > 2 && item.length <= 180 && /^[^:]+:[^:]+$/.test(item))
  );
}

export function isDesktopAppearance(v: unknown): v is Partial<DesktopAppearance> {
  if (!isRecord(v) || !hasOnlyKeys(v, APPEARANCE_KEYS)) return false;
  return (
    opt(v, 'accent', isColour) &&
    opt(v, 'themeColour', isColour) &&
    opt(v, 'wallpaperImage', isImageHash) &&
    opt(v, 'wallpaperUnsplash', isUnsplash) &&
    opt(v, 'wallpaperFit', (value) => value === 'cover' || value === 'contain') &&
    opt(v, 'wallpaperColours', isBool) &&
    opt(v, 'wallpaperX', (value) => isIntIn(value, 0, 100)) &&
    opt(v, 'wallpaperY', (value) => isIntIn(value, 0, 100)) &&
    opt(v, 'wallpaperDim', (value) => isIntIn(value, 0, 70)) &&
    opt(v, 'wallpaperBlur', (value) => isIntIn(value, 0, 24)) &&
    isMaterialFields(v) &&
    opt(v, 'lightMaterial', isMaterial) &&
    opt(v, 'darkMaterial', isMaterial) &&
    opt(v, 'textScale', (value) => isIntIn(value, 85, 150)) &&
    opt(v, 'timeFormat', (value) => value === '12h' || value === '24h') &&
    opt(v, 'motion', (value) => value === 'system' || value === 'reduced') &&
    opt(v, 'lowEffects', isBool) &&
    opt(v, 'oledDark', isBool) &&
    opt(v, 'dockPlacement', (value) => value === 'bottom' || value === 'left' || value === 'right') &&
    opt(v, 'dockSize', (value) => value === 'compact' || value === 'comfortable' || value === 'large') &&
    opt(v, 'dockAutoHide', isBool) &&
    opt(v, 'dockCompactOnScroll', isBool) &&
    opt(v, 'dockPins', isDockPins)
  );
}

const defaultDesktopAppearance: DesktopAppearance = {
  accent: null,
  themeColour: null,
  wallpaperImage: null,
  wallpaperUnsplash: null,
  wallpaperFit: 'cover',
  wallpaperColours: false,
  wallpaperX: 50,
  wallpaperY: 0,
  wallpaperDim: 0,
  wallpaperBlur: 0,
  surfaceOpacity: null,
  chromeOpacity: null,
  dockOpacity: null,
  glassBlur: null,
  chromeBlur: null,
  glassTint: null,
  materialMode: 'default',
  lightMaterial: null,
  darkMaterial: null,
  textScale: 100,
  timeFormat: '12h',
  motion: 'system',
  transparency: 'system',
  lowEffects: false,
  oledDark: false,
  dockPlacement: 'bottom',
  dockSize: 'comfortable',
  dockAutoHide: false,
  dockCompactOnScroll: true,
  dockPins: [],
};

const materialFields = ['surfaceOpacity', 'chromeOpacity', 'dockOpacity', 'glassBlur', 'chromeBlur', 'glassTint'] as const;

export function normaliseDesktopAppearance(value?: unknown): DesktopAppearance {
  const input = value ?? {};
  if (!isDesktopAppearance(input)) return { ...defaultDesktopAppearance, dockPins: [] };
  const hasMaterialOverrides = materialFields.some((key) => typeof input[key] === 'number');
  return {
    ...defaultDesktopAppearance,
    ...input,
    dockOpacity: input.dockOpacity === undefined ? (input.chromeOpacity ?? null) : input.dockOpacity,
    materialMode: input.materialMode ?? (hasMaterialOverrides ? 'custom' : 'default'),
    dockPins: input.dockPins ?? [],
  };
}
