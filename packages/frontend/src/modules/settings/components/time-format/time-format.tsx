import { useDesktopPreferences } from '@/desktop/preferences';
import { SettingChoiceRow } from '../setting-rows/setting-rows';

const formats = [
  { value: '12h', label: '12-hour' },
  { value: '24h', label: '24-hour' },
] as const;

export function TimeFormat() {
  const { preferences, updateAppearance } = useDesktopPreferences();
  return (
    <SettingChoiceRow
      id="setting-time-format"
      label="Time format"
      value={preferences.appearance.timeFormat}
      options={formats}
      onChange={(timeFormat) => updateAppearance({ timeFormat })}
    />
  );
}
