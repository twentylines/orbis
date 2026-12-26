import { ThemeSetting } from '@/modules/themes/library/theme-setting';
import { defaultDesktopPreferences, isPreferences, normalisePreferences, useDesktopPreferences } from '@/desktop/preferences';
import { useRef, useState } from 'react';
import { isComposingInput } from '@/lib/keyboard-input';
import { ColourModeChoice } from '@/desktop/colour-mode-choice';
import { WallpaperSettings } from './wallpaper-settings';
import { useColourPresets } from '@/desktop/use-colour-presets';
import { OwnPresetCards } from './colour-presets';
import { ColourSettings, MaterialSettings } from './material-settings';
import { joinedOwnColours, PresetProblem } from '@runtipi/common/schemas/colour-presets';
import { preferenceCacheLimit } from '@/desktop/appearance-cache';
import { AppOpeningSettings } from '@/desktop/app-opening-settings';
import { presetLabels, presetWallpaperPreviews, visibleThemePresets } from '@/desktop/wallpaper-presets';
import { AppearanceRange } from './appearance-controls';
import { Button } from '@/components/ui/Button';
import { Switch } from '@/components/ui/Switch/Switch';
import { Dialog, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/Dialog/Dialog';
import { PressedDialogContent } from '@/components/ui/Dialog/PressedDialogContent';
import './appearance.css';
import { useDebouncedPreferenceSave } from '../hooks/use-debounced-preference-save';
import { useUserContext } from '@/context/user-context';
import { useAppContext } from '@/context/app-context';
import { usePreferenceNameDraft } from '@/desktop/preference-name-draft';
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

export function AppearanceReset({ open, onOpenChange, onReset }: { open: boolean; onOpenChange: (open: boolean) => void; onReset: () => void }) {
  return (
    <>
      <section className="appearance-section" aria-labelledby="appearance-reset">
        <div>
          <h2 id="appearance-reset">Reset customisation</h2>
          <p>Restore the default appearance and workspace settings.</p>
        </div>
        <div className="appearance-actions">
          <Button type="button" variant="outline" data-setting-review="reset-appearance" onClick={() => onOpenChange(true)}>
            Reset
          </Button>
        </div>
      </section>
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
    <section className="appearance-section" aria-labelledby="appearance-theme-sounds" data-theme-sound-settings="">
      <div>
        <h2 id="appearance-theme-sounds">Theme sounds</h2>
        <p>Play the sounds of your theme in this browser, or choose your own.</p>
      </div>
      <div className="appearance-material-controls">
        <Switch label="Play theme sounds" checked={enabled} onCheckedChange={(checked) => save(checked, volume)} />
        {enabled ? <AppearanceRange label="Theme sound volume" value={volume} max={100} onChange={(next) => save(true, next)} /> : null}
        {enabled ? <SoundList accountId={accountId} theme={theme} /> : null}
      </div>
    </section>
  );
}

export const Appearance = () => {
  const { preferences, update, commit, reset, syncState, updateAppearance } = useDesktopPreferences();
  const decided = useDecided();
  const theme = useLook()?.theme;
  const { sessionAbortSignal } = useUserContext();
  const { user } = useAppContext();
  const { name, setName, acknowledge: acknowledgeName } = usePreferenceNameDraft(preferences.serverName);
  const [nameEdit, setNameEdit] = useState<{ draft: string; signal: AbortSignal } | null>(null);
  const [nameInvalid, setNameInvalid] = useState(false);
  const [message, setMessage] = useState('');
  const [resetOpen, setResetOpen] = useState(false);
  const [wallpaperSettingsRevision, setWallpaperSettingsRevision] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const presets = useColourPresets();
  const finishName = () => {
    const invalid = !name.trim() || name.trim().length > 40;
    setNameInvalid(invalid);
    if (!invalid) setNameEdit({ draft: name, signal: sessionAbortSignal });
  };
  const submittedName = nameEdit?.signal === sessionAbortSignal && nameEdit.draft === name && name !== preferences.serverName ? name : null;
  const nameSave = useDebouncedPreferenceSave(
    submittedName,
    async () => {
      const serverName = name.trim();
      if (serverName !== preferences.serverName) await commit({ serverName });
      acknowledgeName(name, serverName);
      setNameEdit((edit) => (edit?.draft === name && edit.signal === sessionAbortSignal ? null : edit));
    },
    { delay: 0, signal: sessionAbortSignal, ready: syncState !== 'loading', unsaved: name !== preferences.serverName },
  );

  const exportSettings = () => {
    setMessage('');
    const exported = { ...preferences, appearance: { ...preferences.appearance, wallpaperImage: null } };
    const blob = new Blob([JSON.stringify(exported, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = 'orbis-appearance-workspace.json';
    link.click();
    URL.revokeObjectURL(url);
  };

  const importSettings = async (file?: File) => {
    if (!file) return;
    setMessage('');
    if (file.size > preferenceCacheLimit) {
      setMessage('The settings file is too large.');
      return;
    }
    try {
      const value: unknown = JSON.parse(await file.text());
      if (!isPreferences(value)) throw new Error('Invalid appearance settings');
      const imported = normalisePreferences(value);
      const colours = joinedOwnColours(preferences.colours, value.colours);
      update({ ...imported, colours, appearance: { ...imported.appearance, wallpaperImage: null } });
      setWallpaperSettingsRevision((revision) => revision + 1);
      setName(value.serverName);
    } catch (error) {
      setMessage(error instanceof PresetProblem ? error.message : 'This file does not contain valid appearance settings.');
    }
  };

  return (
    <div className="appearance">
      <section className="appearance-section" aria-labelledby="appearance-server-name">
        <div>
          <h2 id="appearance-server-name">Server name</h2>
          <p>Shown in the system bar and workspace.</p>
        </div>
        <div className="appearance-name">
          <div>
            <input
              id="desktop-server-name"
              part="field"
              aria-labelledby="appearance-server-name"
              aria-invalid={nameInvalid || undefined}
              aria-describedby={nameInvalid ? 'appearance-server-name-error' : undefined}
              value={name}
              maxLength={40}
              onChange={(event) => {
                setNameEdit(null);
                setName(event.target.value);
                setNameInvalid(false);
              }}
              onBlur={finishName}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && !isComposingInput(event.nativeEvent)) {
                  event.preventDefault();
                  event.currentTarget.blur();
                }
              }}
            />
          </div>
          {nameInvalid ? (
            <p id="appearance-server-name-error" role="alert">
              Use a name between 1 and 40 characters.
            </p>
          ) : null}
          {nameSave.error ? (
            <div role="alert">
              <p>{nameSave.error}</p>
              <Button type="button" variant="outline" onClick={nameSave.retry}>
                Retry
              </Button>
            </div>
          ) : null}
        </div>
      </section>
      <div id="setting-theme-packs">
        <ThemeSetting />
      </div>
      {theme ? <ThemeSoundSettings accountId={user.id} theme={{ name: theme.name, sounds: theme.sounds ?? {} }} /> : null}
      {decided.has('palette') ? null : (
        <section className="appearance-section" aria-labelledby="appearance-preset">
          <div>
            <h2 id="appearance-preset">Colour presets</h2>
            <p>Applies to buttons, the logo, panels, menus and notifications. Each preset has light and dark colours.</p>
          </div>
          <div className="appearance-preset-controls">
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
            <ColourSettings />
          </div>
        </section>
      )}
      {decided.has('wallpaper') ? null : <WallpaperSettings key={`wallpaper-${wallpaperSettingsRevision}`} />}
      {decided.has('mode') ? null : (
        <section className="appearance-section" aria-labelledby="appearance-mode">
          <div>
            <h2 id="appearance-mode">Colour mode</h2>
            <p>
              {!decided.has('palette') && preferences.mode === 'system' && preferences.appearance.oledDark
                ? 'System uses OLED in dark mode.'
                : 'Follow this device’s setting, or choose a mode.'}
            </p>
          </div>
          <ColourModeChoice
            mode={preferences.mode}
            oledDark={preferences.appearance.oledDark}
            hasOled={!decided.has('palette')}
            onChange={({ mode, oledDark }) => update({ ...preferences, mode, appearance: { ...preferences.appearance, oledDark } })}
          />
        </section>
      )}
      <section className="appearance-section" aria-labelledby="appearance-text">
        <div>
          <h2 id="appearance-text">Text size</h2>
          <p>Change text throughout Orbis. Browser zoom still applies.</p>
        </div>
        <div className="appearance-material-controls">
          <AppearanceRange
            label="Interface text"
            min={85}
            max={150}
            value={preferences.appearance.textScale}
            onChange={(textScale) => updateAppearance({ textScale })}
          />
          <div className="appearance-actions">
            <button part="button" type="button" onClick={() => updateAppearance({ textScale: 100 })}>
              <span className="orbis-control-label">Reset text size</span>
            </button>
          </div>
        </div>
      </section>
      <MaterialSettings key={`material-${wallpaperSettingsRevision}`} />
      <AppOpeningSettings />
      {decided.has('spacing') ? null : (
        <section className="appearance-section" aria-labelledby="appearance-density">
          <div>
            <h2 id="appearance-density">Density</h2>
            <p>Compact fits more cards and rows by reducing spacing across Home, Apps, Store, Monitor and Settings. Text size stays the same.</p>
          </div>
          <SelectionGroup className="appearance-choice">
            <button
              part="button"
              type="button"
              aria-pressed={preferences.density === 'comfortable'}
              onClick={() => update({ density: 'comfortable' })}
            >
              <span className="orbis-control-label">Comfortable</span>
            </button>
            <button part="button" type="button" aria-pressed={preferences.density === 'compact'} onClick={() => update({ density: 'compact' })}>
              <span className="orbis-control-label">Compact</span>
            </button>
          </SelectionGroup>
        </section>
      )}
      <section className="appearance-section" aria-labelledby="appearance-transfer">
        <div>
          <h2 id="appearance-transfer">Import and export</h2>
          <p>Export or import theme and workspace settings. Credentials and uploaded images are excluded.</p>
        </div>
        <div className="appearance-actions">
          <button part="button" type="button" onClick={exportSettings}>
            <span className="orbis-control-label">Export settings</span>
          </button>
          <button part="button" type="button" onClick={() => inputRef.current?.click()}>
            <span className="orbis-control-label">Import settings</span>
          </button>
          <input
            ref={inputRef}
            type="file"
            accept="application/json,.json"
            aria-label="Select appearance and workspace settings file"
            onChange={(event) => {
              void importSettings(event.target.files?.[0]);
              event.target.value = '';
            }}
            hidden
          />
        </div>
      </section>
      <AppearanceReset
        open={resetOpen}
        onOpenChange={setResetOpen}
        onReset={() => {
          reset();
          setWallpaperSettingsRevision((revision) => revision + 1);
          setName(defaultDesktopPreferences.serverName);
          setMessage('');
        }}
      />
      <output className="appearance-feedback" aria-live="polite">
        {message}
      </output>
    </div>
  );
};
import { SelectionGroup } from '@/components/ui/SelectionGroup/SelectionGroup';
