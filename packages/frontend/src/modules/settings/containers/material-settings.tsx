import { useDecided } from '@/modules/themes/active-look';
import { dockMode, dockModes, dockSettings, dockStyle, dockStyles, dockStyleSettings } from '@/desktop/dock-scroll-state';
import { desktopMaterialForMode } from '@/desktop/appearance-cache';
import { Switch } from '@/components/ui/Switch/Switch';
import { useDesktopPreferences } from '@/desktop/preferences';
import { useReducedTransparency } from '@/desktop/motion-preferences';
import { useEffect, useId, useRef, useState } from 'react';
import { AppearanceRange } from './appearance-controls';
import { applyAppearanceRuntime } from '@/desktop/appearance-runtime';
import { wallpaperColourOverrides } from '@/desktop/wallpaper-presets';
import type { DesktopMaterial } from '@runtipi/common/schemas/desktop-appearance';
import { ColourPicker } from '@/components/ui/ColourPicker/ColourPicker';
import { SelectionGroup } from '@/components/ui/SelectionGroup/SelectionGroup';

function effectiveOpacity(style: CSSStyleDeclaration, property: string) {
  const rgba = style.getPropertyValue(property).match(/,\s*([\d.]+)\s*\)$/);
  return rgba ? Math.round(Number(rgba[1]) * 100) : null;
}

const HEX_COLOUR = /^#[a-f0-9]{6}$/i;

function AppearanceColourSetting({
  appearanceKey,
  title,
  description,
  presetToken,
  fallback,
}: {
  appearanceKey: 'themeColour' | 'accent';
  title: string;
  description: string;
  presetToken: string;
  fallback: string;
}) {
  const { preferences, resolvedMode, updateAppearance } = useDesktopPreferences();
  const saved = preferences.appearance[appearanceKey];
  const section = useRef<HTMLElement>(null);
  const id = appearanceKey === 'accent' ? 'appearance-accent' : 'appearance-theme-colour';
  const [presetColour, setPresetColour] = useState(fallback);
  // biome-ignore lint/correctness/useExhaustiveDependencies: Palette and mode set the inherited preset colour.
  useEffect(() => {
    const inherited = section.current ? getComputedStyle(section.current).getPropertyValue(presetToken).trim() : '';
    setPresetColour(HEX_COLOUR.test(inherited) ? inherited : fallback);
  }, [preferences.preset, resolvedMode, presetToken, fallback]);
  const save = (next: string | null) => {
    if (next !== saved) updateAppearance({ [appearanceKey]: next });
  };
  return (
    <section id={id} ref={section} className="appearance-custom-colour" aria-labelledby={`${id}-title`}>
      <div>
        <h3 id={`${id}-title`}>{title}</h3>
        <p>{description}</p>
      </div>
      <ColourPicker
        label={title}
        value={saved ?? presetColour}
        sourceKey={JSON.stringify([preferences.preset, resolvedMode, saved])}
        onChange={save}
        onReset={() => save(null)}
      />
    </section>
  );
}

export function ColourSettings() {
  const { preferences, displayedWallpaperColours, updateAppearance } = useDesktopPreferences();
  const auto = preferences.appearance.wallpaperColours;
  const disclosure = useRef<HTMLDetailsElement>(null);
  const summary = useRef<HTMLElement>(null);

  const takeOver = () => {
    const style = displayedWallpaperColours?.preset && disclosure.current ? getComputedStyle(disclosure.current) : null;
    const current = (token: string, extracted?: string) => {
      const inherited = style?.getPropertyValue(token).trim() ?? '';
      return HEX_COLOUR.test(inherited) ? inherited : extracted;
    };
    const themeColour = current('--desktop-base-preset-tint', displayedWallpaperColours?.themeColour);
    const accent = current('--desktop-base-accent', displayedWallpaperColours?.accent);
    updateAppearance({ wallpaperColours: false, ...(themeColour ? { themeColour } : {}), ...(accent ? { accent } : {}) });
    summary.current?.focus();
  };

  return (
    <>
      <div id="appearance-colours" className="appearance-auto-colours">
        <Switch
          label="Auto"
          aria-describedby="appearance-auto-description"
          checked={auto}
          onCheckedChange={(wallpaperColours) => updateAppearance({ wallpaperColours })}
        />
        <p id="appearance-auto-description" className="orbis-control-label">
          Use the wallpaper’s colours.
        </p>
      </div>
      <details ref={disclosure} id="appearance-custom-colours" className="appearance-custom-colours">
        <summary ref={summary}>Custom colours</summary>
        <div className="appearance-custom-colour-controls">
          {auto ? (
            <div className="appearance-actions">
              <button part="button" type="button" data-colour-takeover onClick={takeOver}>
                <span className="orbis-control-label">Use manual colours</span>
              </button>
            </div>
          ) : (
            <>
              <AppearanceColourSetting
                appearanceKey="themeColour"
                title="Theme colour"
                description="Tint panels, bars and other surfaces."
                presetToken="--desktop-base-preset-tint"
                fallback="#597b73"
              />
              <AppearanceColourSetting
                appearanceKey="accent"
                title="Accent colour"
                description="Used for buttons and links."
                presetToken="--desktop-base-accent"
                fallback="#914725"
              />
            </>
          )}
        </div>
      </details>
    </>
  );
}

export function MaterialSettings() {
  const { preferences, resolvedMode, displayedWallpaperColours, updateAppearance } = useDesktopPreferences();
  const appearance = preferences.appearance;
  const decided = useDecided();
  const ownOpacity = !decided.has('palette');
  const corner = dockStyle(appearance) === 'corner';
  const materialKey = resolvedMode === 'dark' ? 'darkMaterial' : 'lightMaterial';
  const material = desktopMaterialForMode(appearance, resolvedMode);
  const value = { ...appearance, ...material };
  const updateMaterial = (patch: DesktopMaterial) => updateAppearance({ [materialKey]: patch });
  const systemSolid = useReducedTransparency();
  const systemTransparency =
    matchMedia('(prefers-reduced-transparency: reduce)').matches || matchMedia('(prefers-reduced-transparency: no-preference)').matches;
  const customControls = useId();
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
  const section = useRef<HTMLElement>(null);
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
  return (
    <>
      {decided.has('glass') ? null : (
        <section ref={section} className="appearance-section" aria-labelledby="appearance-glass">
          <div>
            <h2 id="appearance-glass">Surfaces</h2>
            <p>Choose how much of the wallpaper shows through in {dark ? 'Dark' : 'Light'} mode.</p>
          </div>
          <div className="appearance-material-controls appearance-surface-options">
            <SelectionGroup as="fieldset" className="appearance-choice" aria-label="Transparency preference">
              {systemTransparency ? (
                <button
                  part="button"
                  type="button"
                  aria-pressed={!showCustom && value.transparency === 'system'}
                  onClick={() => selectMaterial('system', 'default')}
                >
                  <span className="orbis-control-label">Use device setting</span>
                </button>
              ) : null}
              <button
                part="button"
                type="button"
                aria-pressed={!showCustom && (value.transparency === 'glass' || (!systemTransparency && value.transparency === 'system'))}
                onClick={() => selectMaterial('glass', 'default')}
              >
                <span className="orbis-control-label">Transparent</span>
              </button>
              <button part="button" type="button" aria-pressed={value.transparency === 'solid'} onClick={() => selectMaterial('solid', 'default')}>
                <span className="orbis-control-label">Solid</span>
              </button>
              {ownOpacity ? (
                <button
                  part="button"
                  type="button"
                  aria-pressed={showCustom}
                  aria-expanded={showCustom}
                  aria-controls={customControls}
                  onClick={() => selectMaterial('glass', 'custom')}
                >
                  <span className="orbis-control-label">Custom</span>
                </button>
              ) : null}
            </SelectionGroup>
            {ownOpacity ? (
              <div className="appearance-custom-controls" data-expanded={showCustom}>
                <div className="appearance-custom-clip" inert={!showCustom}>
                  <section key={resolvedMode} id={customControls} className="appearance-custom-content" aria-label="Custom surface controls">
                    <div className="appearance-range-grid">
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
                    </div>
                    {opaque ? <p>{oled ? 'OLED uses black panels.' : 'Custom controls apply when transparency is enabled.'}</p> : null}
                    <div className="appearance-actions">
                      <button
                        part="button"
                        type="button"
                        disabled={[
                          value.surfaceOpacity,
                          value.chromeOpacity,
                          value.dockOpacity,
                          value.glassBlur,
                          value.chromeBlur,
                          value.glassTint,
                        ].every((item) => item === null)}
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
                        Reset custom controls
                      </button>
                    </div>
                  </section>
                </div>
              </div>
            ) : null}
          </div>
        </section>
      )}
      {decided.has('bars') ? null : (
        <section className="appearance-section" aria-labelledby="appearance-menu-bar">
          <div>
            <h2 id="appearance-menu-bar">Menu bar</h2>
            <p>
              {corner
                ? 'One button in the bottom-right corner. Tap it to fan out every page, or slide from it straight to one.'
                : 'Auto-hide compacts the bar after a few seconds of inactivity. Scroll to reveal the back-to-top button.'}
            </p>
          </div>
          <div className="appearance-material-controls">
            <SelectionGroup as="fieldset" className="appearance-choice" aria-label="Menu style">
              {dockStyles.map(({ value: style, label }) => (
                <button
                  part="button"
                  key={style}
                  type="button"
                  aria-pressed={dockStyle(appearance) === style}
                  onClick={() => updateAppearance(dockStyleSettings(style))}
                >
                  <span className="orbis-control-label">{label}</span>
                </button>
              ))}
            </SelectionGroup>
            {corner ? null : (
              <SelectionGroup as="fieldset" className="appearance-choice appearance-dock-modes" aria-label="Menu bar behaviour">
                {dockModes.map(({ value: mode, label }) => (
                  <button
                    part="button"
                    key={mode}
                    type="button"
                    aria-pressed={dockMode(appearance) === mode}
                    onClick={() => updateAppearance(dockSettings(mode))}
                  >
                    <span className="orbis-control-label">{label}</span>
                  </button>
                ))}
              </SelectionGroup>
            )}
          </div>
        </section>
      )}
      <section className="appearance-section" aria-labelledby="appearance-motion">
        <div>
          <h2 id="appearance-motion">Motion</h2>
          <p>Reduce movement in navigation, app windows and the server rack.</p>
        </div>
        <div className="appearance-material-controls">
          <SelectionGroup as="fieldset" className="appearance-choice" aria-label="Motion preference">
            <button part="button" type="button" aria-pressed={value.motion === 'system'} onClick={() => updateAppearance({ motion: 'system' })}>
              <span className="orbis-control-label">Follow system</span>
            </button>
            <button part="button" type="button" aria-pressed={value.motion === 'reduced'} onClick={() => updateAppearance({ motion: 'reduced' })}>
              <span className="orbis-control-label">Reduce motion</span>
            </button>
          </SelectionGroup>
          {value.lowEffects ? <p>Energy saving also reduces movement.</p> : null}
        </div>
      </section>
      <section className="appearance-section" aria-labelledby="appearance-effects">
        <div>
          <h2 id="appearance-effects">Performance</h2>
          <p>Choose energy saving when you prefer solid surfaces and reduced movement.</p>
        </div>
        <div className="appearance-low-effects">
          <Switch label="Energy saving" checked={value.lowEffects} onCheckedChange={(lowEffects) => updateAppearance({ lowEffects })} />
        </div>
      </section>
    </>
  );
}
