import { useId } from 'react';
import { Link } from 'react-router';
import { Button } from '@/components/ui/Button';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/Select/Select';
import { useAppContext } from '@/context/app-context';
import { useDesktopPreferences } from '@/desktop/preferences';
import { SettingCard, SettingRow } from '@/modules/settings/components/setting-rows/setting-rows';
import { useLook } from '../active-look';
import { ThemeColourSetting } from './theme-colours';
import { usable, useInstalledThemes, useShownTheme, useThemeChanges } from './themes-api';
import './themes.css';

const own = 'orbis';

function PowerSetting() {
  const id = useId();
  const { preferences, update } = useDesktopPreferences();
  return (
    <SettingRow
      label="Turn off and Restart"
      detail={preferences.powerControl === 'server' ? 'All apps stop with the server' : 'The server and your apps keep running'}
      labelId={id}
      field
    >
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
    </SettingRow>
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
      <SettingCard
        title="Theme"
        tab="Themes"
        action={
          <Button asChild variant="outline">
            <Link to="/app-store?view=themes">Browse themes</Link>
          </Button>
        }
      >
        <SettingRow
          label="In use"
          field
          problem={
            failed ? (
              <p className="setting-row-problem" role="alert">
                {failed}
              </p>
            ) : null
          }
        >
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
        </SettingRow>
        {current?.schemes.length ? (
          <SettingRow label="Colours" field>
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
          </SettingRow>
        ) : null}
        {hasBox && user.operator ? <PowerSetting /> : null}
      </SettingCard>
      {current && installed.data?.manage && usable(current) ? <ThemeColourSetting theme={current} scheme={shown?.scheme ?? null} /> : null}
    </>
  );
}
