import { useId } from 'react';
import { Link } from 'react-router';
import { Button } from '@/components/ui/Button';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/Select/Select';
import { useAppContext } from '@/context/app-context';
import { useDesktopPreferences } from '@/desktop/preferences';
import { useLook } from '../active-look';
import { ThemeColourSetting } from './theme-colours';
import { usable, useInstalledThemes, useShownTheme, useThemeChanges } from './themes-api';
import './themes.css';

const own = 'orbis';

function PowerSetting() {
  const id = useId();
  const { preferences, update } = useDesktopPreferences();
  return (
    <section className="appearance-section" aria-labelledby={id}>
      <div>
        <h2 id={id}>Turn off and Restart control</h2>
        <p>What the Turn off box of this theme acts on.</p>
      </div>
      <div>
        <Select
          value={preferences.powerControl ?? 'orbis'}
          onValueChange={(value) => update({ powerControl: value === 'server' ? 'server' : 'orbis' })}
        >
          <SelectTrigger aria-label="Turn off and Restart control">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="orbis">Orbis</SelectItem>
            <SelectItem value="server">This server</SelectItem>
          </SelectContent>
        </Select>
        <p>{preferences.powerControl === 'server' ? 'All apps stop with the server.' : 'The server and your apps keep running.'}</p>
      </div>
    </section>
  );
}

export function ThemeSetting() {
  const id = useId();
  const { user } = useAppContext();
  const hasBox = Boolean(useLook()?.theme?.power);
  const shown = useShownTheme();
  const installed = useInstalledThemes();
  const { busy, problem, use } = useThemeChanges();
  const themes = installed.data?.themes ?? [];
  const current = themes.find((theme) => theme.id === shown?.id);
  const failed = problem?.message ?? installed.data?.problem ?? (installed.error ? 'The installed themes could not be read.' : null);
  return (
    <>
      <section className="appearance-section theme-selection-section" aria-labelledby={`${id}-heading`}>
        <div>
          <h2 id={`${id}-heading`}>Theme</h2>
        </div>
        <div className="theme-packs-settings">
          <Select
            value={shown?.id ?? own}
            disabled={busy !== null}
            onValueChange={(value) => {
              if (value !== (shown?.id ?? own)) void use(themes.find((theme) => theme.id === value) ?? null);
            }}
          >
            <SelectTrigger id={`${id}-select`} aria-label="Theme">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={own}>Default</SelectItem>
              {shown && !current ? (
                <SelectItem value={shown.id} disabled>
                  {shown.name}
                </SelectItem>
              ) : null}
              {themes.map((theme) => (
                <SelectItem key={theme.id} value={theme.id} disabled={!usable(theme)}>
                  {theme.name}
                  {usable(theme) ? '' : ' (cannot be used)'}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          {current?.schemes.length ? (
            <Select value={shown?.scheme ?? own} disabled={busy !== null} onValueChange={(value) => void use(current, value === own ? null : value)}>
              <SelectTrigger id={`${id}-colours`} aria-label={`Colours of ${current.name}`}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={own}>Standard colours</SelectItem>
                {current.schemes.map((scheme) => (
                  <SelectItem key={scheme.id} value={scheme.id}>
                    {scheme.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          ) : null}
          <Button asChild className="theme-settings-store-link">
            <Link to="/app-store?view=themes">Browse themes</Link>
          </Button>
          {failed ? (
            <p className="theme-setting-line" role="alert">
              {failed}
            </p>
          ) : null}
        </div>
      </section>
      {current && installed.data?.manage && usable(current) ? <ThemeColourSetting theme={current} scheme={shown?.scheme ?? null} /> : null}
      {hasBox && user.operator ? <PowerSetting /> : null}
    </>
  );
}
