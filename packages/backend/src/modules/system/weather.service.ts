import { Injectable, ServiceUnavailableException } from '@nestjs/common';
import type { Sky, Weather, WeatherPlace } from '@runtipi/common/schemas/weather';
import { type } from 'arktype';
import { readBoundedBody } from './bounded-body';

const forecast = 'https://api.open-meteo.com/v1/forecast';
const search = 'https://geocoding-api.open-meteo.com/v1/search';
const refreshAfter = 20 * 60_000;
const retryAfter = 2 * 60_000;
const goodFor = 2 * 60 * 60_000;
const mostPlaces = 16;

const reading = type({ current: { temperature_2m: '-100 <= number <= 70', weather_code: '0 <= number.integer <= 99', is_day: '0 | 1' } });
const found = type({
  'results?': type({
    name: 'string',
    latitude: 'number',
    longitude: 'number',
    'admin1?': 'string',
    'country?': 'string',
    'country_code?': 'string',
    'timezone?': 'string',
  }).array(),
});
const fahrenheit = new Set(['US', 'BS', 'BZ', 'KY', 'PW', 'LR', 'FM', 'MH', 'PR', 'GU', 'VI', 'AS', 'MP']);

/** The numbers are those of the World Meteorological Organization. */
export function skyOf(code: number): Sky {
  if (code <= 1) return 'clear';
  if (code === 2) return 'partly';
  if (code === 45 || code === 48) return 'fog';
  if (code >= 95) return 'storm';
  if ((code >= 71 && code <= 77) || code === 85 || code === 86) return 'snow';
  return code >= 51 ? 'rain' : 'cloudy';
}

// Only the place somebody chose or typed leaves the server, never who asks.
async function ask(address: string, query: Record<string, string>, limit: number): Promise<unknown> {
  const response = await fetch(`${address}?${new URLSearchParams(query)}`, {
    redirect: 'error',
    signal: AbortSignal.timeout(6000),
    headers: { Accept: 'application/json' },
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error('The weather service did not answer');
  }
  return JSON.parse(await readBoundedBody(response, limit));
}

type Entry = { weather?: Weather; asked: number; running?: Promise<void> };

@Injectable()
export class WeatherService {
  private readonly entries = new Map<string, Entry>();

  /** About a kilometre is exact enough for the weather. */
  async read(latitude: number, longitude: number): Promise<Weather> {
    const key = `${latitude.toFixed(2)},${longitude.toFixed(2)}`;
    const entry = this.entries.get(key) ?? { asked: Number.NEGATIVE_INFINITY };
    this.entries.delete(key);
    this.entries.set(key, entry);
    const [oldest] = this.entries.keys();
    if (this.entries.size > mostPlaces && oldest !== undefined) this.entries.delete(oldest);
    const now = Date.now();
    if (now - (entry.weather?.at ?? Number.NEGATIVE_INFINITY) >= refreshAfter && now - entry.asked >= retryAfter && !entry.running) {
      entry.asked = now;
      entry.running = this.refresh(entry, key).finally(() => {
        entry.running = undefined;
      });
    }
    await entry.running;
    if (!entry.weather || Date.now() - entry.weather.at > goodFor) throw new ServiceUnavailableException('The weather is not available right now.');
    return entry.weather;
  }

  /** The places of a time zone come first when it is known. */
  async places(name: string, zone?: string): Promise<WeatherPlace[]> {
    const answer = await ask(search, { name, count: '6', language: 'en', format: 'json' }, 65_536)
      .then((value) => found(value))
      .catch(() => null);
    if (!answer || answer instanceof type.errors) throw new ServiceUnavailableException('Places cannot be looked up right now.');
    const results = answer.results ?? [];
    const near = zone ? results.filter(({ timezone }) => timezone === zone) : [];
    return (near.length ? near : results).map(({ name: place, latitude, longitude, admin1, country, country_code }) => {
      const region = [admin1 === place ? undefined : admin1, country].filter(Boolean).join(', ').slice(0, 80);
      return {
        name: place.slice(0, 80),
        ...(region && { region }),
        latitude: Number(latitude.toFixed(2)),
        longitude: Number(longitude.toFixed(2)),
        unit: fahrenheit.has(country_code ?? '') ? 'fahrenheit' : 'celsius',
      };
    });
  }

  private async refresh(entry: Entry, key: string) {
    const [latitude = '', longitude = ''] = key.split(',');
    try {
      const { current } = reading.assert(await ask(forecast, { latitude, longitude, current: 'temperature_2m,weather_code,is_day' }, 8192));
      entry.weather = { sky: skyOf(current.weather_code), day: current.is_day === 1, celsius: current.temperature_2m, at: Date.now() };
    } catch {
      // The last weather stays for a while, and the next question tries again.
    }
  }
}
