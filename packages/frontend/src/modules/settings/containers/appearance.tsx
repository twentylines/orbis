import { ThemeSetting } from '@/modules/themes/library/theme-setting';
import { useDesktopPreferences } from '@/desktop/preferences';
import { useState } from 'react';
import { IconDeviceDesktop, IconMoon, IconRestore, IconSun } from '@tabler/icons-react';
import { WallpaperSettings } from './wallpaper-settings';
import { useColourPresets } from '@/desktop/use-colour-presets';
import { NewPreset, OwnPresetCards } from './colour-presets';
import { ColourSettings, MenuBarSettings, MotionSettings, SurfaceSettings } from './material-settings';
import { AppOpeningSettings } from '@/desktop/app-opening-settings';
import { presetLabels, presetWallpaperPreviews, visibleThemePresets } from '@/desktop/wallpaper-presets';
import { AppearanceRange } from './appearance-controls';
import { Button } from '@/components/ui/Button';
import { SettingCard, SettingChoiceRow, SettingRow, SettingSwitchRow } from '../components/setting-rows/setting-rows';
import { Dialog, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/Dialog/Dialog';
import { PressedDialogContent } from '@/components/ui/Dialog/PressedDialogContent';
import './appearance.css';
import { useAppContext } from '@/context/app-context';
import { useDecided, useLook } from '@/modules/themes/active-look';
import { SoundList } from '@/modules/interface-theme/sound-settings';
import type { ThemeSounds } from '@/modules/interface-theme/theme-sound-engine';
import { useThemeSoundPreferences } from '@/modules/interface-theme/theme-sound-preferences';

const presetDescriptions: Record<(typeof visibleThemePresets)[number], string> = {
  frost: 'Pale green',
  graphite: 'Neutral grey',
  forest: 'Sage green',
  stone: 'Beige',
  ocean: 'Teal',
  blush: 'Dusty mauve',
  burgundy: 'Wine red',
  amber: 'Golden yellow',
  orange: 'Tangerine',
};

const modes = [
  { value: 'light', label: 'Light', icon: <IconSun size={18} aria-hidden="true" /> },
  { value: 'dark', label: 'Dark', icon: <IconMoon size={18} aria-hidden="true" /> },
  { value: 'system', label: 'System', icon: <IconDeviceDesktop size={18} aria-hidden="true" /> },
] as const;
const densities = [
  { value: 'comfortable', label: 'Comfortable' },
  { value: 'compact', label: 'Compact' },
] as const;

export function AppearanceReset({ open, onOpenChange, onReset }: { open: boolean; onOpenChange: (open: boolean) => void; onReset: () => void }) {
  return (
    <>
      <SettingCard id="appearance-reset" title="Reset" tab="Appearance">
        <SettingRow label="Reset customisation" detail="Colours, layout and windows go back to the defaults">
          <Button type="button" variant="outline" data-setting-review="reset-appearance" onClick={() => onOpenChange(true)}>
            Reset
          </Button>
        </SettingRow>
      </SettingCard>
      <Dialog open={open} onOpenChange={onOpenChange}>
        <PressedDialogContent
          kind="question"
          data-destructive
          size="md"
          className="appearance-reset-dialog"
          aria-describedby="appearance-reset-description"
        >
          <DialogHeader>
            <DialogTitle>Reset customisation?</DialogTitle>
          </DialogHeader>
          <DialogDescription id="appearance-reset-description">
            <p>This restores the defaults for:</p>
            <ul>
              <li>Server display name, colours, light/dark mode, text size and spacing.</li>
              <li>Wallpaper, material effects, motion, clock and dock settings.</li>
              <li>Home layout and pins, saved window positions and sizes, and app-opening preferences.</li>
            </ul>
            <p>Your selected theme pack and uploaded images are kept. Accounts, installed apps and their data are unchanged.</p>
          </DialogDescription>
          <DialogFooter className="appearance-reset-actions">
            <Button data-cancel type="button" variant="outline" onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button
              type="button"
              intent="danger"
              onClick={() => {
                onReset();
                onOpenChange(false);
              }}
            >
              Reset
            </Button>
          </DialogFooter>
        </PressedDialogContent>
      </Dialog>
    </>
  );
}

function ThemeSoundSettings({ accountId, theme }: { accountId: number; theme: { name: string; sounds: ThemeSounds } }) {
  const { enabled, volume, save } = useThemeSoundPreferences(accountId);
  return (
    <div data-theme-sound-settings="">
      <SettingCard title="Theme sounds" tab="Sounds">
        <SettingSwitchRow label="Play theme sounds" detail="In this browser" checked={enabled} onCheckedChange={(checked) => save(checked, volume)} />
        {enabled ? <AppearanceRange label="Volume" value={volume} max={100} onChange={(next) => save(true, next)} /> : null}
        {enabled ? <SoundList accountId={accountId} theme={theme} /> : null}
      </SettingCard>
    </div>
  );
}

export const Appearance = () => {
  const { preferences, update, reset, updateAppearance } = useDesktopPreferences();
  const decided = useDecided();
  const theme = useLook()?.theme;
  const { user } = useAppContext();
  const [resetOpen, setResetOpen] = useState(false);
  const [wallpaperSettingsRevision, setWallpaperSettingsRevision] = useState(0);
  const presets = useColourPresets();
  const hasPresets = !decided.has('palette');
  const hasMode = !decided.has('mode');

  return (
    <div className="appearance setting-cards">
      <div id="setting-theme-packs" className="setting-cards">
        <ThemeSetting />
      </div>
      {theme ? <ThemeSoundSettings accountId={user.id} theme={{ name: theme.name, sounds: theme.sounds ?? {} }} /> : null}
      {hasPresets || hasMode ? (
        <SettingCard id={hasPresets ? 'appearance-preset' : undefined} title="Colours" action={hasPresets ? <NewPreset /> : undefined}>
          {hasPresets ? (
            <div className="appearance-presets">
              {visibleThemePresets.map((value) => (
                <button
                  key={value}
                  type="button"
                  part="list.item"
                  className={`appearance-preset appearance-preset-${value}`}
                  aria-pressed={presets.isShown(value)}
                  onClick={() => presets.choose(value)}
                >
                  {preferences.wallpaperMode === 'theme' && (
                    <img hidden alt="" fetchPriority="low" decoding="async" src={presetWallpaperPreviews[value]} />
                  )}
                  <span className="appearance-swatch" aria-hidden="true">
                    <span className="appearance-swatch-light" />
                    <span className="appearance-swatch-dark" />
                  </span>
                  <strong part="list.item.label">{value === 'stone' ? 'Warm stone' : presetLabels[value]}</strong>
                  <small part="list.item.detail">{presetDescriptions[value]}</small>
                </button>
              ))}
              <OwnPresetCards presets={presets} />
            </div>
          ) : null}
          {hasMode ? (
            <SettingChoiceRow
              id="appearance-mode"
              label="Colour mode"
              value={preferences.mode}
              options={modes}
              onChange={(mode) => update({ mode })}
            />
          ) : null}
          {hasPresets ? (
            <>
              <SettingSwitchRow
                id="appearance-oled"
                label="OLED black"
                detail="In dark mode"
                checked={preferences.appearance.oledDark}
                onCheckedChange={(oledDark) => updateAppearance({ oledDark })}
              />
              <ColourSettings />
            </>
          ) : null}
        </SettingCard>
      ) : null}
      {decided.has('wallpaper') ? null : <WallpaperSettings key={`wallpaper-${wallpaperSettingsRevision}`} />}
      <SettingCard title="Display" tab="Appearance">
        <AppearanceRange
          id="appearance-text"
          label="Text size"
          min={85}
          max={150}
          value={preferences.appearance.textScale}
          onChange={(textScale) => updateAppearance({ textScale })}
          after={
            <Button
              type="button"
              size="icon"
              variant="ghost"
              aria-label="Reset text size"
              disabled={preferences.appearance.textScale === 100}
              onClick={() => updateAppearance({ textScale: 100 })}
            >
              <IconRestore size={18} aria-hidden="true" />
            </Button>
          }
        />
        {decided.has('spacing') ? null : (
          <SettingChoiceRow
            id="appearance-density"
            label="Spacing"
            value={preferences.density}
            options={densities}
            onChange={(density) => update({ density })}
          />
        )}
        {decided.has('glass') ? null : <SurfaceSettings key={`material-${wallpaperSettingsRevision}`} />}
        <MotionSettings />
      </SettingCard>
      {decided.has('bars') ? null : <MenuBarSettings />}
      <AppOpeningSettings />
      <AppearanceReset
        open={resetOpen}
        onOpenChange={setResetOpen}
        onReset={() => {
          reset();
          setWallpaperSettingsRevision((revision) => revision + 1);
        }}
      />
    </div>
  );
};
