import type { WeatherPlace } from '@runtipi/common/schemas/weather';
import { IconMapPin } from '@tabler/icons-react';
import { useQuery } from '@tanstack/react-query';
import { useDeferredValue, useEffect, useState } from 'react';
import { Button } from '@/components/ui/Button';
import { Input } from '@/components/ui/Input';
import { useAppContext } from '@/context/app-context';
import { useDesktopPreferences } from '@/desktop/preferences';
import { readJson } from '@/lib/dashboard-json';
import { SettingChoiceRow, SettingFold } from '../setting-rows/setting-rows';
import './weather-setting.css';

const units = [
  { value: 'celsius', label: '°C' },
  { value: 'fahrenheit', label: '°F' },
] as const;

/** The city a time zone is named after. One like UTC has none. */
export const cityOf = (zone: string | undefined) => {
  const [area = '', ...rest] = zone?.split('/') ?? [];
  return rest.length && area !== 'Etc' ? (rest.at(-1) ?? '').replaceAll('_', ' ') : '';
};

const where = ({ name, region }: WeatherPlace) => [name, region].filter(Boolean).join(', ');
const readPlaces = (name: string, zone: string, signal: AbortSignal) =>
  readJson<WeatherPlace[]>(
    `/api/system/weather/places?${new URLSearchParams({ name, ...(zone && { zone }) })}`,
    signal,
    'Places cannot be looked up',
  );

/** Where the weather in the dots of the bar is from. The time zone of the server says where that may be. */
export function WeatherSetting() {
  const { preferences, commit } = useDesktopPreferences();
  const { userSettings } = useAppContext();
  const place = preferences.weather;
  const [text, setText] = useState('');
  const [wanted, setWanted] = useState('');
  const zone = [userSettings.timeZone, Intl.DateTimeFormat().resolvedOptions().timeZone].find((name) => cityOf(name)) ?? '';
  useEffect(() => {
    const timer = window.setTimeout(() => setWanted(text.trim()), 250);
    return () => window.clearTimeout(timer);
  }, [text]);
  const search = useQuery({
    queryKey: ['orbis-weather-places', wanted],
    queryFn: ({ signal }) => readPlaces(wanted, '', signal),
    enabled: wanted.length > 1,
    staleTime: 60 * 60_000,
    placeholderData: (before) => before,
    retry: false,
  });
  const [asking, setAsking] = useState(false);
  const [failed, setFailed] = useState(false);
  const choose = (weather: WeatherPlace | null) => {
    setText('');
    setWanted('');
    setFailed(false);
    void commit({ weather: weather && place ? { ...weather, unit: place.unit } : weather });
  };
  const near = async () => {
    setAsking(true);
    setFailed(false);
    try {
      const [first] = await readPlaces(cityOf(zone), zone, AbortSignal.timeout(10_000));
      if (first) choose(first);
      else setFailed(true);
    } catch {
      setFailed(true);
    } finally {
      setAsking(false);
    }
  };
  const looks = text.trim().length > 1;
  const places = useDeferredValue(looks && wanted ? (search.data ?? []) : []);
  const none = looks && wanted === text.trim() && search.isSuccess && !search.isPlaceholderData && !search.data.length;
  return (
    <SettingFold id="setting-weather" label="Weather" detail={place ? where(place) : 'Off'}>
      <Input
        id="setting-weather-place"
        aria-label="City"
        placeholder="City"
        value={text}
        autoComplete="off"
        maxLength={80}
        onChange={(event) => setText(event.target.value)}
        onKeyDown={(event) => {
          if (event.key !== 'Enter' || event.nativeEvent.isComposing) return;
          event.preventDefault();
          if (places[0] && wanted === text.trim()) choose(places[0]);
        }}
      />
      {failed || none || (looks && search.isError) ? (
        <output className="setting-quiet">{none ? 'No such place' : 'Places cannot be looked up right now'}</output>
      ) : null}
      {looks ? (
        <div className="weather-places">
          {places.map((found) => (
            <button key={`${found.latitude},${found.longitude}`} type="button" onClick={() => choose(found)}>
              <strong>{found.name}</strong>
              <small>{found.region}</small>
            </button>
          ))}
        </div>
      ) : place ? (
        <>
          <SettingChoiceRow label="Unit" value={place.unit} options={units} onChange={(unit) => void commit({ weather: { ...place, unit } })} />
          <div className="weather-end">
            <a className="weather-source" href="https://open-meteo.com/" target="_blank" rel="noreferrer">
              Weather data by Open-Meteo.com
            </a>
            <Button type="button" variant="outline" onClick={() => choose(null)}>
              Turn off
            </Button>
          </div>
        </>
      ) : zone ? (
        <div className="weather-places">
          <button type="button" disabled={asking} aria-busy={asking || undefined} onClick={() => void near()}>
            <IconMapPin size={20} aria-hidden="true" />
            <strong>{cityOf(zone)}</strong>
            <small>From the time zone</small>
          </button>
        </div>
      ) : null}
    </SettingFold>
  );
}
