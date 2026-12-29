import { joinedOwnColours } from '@runtipi/common/schemas/colour-presets';
import { type WidgetPlaceContent, type WidgetPlace, widgetPlaces } from '@runtipi/common/schemas/widgets';
import { type DesktopPreferences, isPreferences, normalisePreferences } from '@/desktop/preferences';

export const settingsParts = ['look', 'home'] as const;
export type SettingsPart = (typeof settingsParts)[number];
export type PackedFile = { name: string; type: string; data: string };
export type PackedTheme = { id: string; name: string; version: string; file: PackedFile };
export type SettingsContents = {
  parts: SettingsPart[];
  preferences: DesktopPreferences | null;
  widgets: Partial<Record<WidgetPlace, WidgetPlaceContent>>;
  wallpaper: PackedFile | null;
  themes: PackedTheme[];
};
export const settingsFileLimit = 256 * 1024 * 1024;
const unreadable = () => new Error('This is not a settings file of Orbis.');

const homeFields = [
  'workspace',
  'windows',
  'toolbarOrder',
  'appLaunch',
  'showLogicalProcessors',
  'powerControl',
  'showStoreRecommendations',
  'hiddenStoreRecommendationCategories',
] as const satisfies readonly (keyof DesktopPreferences)[];
const lookFields = [
  'preset',
  'mode',
  'density',
  'wallpaper',
  'wallpaperMode',
  'wallpaperPreset',
] as const satisfies readonly (keyof DesktopPreferences)[];
const only = <Key extends keyof DesktopPreferences>(value: DesktopPreferences, keys: readonly Key[]) =>
  Object.fromEntries(keys.filter((key) => value[key] !== undefined).map((key) => [key, value[key]])) as Pick<DesktopPreferences, Key>;

/** What changes when these parts of a file are taken over. The name of the server is no part of it. */
export function preferencesFrom(
  current: DesktopPreferences,
  saved: DesktopPreferences,
  parts: readonly SettingsPart[],
  wallpaperImage: string | null,
): Partial<DesktopPreferences> {
  const look = parts.includes('look');
  const home = parts.includes('home');
  return {
    ...(home && only(saved, homeFields)),
    ...(look && { ...only(saved, lookFields), colours: joinedOwnColours(current.colours, saved.colours) }),
    appearance: {
      ...(look ? { ...saved.appearance, wallpaperImage } : current.appearance),
      dockPins: (home ? saved : current).appearance.dockPins,
    },
  };
}

export const packed = (name: string, blob: Blob) =>
  new Promise<PackedFile>((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(reader.error);
    reader.onload = () => resolve({ name, type: blob.type, data: String(reader.result).split(',')[1] ?? '' });
    reader.readAsDataURL(blob);
  });
export const unpacked = ({ name, type, data }: PackedFile) =>
  new File([Uint8Array.from(atob(data), (letter) => letter.charCodeAt(0))], name, { type });

export const writeSettingsFile = (contents: SettingsContents) =>
  new Blob([JSON.stringify({ orbis: 'settings', version: 1, ...contents })], { type: 'application/json' });

const record = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const isPacked = (value: unknown): value is PackedFile =>
  record(value) &&
  [value.name, value.type, value.data].every((field) => typeof field === 'string') &&
  /^[A-Za-z0-9+/]*={0,2}$/.test(value.data as string);
const isTheme = (value: unknown): value is PackedTheme =>
  record(value) && [value.id, value.name, value.version].every((field) => typeof field === 'string') && isPacked(value.file);

/** Also reads what Orbis exported before: the preferences alone. */
export function readSettingsFile(text: string): SettingsContents {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw unreadable();
  }
  if (isPreferences(value)) return { parts: [...settingsParts], preferences: normalisePreferences(value), widgets: {}, wallpaper: null, themes: [] };
  if (!record(value) || value.orbis !== 'settings') throw unreadable();
  if (value.version !== 1) throw new Error('This file comes from a newer Orbis. Update Orbis first.');
  const { parts, preferences, widgets, wallpaper, themes } = value;
  if (!Array.isArray(parts) || !record(widgets) || !Array.isArray(themes) || !themes.every(isTheme)) throw unreadable();
  const known = settingsParts.filter((part) => parts.includes(part));
  if ((known.length > 0 && !isPreferences(preferences)) || (wallpaper !== null && !isPacked(wallpaper))) throw unreadable();
  return {
    parts: known,
    preferences: isPreferences(preferences) ? normalisePreferences(preferences) : null,
    widgets: Object.fromEntries(widgetPlaces.filter((place) => record(widgets[place])).map((place) => [place, widgets[place]])),
    wallpaper,
    themes,
  };
}
