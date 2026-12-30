import { useQuery } from '@tanstack/react-query';
import { useId } from 'react';
import { getInstalledAppsOptions } from '@/api-client/@tanstack/react-query.gen';
import type { AppOpeningMode } from '@runtipi/common/schemas';
import { Button } from '@/components/ui/Button';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/Select/Select';
import { SettingCard, SettingChoiceRow, SettingFold, SettingRow } from '@/modules/settings/components/setting-rows/setting-rows';
import { useDesktopPreferences } from './preferences';

function AppOpeningSelect({ urn, name, id }: { urn: string; name: string; id?: string }) {
  const { preferences, update } = useDesktopPreferences();
  const value = preferences.appLaunch.apps[urn]?.mode ?? 'default';
  return (
    <Select
      value={value}
      disabled={preferences.appLaunch.mode === 'tab'}
      onValueChange={(nextValue) => {
        const apps = { ...preferences.appLaunch.apps };
        apps[urn] = { ...apps[urn] };
        if (nextValue === 'default') delete apps[urn].mode;
        else apps[urn].mode = nextValue as AppOpeningMode;
        update({ appLaunch: { ...preferences.appLaunch, apps } });
      }}
    >
      <SelectTrigger id={id} aria-label={`Open ${name}`}>
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        <SelectItem value="default">Use account default</SelectItem>
        <SelectItem value="window">In Orbis</SelectItem>
        <SelectItem value="tab">In a new tab</SelectItem>
      </SelectContent>
    </Select>
  );
}

export function AppOpeningPreference({ urn, name, label = name }: { urn: string; name: string; label?: string }) {
  const triggerId = useId();
  return (
    <div className="app-opening-select">
      <label htmlFor={triggerId}>{label}</label>
      <AppOpeningSelect urn={urn} name={name} id={triggerId} />
    </div>
  );
}

const ways = [
  { value: 'window', label: 'In Orbis' },
  { value: 'tab', label: 'In a new tab' },
] as const;

export function AppOpeningSettings() {
  const { preferences, update } = useDesktopPreferences();
  const apps = useQuery(getInstalledAppsOptions());
  const shown = apps.data?.installed.filter(({ info }) => !info.no_gui) ?? [];
  return (
    <SettingCard id="app-opening-heading" title="Opening apps" tab="Apps">
      <SettingChoiceRow
        label="Open apps"
        detail="Some apps always need a tab, and so do phones"
        value={preferences.appLaunch.mode}
        options={ways}
        onChange={(mode) => update({ appLaunch: { ...preferences.appLaunch, mode } })}
      />
      <SettingFold label="Choose for each app">
        {apps.isError ? (
          <SettingRow label="Your apps could not be read">
            <Button type="button" variant="outline" onClick={() => void apps.refetch()}>
              Try again
            </Button>
          </SettingRow>
        ) : null}
        {apps.isPending ? <p className="setting-quiet">Reading your apps…</p> : null}
        {apps.isSuccess && !shown.length ? <p className="setting-quiet">No apps yet.</p> : null}
        {shown.map(({ info }) => (
          <SettingRow key={info.urn} label={info.name} field>
            <AppOpeningSelect urn={info.urn} name={info.name} />
          </SettingRow>
        ))}
      </SettingFold>
    </SettingCard>
  );
}
