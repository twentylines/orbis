import type { Weather, WeatherPlace } from '@runtipi/common/schemas/weather';
import { useQuery } from '@tanstack/react-query';
import { readJson } from '@/lib/dashboard-json';

/** Asks only where somebody chose a place. Without an answer there is no weather to show. */
export function useWeather(place: WeatherPlace | null) {
  const query = useQuery({
    queryKey: ['orbis-weather', place?.latitude, place?.longitude],
    queryFn: ({ signal }) =>
      readJson<Weather>(`/api/system/weather?latitude=${place?.latitude}&longitude=${place?.longitude}`, signal, 'The weather is not available'),
    enabled: place !== null,
    staleTime: 20 * 60_000,
    refetchInterval: 20 * 60_000,
    retry: false,
  });
  return (place && query.data) ?? null;
}

export const degrees = (celsius: number, unit: WeatherPlace['unit']) =>
  `${Math.round(unit === 'fahrenheit' ? celsius * 1.8 + 32 : celsius)}°`.replace(/^-0/, '0');

export const skyNames: Record<Weather['sky'], string> = {
  clear: 'clear',
  partly: 'partly cloudy',
  cloudy: 'cloudy',
  fog: 'fog',
  rain: 'rain',
  snow: 'snow',
  storm: 'thunderstorm',
};
