import { type Palette, type PaletteKey, type PaletteMode, paletteKeys, palettesFrom, readablePalette } from '@runtipi/common/schemas/colour-palette';
import { type PaletteChange, paletteLabels } from '@runtipi/common/schemas/colour-presets';
import { type CSSProperties, useId, useState } from 'react';
import { ColourPicker } from '@/components/ui/ColourPicker/ColourPicker';
import { LookTile } from '@/components/ui/LookTile/LookTile';
import './palette-editor.css';

const names = { light: 'Light', dark: 'Dark' } as const;
const all = 'all';

function warning(palette: Palette, mode: PaletteMode | undefined) {
  const labels = readablePalette(palette, mode).fixes.map(({ key }) => paletteLabels[key].toLowerCase());
  if (!labels.length) return '';
  const list = labels.length > 1 ? `${labels.slice(0, -1).join(', ')} and ${labels.at(-1)}` : labels[0];
  return `This would be hard to read, so Orbis shows a slightly different colour for ${list}.`;
}

/** Changes the colours of a preset or of a theme. Every change is there at once. */
export function PaletteEditor({
  palettes,
  usual,
  modes = ['light', 'dark'],
  shownMode,
  isTheme = false,
  source,
  onChange,
}: {
  palettes: Record<PaletteMode, Palette>;
  usual: Record<PaletteMode, Palette>;
  modes?: readonly PaletteMode[];
  shownMode: PaletteMode;
  isTheme?: boolean;
  /** Another one starts the colour picker afresh. */
  source: string;
  onChange: (change: PaletteChange) => void;
}) {
  const id = useId();
  const [chosenMode, setMode] = useState<PaletteMode | null>(null);
  const mode = chosenMode && modes.includes(chosenMode) ? chosenMode : modes.includes(shownMode) ? shownMode : (modes[0] ?? 'light');
  const [key, setKey] = useState<PaletteKey | typeof all>(all);
  const palette = palettes[mode];
  const colour = palette[key === all ? 'accent' : key];
  const label = key === all ? 'All colours' : paletteLabels[key];
  const only = (one: PaletteMode, change: Partial<Palette>): PaletteChange => ({ [one]: change });
  const wells = [all, ...paletteKeys] as const;
  return (
    <div className="palette-editor">
      <div className="palette-editor-modes" data-count={modes.length}>
        {modes.map((one) => (
          <button key={one} type="button" part="list.item" className="palette-editor-mode" aria-pressed={one === mode} onClick={() => setMode(one)}>
            <LookTile palette={readablePalette(palettes[one], isTheme ? undefined : one).palette} />
            <strong part="list.item.label">{names[one]}</strong>
          </button>
        ))}
      </div>
      <fieldset className="palette-editor-wells" aria-label={`${names[mode]} colours`}>
        {wells.map((one) => (
          <button key={one} type="button" part="list.item" className="palette-editor-well" aria-pressed={one === key} onClick={() => setKey(one)}>
            <span
              className="palette-editor-colour"
              data-all={one === all || undefined}
              style={
                {
                  '--well': palette[one === all ? 'accent' : one],
                  '--well-second': palette.surface,
                  '--well-third': palette.text,
                } as CSSProperties
              }
              aria-hidden="true"
            />
            <span part="list.item.label">{one === all ? 'All colours' : paletteLabels[one]}</span>
          </button>
        ))}
      </fieldset>
      <div className="palette-editor-picker">
        <p id={`${id}-about`}>
          {key === all
            ? modes.length > 1
              ? 'Choose one colour. Orbis makes the light and the dark colours from it.'
              : 'Choose one colour. Orbis makes the others from it.'
            : `${names[mode]} mode only.`}
        </p>
        <ColourPicker
          label={label}
          value={colour}
          sourceKey={`${source} ${mode} ${key}`}
          resetLabel="Use original colour"
          onChange={(hex) => {
            if (key !== all) return onChange(only(mode, { [key]: hex }));
            const made = palettesFrom(hex);
            onChange(Object.fromEntries(modes.map((one) => [one, made[one]])));
          }}
          onReset={() => {
            if (key === all) onChange(Object.fromEntries(modes.map((one) => [one, usual[one]])));
            else onChange(only(mode, { [key]: usual[mode][key] }));
          }}
        />
        <output className="palette-editor-note" aria-live="polite">
          {warning(palette, isTheme ? undefined : mode)}
        </output>
      </div>
    </div>
  );
}
