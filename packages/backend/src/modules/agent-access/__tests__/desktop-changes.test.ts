import { expect, it } from 'vitest';
import { desktopPreferencesSchema } from '../../desktop-preferences/desktop-preferences.dto';
import { DEFAULT_DESKTOP_PREFERENCES } from '../../desktop-preferences/desktop-preferences.service';
import { changeable, desktopChanges, withChanges } from '../desktop-changes';

const bounds = { x: 24, y: 120, width: 900, height: 640 };
const saved = {
  ...DEFAULT_DESKTOP_PREFERENCES,
  windows: { apps: { mode: 'floating', bounds }, monitor: { mode: 'left', bounds } },
  appLaunch: { mode: 'window', apps: { 'librespeed:migrated': { bounds }, '2fauth:migrated': { mode: 'tab', bounds } } },
} as Record<string, unknown>;

it('saves what was read as it was', () => {
  expect(withChanges(structuredClone(saved), saved)).toEqual(saved);
  expect(desktopPreferencesSchema.allows(saved)).toBe(true);
});

it('takes one change and keeps the rest', () => {
  expect(withChanges({ density: 'compact' }, saved)).toEqual({ ...saved, density: 'compact' });
  const place = { x: 0, y: 40, width: 1200, height: 800 };
  const next = withChanges(
    {
      appLaunch: { apps: { 'librespeed:migrated': { bounds: place }, '2fauth:migrated': { mode: 'window' }, 'cup:store': { mode: 'tab' } } },
      windows: { apps: { mode: 'maximized' } },
      appearance: { textScale: 110 },
    },
    saved,
  );
  expect(next.appLaunch).toEqual({
    mode: 'window',
    apps: { 'librespeed:migrated': { bounds: place }, '2fauth:migrated': { mode: 'window', bounds }, 'cup:store': { mode: 'tab' } },
  });
  expect(next.windows).toEqual({ apps: { mode: 'maximized', bounds }, monitor: { mode: 'left', bounds } });
  expect(next.appearance).toEqual({ ...(saved.appearance as object), textScale: 110 });
  expect(desktopPreferencesSchema.allows(next)).toBe(true);
});

it('describes every preference with the checks of the route', () => {
  expect(Object.keys(changeable)).toEqual(expect.arrayContaining(Object.keys(saved).filter((key) => key !== 'windows')));
  expect(changeable.density).toEqual({ enum: ['comfortable', 'compact'] });
  expect(JSON.stringify(changeable.appLaunch)).toContain('"bounds":{"type":"object","properties":{"height"');
  expect(JSON.stringify(changeable).length).toBeLessThan(12_000);
});

it('refuses a change that cannot work before anybody is asked, and says what to do instead', () => {
  const lightMaterial = { background: '#F6F0FA', surface: '#EDE2F4' };
  expect(() => desktopChanges({ appearance: { lightMaterial } }, saved, [])).toThrow(
    /^Orbis did not understand all of this change, so nothing was saved\.\nappearance\.lightMaterial.*get_theme_guide first\.$/s,
  );
  expect(desktopChanges({ appearance: { textScale: 120 } }, saved, []).appearance).toMatchObject({ textScale: 120 });
});

it('keeps legacy values without advertising ineffective changes', () => {
  expect(changeable).not.toHaveProperty('windows');
  expect(JSON.stringify(changeable)).not.toMatch(/"dockPlacement"|"dockPins"|"appView"|"wide"/);
  expect(changeable.appearance).toMatchObject({ properties: { dockSize: { enum: ['comfortable', 'compact'] } } });
  for (const change of [
    { windows: {} },
    { appearance: { dockSize: 'large' } },
    { appearance: { dockPins: ['app:store'] } },
    { workspace: { layout: { appView: 'icons' } } },
  ])
    expect(() => desktopChanges(change, saved, [])).toThrow('has no effect');
  const next = desktopChanges({ workspace: { layout: { version: 1, widgets: {} } } }, saved, []);
  expect(next.workspace).toMatchObject({ layout: { appView: 'cards' } });
  expect(next.windows).toEqual(saved.windows);
});
