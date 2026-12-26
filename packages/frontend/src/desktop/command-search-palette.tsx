import { useState, type CSSProperties } from 'react';
import type { ColourPreset } from '@runtipi/common/schemas/colour-palette';
import { choosePreset, type OwnPreset, presetName } from '@runtipi/common/schemas/colour-presets';
import { useDesktopPreferences } from './preferences';
import { useColourPresets } from './use-colour-presets';
import { presetWallpaperColours } from './wallpaper-presets';

export function SearchPalette({ presets }: { presets: readonly (ColourPreset | OwnPreset)[] }) {
  const { preferences, commit, syncState } = useDesktopPreferences();
  const { choose, isShown } = useColourPresets();
  const [attempt, setAttempt] = useState<ColourPreset | OwnPreset | null>(null);
  const select = (preset: ColourPreset | OwnPreset) => {
    setAttempt(preset);
    choose(preset);
  };
  return (
    <section part="section" className="desktop-search-group" aria-label="Colour presets">
      <h3 part="section.title">
        Colour presets<span>{presets.length}</span>
      </h3>
      <div className="desktop-search-palettes">
        {presets.map((preset) => (
          <button
            part="button"
            type="button"
            key={typeof preset === 'string' ? preset : `own ${preset.id}`}
            data-search-preset
            data-search-result
            onKeyDown={(event) => {
              if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
              const results = [
                ...(event.currentTarget.closest('.desktop-search-results')?.querySelectorAll<HTMLButtonElement>('[data-search-result]') ?? []),
              ];
              const index = results.indexOf(event.currentTarget);
              event.preventDefault();
              const next = event.key === 'Home' ? 0 : event.key === 'End' ? results.length - 1 : index + (event.key === 'ArrowDown' ? 1 : -1);
              if (next < 0) document.getElementById('orbis-command-query')?.focus();
              else results[Math.min(next, results.length - 1)]?.focus();
            }}
            aria-label={`Use ${presetName(preset)} colour preset`}
            aria-pressed={isShown(preset)}
            disabled={syncState === 'loading'}
            onClick={() => select(preset)}
          >
            <span
              className="desktop-search-palette-swatch"
              aria-hidden="true"
              style={
                {
                  '--search-palette-colour': typeof preset === 'string' ? presetWallpaperColours[preset].themeColour : preset.light.accent,
                } as CSSProperties
              }
            />
            <strong part="button.label">{presetName(preset)}</strong>
          </button>
        ))}
      </div>
      {attempt && syncState === 'error' ? (
        <p role="alert">
          This colour could not be saved.{' '}
          <button part="button" type="button" onClick={() => void commit(choosePreset(preferences, attempt)).catch(() => undefined)}>
            Retry
          </button>
        </p>
      ) : null}
    </section>
  );
}
