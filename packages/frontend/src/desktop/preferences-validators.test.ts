import { expect, test } from 'bun:test';
import { appLaunchSchema } from '@runtipi/common/schemas/app-launch';
import { desktopAppearanceSchema, normaliseDesktopAppearance as schemaNormaliseDesktopAppearance } from '@runtipi/common/schemas/desktop-appearance';
import { desktopWindowsSchema } from '@runtipi/common/schemas/desktop-windows';
import { isAppLaunchPreferences, isDesktopAppearance, isDesktopWindows, normaliseDesktopAppearance } from './preferences-validators';

test('isDesktopWindows matches desktopWindowsSchema on good and bad samples', () => {
  const bounds = { x: 10, y: 20, width: 640, height: 480 };
  const samples: unknown[] = [
    {},
    { apps: { mode: 'floating', bounds }, settings: { mode: 'maximized', bounds, restoreMode: 'left' } },
    { tasks: { mode: 'right', bounds: { x: 0, y: 16384, width: 240, height: 200 } } },
    null,
    [],
    'invalid',
    { unknown: { mode: 'floating', bounds } },
    { apps: undefined },
    { apps: { mode: 'floating', bounds, restoreMode: 'maximized' } },
    { apps: { mode: 'floating', bounds, restoreMode: undefined } },
    { apps: { mode: 'floating', bounds: { ...bounds, width: 239 } } },
    { apps: { mode: 'floating', bounds: { ...bounds, x: 1.5 } } },
    { apps: { mode: 'floating', bounds: { ...bounds, extra: 1 } } },
    { apps: { mode: 'floating', bounds, extra: true } },
  ];
  for (const sample of samples) {
    expect(isDesktopWindows(sample)).toBe(desktopWindowsSchema.allows(sample));
  }
});

test('isAppLaunchPreferences matches appLaunchSchema on good and bad samples', () => {
  const bounds = { x: 0, y: 0, width: 800, height: 600 };
  const samples: unknown[] = [
    { mode: 'window', apps: {} },
    { mode: 'tab', apps: { 'jellyfin:main': { mode: 'window', bounds }, 'app.1:store-2': {} } },
    null,
    {},
    { mode: 'invalid', apps: {} },
    { mode: 'window', apps: {}, extra: 1 },
    { mode: 'window', apps: [] },
    { mode: 'window', apps: { nocolon: { mode: 'window' } } },
    { mode: 'window', apps: { ':leading': { mode: 'window' } } },
    { mode: 'window', apps: { 'jellyfin:main': { mode: undefined } } },
    { mode: 'window', apps: { 'jellyfin:main': { bounds: undefined } } },
    { mode: 'window', apps: { 'jellyfin:main': { mode: 'window', extra: true } } },
    { mode: 'window', apps: { 'jellyfin:main': { bounds: { x: -1, y: 0, width: 400, height: 300 } } } },
    { mode: 'window', apps: Object.fromEntries(Array.from({ length: 513 }, (_, i) => [`app${i}:main`, {}])) },
  ];
  for (const sample of samples) {
    expect(isAppLaunchPreferences(sample)).toBe(appLaunchSchema.allows(sample));
  }
});

test('isDesktopAppearance and normaliseDesktopAppearance match desktopAppearanceSchema on good and bad samples', () => {
  const hash = 'a'.repeat(64);
  const samples: unknown[] = [
    {},
    { accent: '#12abEF', themeColour: null, wallpaperImage: hash, wallpaperUnsplash: 'photo_1-a', wallpaperFit: 'contain' },
    {
      wallpaperColours: true,
      wallpaperX: 0,
      wallpaperY: 100,
      wallpaperDim: 70,
      wallpaperBlur: 24,
      surfaceOpacity: 50,
      chromeOpacity: 60,
      dockOpacity: null,
      glassBlur: 40,
      chromeBlur: 64,
      glassTint: 30,
      materialMode: 'custom',
      transparency: 'glass',
      lightMaterial: { surfaceOpacity: 80, materialMode: 'custom' },
      darkMaterial: null,
      textScale: 150,
      timeFormat: '24h',
      motion: 'reduced',
      lowEffects: true,
      oledDark: false,
      dockPlacement: 'left',
      dockSize: 'large',
      dockAutoHide: true,
      dockCompactOnScroll: false,
      dockPins: ['jellyfin:main', 'plex:store'],
    },
    { chromeOpacity: 55 },
    null,
    [],
    { extra: true },
    { accent: undefined },
    { accent: '#12345' },
    { wallpaperImage: 'A'.repeat(64) },
    { wallpaperUnsplash: 'bad/id' },
    { wallpaperDim: 71 },
    { textScale: 84 },
    { lightMaterial: { extra: 1 } },
    { lightMaterial: { glassBlur: undefined } },
    { dockPins: ['a:b', 'a:b'] },
    { dockPins: ['nocolon'] },
    { dockPins: Array.from({ length: 7 }, (_, i) => `app${i}:main`) },
  ];
  for (const sample of samples) {
    expect(isDesktopAppearance(sample)).toBe(desktopAppearanceSchema.allows(sample));
    expect(normaliseDesktopAppearance(sample)).toEqual(schemaNormaliseDesktopAppearance(sample));
  }
});
