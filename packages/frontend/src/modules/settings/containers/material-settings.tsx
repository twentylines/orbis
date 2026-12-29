import { useDecided } from '@/modules/themes/active-look';
import { dockMode, dockModes, dockSettings, dockStyle, dockStyles, dockStyleSettings } from '@/desktop/dock-scroll-state';
import { desktopMaterialForMode } from '@/desktop/appearance-cache';
import { Button } from '@/components/ui/Button';
import { useDesktopPreferences } from '@/desktop/preferences';
import { useReducedTransparency } from '@/desktop/motion-preferences';
import { useEffect, useRef, useState } from 'react';
import { AppearanceRange } from './appearance-controls';
import { applyAppearanceRuntime } from '@/desktop/appearance-runtime';
import { wallpaperColourOverrides } from '@/desktop/wallpaper-presets';
import type { DesktopMaterial } from '@runtipi/common/schemas/desktop-appearance';
import { palettesFrom } from '@runtipi/common/schemas/colour-palette';
import { useColourPresets } from '@/desktop/use-colour-presets';
import { ColourPresetEditor, PresetsFull } from './colour-presets';
import {
  SettingCard,
  SettingChoiceRow,
  SettingFold,
  type SettingOption,
  SettingRow,
  SettingSwitchRow,
} from '../components/setting-rows/setting-rows';

function effectiveOpacity(style: CSSStyleDeclaration, property: string) {
  const rgba = style.getPropertyValue(property).match(/,\s*([\d.]+)\s*\)$/);
  return rgba ? Math.round(Number(rgba[1]) * 100) : null;
}

export function ColourSettings() {
  const { preferences, displayedWallpaperColours, updateAppearance } = useDesktopPreferences();
  const { choose, edit } = useColourPresets();
  const auto = preferences.appearance.wallpaperColours;
  const summary = useRef<HTMLElement>(null);
  const takeOver = () => {
    const colours = displayedWallpaperColours;
    if (colours?.preset) choose(colours.preset);
    else edit(colours ? palettesFrom(colours.themeColour) : {});
    summary.current?.focus();
  };
  return (
    <>
      <SettingSwitchRow
        id="appearance-colours"
        label="Colours from the wallpaper"
        checked={auto}
        onCheckedChange={(wallpaperColours) => updateAppearance({ wallpaperColours })}
      />
      <PresetsFull />
      <SettingFold id="appearance-custom-colours" label="Edit colours" summary={summary}>
        {auto ? (
          <SettingRow label="The wallpaper decides the colours">
            <Button type="button" variant="outline" data-colour-takeover onClick={takeOver}>
              Edit them
            </Button>
          </SettingRow>
        ) : (
          <ColourPresetEditor />
        )}
      </SettingFold>
    </>
  );
}

export function SurfaceSettings() {
  const { preferences, resolvedMode, displayedWallpaperColours, updateAppearance } = useDesktopPreferences();
  const appearance = preferences.appearance;
  const decided = useDecided();
  const ownOpacity = !decided.has('palette');
  const materialKey = resolvedMode === 'dark' ? 'darkMaterial' : 'lightMaterial';
  const material = desktopMaterialForMode(appearance, resolvedMode);
  const value = { ...appearance, ...material };
  const updateMaterial = (patch: DesktopMaterial) => updateAppearance({ [materialKey]: patch });
  const systemSolid = useReducedTransparency();
  const systemTransparency =
    matchMedia('(prefers-reduced-transparency: reduce)').matches || matchMedia('(prefers-reduced-transparency: no-preference)').matches;
  const showCustom = ownOpacity && value.materialMode === 'custom' && value.transparency !== 'solid';
  const dark = resolvedMode === 'dark';
  const oled = dark && value.oledDark;
  const opaque = oled || value.lowEffects || value.transparency === 'solid' || (value.transparency === 'system' && systemSolid);
  const [defaults, setDefaults] = useState<{ panel: number | null; chrome: number | null; dock: number | null; chromeBlur?: number }>({
    panel: null,
    chrome: null,
    dock: null,
  });
  const preview = (key: keyof Omit<DesktopMaterial, 'transparency' | 'materialMode'>) => (next: number) => {
    const colours = wallpaperColourOverrides(value.wallpaperColours ? displayedWallpaperColours : null);
    applyAppearanceRuntime({ ...value, ...colours, [key]: next }, resolvedMode);
  };
  const section = useRef<HTMLDivElement>(null);
  // Read the effective glass defaults when no saved numeric request overrides them.
  // biome-ignore lint/correctness/useExhaustiveDependencies: Appearance context reapplies tokens when the palette or material changes.
  useEffect(() => {
    if (!section.current || !showCustom || opaque) return;
    const style = getComputedStyle(section.current);
    const blur = style.getPropertyValue('--desktop-glass-chrome-blur').trim();
    const radius = blur.match(/blur\((\d+)px\)/)?.[1];
    setDefaults({
      chromeBlur: blur === 'none' ? 0 : radius ? Number(radius) : undefined,
      panel: value.surfaceOpacity === null ? effectiveOpacity(style, '--desktop-pane-surface') : null,
      dock: value.dockOpacity === null ? effectiveOpacity(style, '--desktop-dock-surface') : null,
      chrome: value.chromeOpacity === null ? effectiveOpacity(style, '--desktop-chrome') : null,
    });
  }, [
    showCustom,
    opaque,
    resolvedMode,
    preferences.preset,
    value.surfaceOpacity,
    value.chromeOpacity,
    value.dockOpacity,
    value.chromeBlur,
    value.glassBlur,
    value.glassTint,
    value.themeColour,
    displayedWallpaperColours,
  ]);
  const selectMaterial = (transparency: Required<DesktopMaterial>['transparency'], materialMode: Required<DesktopMaterial>['materialMode']) => {
    if (value.transparency !== transparency || value.materialMode !== materialMode) updateMaterial({ transparency, materialMode });
  };
  const choices: SettingOption<'system' | 'glass' | 'solid' | 'custom'>[] = [
    ...(systemTransparency ? [{ value: 'system' as const, label: 'System' }] : []),
    { value: 'glass', label: 'See-through' },
    { value: 'solid', label: 'Solid' },
    ...(ownOpacity ? [{ value: 'custom' as const, label: 'Custom' }] : []),
  ];
  const chosen = showCustom ? 'custom' : value.transparency === 'system' && !systemTransparency ? 'glass' : value.transparency;
  return (
    <div ref={section} id="appearance-glass">
      <SettingChoiceRow
        label="Surfaces"
        detail={`In ${dark ? 'dark' : 'light'} mode`}
        value={chosen}
        options={choices}
        onChange={(next) => (next === 'custom' ? selectMaterial('glass', 'custom') : selectMaterial(next, 'default'))}
      />
      {ownOpacity ? (
        <div className="appearance-custom-controls" data-expanded={showCustom}>
          <div className="appearance-custom-clip" inert={!showCustom}>
            <div key={resolvedMode} className="setting-rows appearance-custom-content">
              <AppearanceRange
                label="Panel opacity"
                max={100}
                value={value.surfaceOpacity ?? defaults.panel ?? 90}
                disabled={opaque}
                onPreview={preview('surfaceOpacity')}
                onChange={(surfaceOpacity) => updateMaterial({ surfaceOpacity })}
              />
              <AppearanceRange
                label="Top bar opacity"
                max={100}
                value={value.chromeOpacity ?? defaults.chrome ?? 47}
                disabled={opaque}
                onPreview={preview('chromeOpacity')}
                onChange={(chromeOpacity) => updateMaterial({ chromeOpacity })}
              />
              <AppearanceRange
                label="Dock opacity"
                max={100}
                value={value.dockOpacity ?? defaults.dock ?? 100}
                disabled={opaque}
                onPreview={preview('dockOpacity')}
                onChange={(dockOpacity) => updateMaterial({ dockOpacity })}
              />
              <AppearanceRange
                label="Panel blur"
                max={40}
                unit="px"
                value={value.glassBlur ?? 36}
                disabled={opaque}
                onPreview={preview('glassBlur')}
                onChange={(glassBlur) => updateMaterial({ glassBlur })}
              />
              <AppearanceRange
                label="Bar and dock blur"
                max={64}
                unit="px"
                value={value.chromeBlur ?? defaults.chromeBlur ?? (dark ? 24 : 16)}
                disabled={opaque}
                onPreview={preview('chromeBlur')}
                onChange={(chromeBlur) => updateMaterial({ chromeBlur })}
              />
              <AppearanceRange
                label="Panel tint"
                max={30}
                value={value.glassTint ?? 0}
                disabled={opaque}
                onPreview={preview('glassTint')}
                onChange={(glassTint) => updateMaterial({ glassTint })}
              />
              {opaque ? (
                <p className="setting-quiet">{oled ? 'OLED black uses black panels.' : 'Energy saving or your device turned transparency off.'}</p>
              ) : null}
              <SettingRow label="Usual surfaces">
                <Button
                  type="button"
                  variant="outline"
                  disabled={[value.surfaceOpacity, value.chromeOpacity, value.dockOpacity, value.glassBlur, value.chromeBlur, value.glassTint].every(
                    (item) => item === null,
                  )}
                  onClick={() =>
                    updateMaterial({
                      surfaceOpacity: null,
                      chromeOpacity: null,
                      dockOpacity: null,
                      glassBlur: null,
                      chromeBlur: null,
                      glassTint: null,
                    })
                  }
                >
                  Reset
                </Button>
              </SettingRow>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}

export function MenuBarSettings() {
  const { preferences, updateAppearance } = useDesktopPreferences();
  const { appearance } = preferences;
  const style = dockStyle(appearance);
  return (
    <SettingCard id="appearance-menu-bar" title="Menu bar">
      <SettingChoiceRow label="Style" value={style} options={dockStyles} onChange={(next) => updateAppearance(dockStyleSettings(next))} />
      {style === 'corner' ? null : (
        <SettingChoiceRow
          label="Behaviour"
          value={dockMode(appearance)}
          options={dockModes}
          onChange={(next) => updateAppearance(dockSettings(next))}
        />
      )}
    </SettingCard>
  );
}

const motions = [
  { value: 'system', label: 'System' },
  { value: 'reduced', label: 'Reduced' },
] as const;

export function MotionSettings() {
  const { preferences, updateAppearance } = useDesktopPreferences();
  const { motion, lowEffects } = preferences.appearance;
  return (
    <>
      <SettingChoiceRow
        id="appearance-motion"
        label="Motion"
        detail={lowEffects ? 'Energy saving also reduces it' : undefined}
        value={motion}
        options={motions}
        onChange={(next) => updateAppearance({ motion: next })}
      />
      <SettingSwitchRow
        id="appearance-effects"
        label="Energy saving"
        detail="Solid surfaces and less movement"
        checked={lowEffects}
        onCheckedChange={(next) => updateAppearance({ lowEffects: next })}
      />
    </>
  );
}
