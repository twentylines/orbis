import type { PaletteChange } from '@runtipi/common/schemas/colour-presets';
import { isThemeCopy, type Palettes } from '@runtipi/common/schemas/theme/recolour';
import { useEffect, useId, useRef, useState } from 'react';
import { Button } from '@/components/ui/Button';
import { useDesktopPreferences } from '@/desktop/preferences';
import { PaletteEditor } from '@/modules/settings/containers/palette-editor';
import { useDecided } from '../active-look';
import { followNow, themeRequests, useThemeChanges, useThemeColours, type InstalledTheme } from './themes-api';

const settled = 350;
const joined = (first: PaletteChange, second: PaletteChange): PaletteChange => ({
  ...((first.light || second.light) && { light: { ...first.light, ...second.light } }),
  ...((first.dark || second.dark) && { dark: { ...first.dark, ...second.dark } }),
});

/** The editor shows a change at once. The theme on the screen follows as soon as the hand rests. */
function useRecolour(theme: InstalledTheme, saved: Palettes | undefined) {
  const { problem, run } = useThemeChanges();
  const [wanted, setWanted] = useState<PaletteChange>({});
  const waiting = useRef<PaletteChange>({});
  const timer = useRef<number | undefined>(undefined);
  const sending = useRef(false);
  const { id } = theme;
  const send = async () => {
    window.clearTimeout(timer.current);
    if (sending.current || !Object.keys(waiting.current).length) return;
    sending.current = true;
    const change = waiting.current;
    waiting.current = {};
    const isDone = await run(`colours ${id}`, async () => {
      await themeRequests.recolour(id, change);
      await followNow();
    });
    sending.current = false;
    if (Object.keys(waiting.current).length) void send();
    else if (!isDone) setWanted({});
  };
  const latest = useRef(send);
  latest.current = send;
  useEffect(() => () => void latest.current(), []);
  // biome-ignore lint/correctness/useExhaustiveDependencies: What was saved takes the place of what was wanted.
  useEffect(() => {
    if (!sending.current && !Object.keys(waiting.current).length) setWanted({});
  }, [saved]);
  return {
    problem,
    palettes: saved && { light: { ...saved.light, ...wanted.light }, dark: { ...saved.dark, ...wanted.dark } },
    change: (next: PaletteChange) => {
      waiting.current = joined(waiting.current, next);
      setWanted((current) => joined(current, next));
      window.clearTimeout(timer.current);
      timer.current = window.setTimeout(() => void latest.current(), settled);
    },
  };
}

function CopyColours({ theme }: { theme: InstalledTheme }) {
  const { resolvedMode } = useDesktopPreferences();
  const [last, setLast] = useState<{ palettes: Palettes; usual: Palettes; modes: ('light' | 'dark')[] }>();
  const { data, error } = useThemeColours(theme);
  useEffect(() => {
    if (data) setLast(data);
  }, [data]);
  const known = data ?? last;
  const { palettes, change, problem } = useRecolour(theme, known?.palettes);
  const failed = problem?.message ?? (error && !known ? 'The colours of this theme could not be read.' : null);
  return (
    <>
      {known && palettes ? (
        <PaletteEditor
          isTheme
          palettes={palettes}
          usual={known.usual}
          modes={known.modes}
          shownMode={resolvedMode}
          source={theme.id}
          onChange={(next) =>
            change(known.modes.length > 1 ? next : { light: next[known.modes[0] ?? 'light'], dark: next[known.modes[0] ?? 'light'] })
          }
        />
      ) : null}
      {failed ? (
        <p className="theme-setting-line" role="alert">
          {failed}
        </p>
      ) : null}
    </>
  );
}

/** Colours of a theme that brings its own. Only a copy is changed, so the theme itself can still be updated. */
export function ThemeColourSetting({ theme, scheme }: { theme: InstalledTheme; scheme: string | null }) {
  const id = useId();
  const decided = useDecided();
  const { busy, problem, copy } = useThemeChanges();
  if (!decided.has('palette')) return null;
  const isCopy = isThemeCopy(theme);
  return (
    <section className="appearance-section" aria-labelledby={id}>
      <div>
        <h2 id={id}>Theme colours</h2>
        <p>
          {isCopy
            ? 'The wallpaper follows when the theme has one that fits. Icons keep their colours.'
            : `Make a copy of ${theme.name} to change its colours. The theme itself stays.`}
        </p>
      </div>
      <div className="appearance-preset-controls">
        {isCopy ? (
          <CopyColours key={theme.id} theme={theme} />
        ) : (
          <div className="appearance-actions">
            <Button type="button" disabled={busy !== null} onClick={() => void copy(theme, scheme)}>
              {busy ? 'Copying…' : 'Make an editable copy'}
            </Button>
          </div>
        )}
        {problem ? (
          <p className="theme-setting-line" role="alert">
            {problem.message}
          </p>
        ) : null}
      </div>
    </section>
  );
}
