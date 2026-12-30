import { LoggerService } from '@/core/logger/logger.service';
import type { NestMiddleware, INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { AuthGuard } from '../auth/auth.guard';
import { WeatherController } from './weather.controller';
import { skyOf, WeatherService } from './weather.service';

const sample = (temperature_2m = 11.4, weather_code = 61, is_day = 1) => ({ current: { temperature_2m, weather_code, is_day } });
const fetched = vi.fn<(address: string, options: RequestInit) => Promise<Response>>();
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(Date.parse('2026-12-30T12:00:00Z'));
  fetched.mockReset().mockImplementation(async () => Response.json(sample()));
  vi.stubGlobal('fetch', fetched);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});
const later = (minutes: number) => vi.setSystemTime(Date.now() + minutes * 60_000);

it('asks for a rounded place only, once for everybody, and again after a while', async () => {
  const weather = new WeatherService();
  const [first, second] = await Promise.all([weather.read(52.52437, 13.41053), weather.read(52.5201, 13.4149)]);
  expect(first).toEqual({ sky: 'rain', day: true, celsius: 11.4, at: Date.now() });
  expect(second).toEqual(first);
  expect(fetched).toHaveBeenCalledOnce();
  expect(fetched.mock.calls[0]?.[0]).toBe(
    'https://api.open-meteo.com/v1/forecast?latitude=52.52&longitude=13.41&current=temperature_2m%2Cweather_code%2Cis_day',
  );
  expect(fetched.mock.calls[0]?.[1].headers).toEqual({ Accept: 'application/json' });
  later(19);
  await weather.read(52.52, 13.41);
  expect(fetched).toHaveBeenCalledOnce();
  later(2);
  await weather.read(52.52, 13.41);
  expect(fetched).toHaveBeenCalledTimes(2);
});

it('keeps the last weather through a short outage, never an old one, and does not ask in a row', async () => {
  const weather = new WeatherService();
  await weather.read(1, 1);
  fetched.mockRejectedValue(new Error('offline'));
  later(30);
  expect((await weather.read(1, 1)).celsius).toBe(11.4);
  await weather.read(1, 1);
  expect(fetched).toHaveBeenCalledTimes(2);
  later(120);
  await expect(weather.read(1, 1)).rejects.toMatchObject({ status: 503 });
});

it.each([
  ['nonsense', () => Response.json({ current: { temperature_2m: 'hot' } })],
  ['an impossible warmth', () => Response.json(sample(900))],
  ['a page', () => new Response('<html>')],
  ['a refusal', () => new Response('', { status: 429 })],
  ['too much', () => new Response(`{"a":"${'x'.repeat(9000)}"}`)],
])('takes %s for no weather', async (_, answer) => {
  fetched.mockImplementation(async () => answer());
  await expect(new WeatherService().read(1, 1)).rejects.toMatchObject({ status: 503 });
});

it('finds places, those of the time zone first, with the unit people use there', async () => {
  const place = (name: string, country: string, country_code: string, timezone: string) => ({
    name,
    country,
    country_code,
    timezone,
    latitude: 1.234,
    longitude: 5.678,
  });
  fetched.mockImplementation(async () =>
    Response.json({ results: [place('Berlin', 'United States', 'US', 'America/New_York'), place('Berlin', 'Germany', 'DE', 'Europe/Berlin')] }),
  );
  const weather = new WeatherService();
  expect((await weather.places('Berlin')).map(({ region, unit }) => [region, unit])).toEqual([
    ['United States', 'fahrenheit'],
    ['Germany', 'celsius'],
  ]);
  expect(await weather.places('Berlin', 'Europe/Berlin')).toEqual([
    { name: 'Berlin', region: 'Germany', latitude: 1.23, longitude: 5.68, unit: 'celsius' },
  ]);
  expect(await weather.places('Berlin', 'Asia/Tokyo')).toHaveLength(2);
  fetched.mockImplementation(async () => Response.json({ generationtime_ms: 1 }));
  expect(await weather.places('Nowhere')).toEqual([]);
});

it('knows the sky of every code', () => {
  const codes = {
    0: 'clear',
    1: 'clear',
    2: 'partly',
    3: 'cloudy',
    45: 'fog',
    48: 'fog',
    51: 'rain',
    67: 'rain',
    71: 'snow',
    77: 'snow',
    80: 'rain',
    82: 'rain',
    85: 'snow',
    95: 'storm',
    99: 'storm',
  };
  for (const [code, sky] of Object.entries(codes)) expect(skyOf(Number(code))).toBe(sky);
});

let app: INestApplication;
const read = vi.fn(async () => ({ sky: 'clear' }));
const places = vi.fn(async () => []);
beforeAll(async () => {
  const module = await Test.createTestingModule({
    controllers: [WeatherController],
    providers: [{ provide: LoggerService, useValue: { debug: vi.fn() } }, AuthGuard, { provide: WeatherService, useValue: { read, places } }],
  }).compile();
  app = module.createNestApplication({ logger: false });
  app.use(((req, _res, next) => {
    if (req.headers.authorization === 'Bearer test-session') req.user = { id: 1 };
    next();
  }) as NestMiddleware['use']);
  await app.init();
});
afterAll(async () => {
  await app?.close();
});
it('answers only somebody who is signed in, and only for a place on Earth', async () => {
  const get = (path: string, signedIn = true) => {
    const asked = request(app.getHttpServer()).get(`/system/weather${path}`);
    return signedIn ? asked.set('Authorization', 'Bearer test-session') : asked;
  };
  expect((await get('?latitude=1&longitude=2', false)).status).toBe(401);
  expect((await get('/places?name=Berlin', false)).status).toBe(401);
  for (const wrong of [
    '',
    '?latitude=1',
    '?latitude=91&longitude=2',
    '?latitude=1&longitude=181',
    '?latitude=x&longitude=2',
    '?latitude=&longitude=2',
    '?latitude=1&latitude=2&longitude=2',
    '/places',
    '/places?name=b',
    `/places?name=${'b'.repeat(81)}`,
  ])
    expect((await get(wrong)).status).toBe(400);
  expect(read).not.toHaveBeenCalled();
  expect(places).not.toHaveBeenCalled();
  expect((await get('?latitude=52.5&longitude=-13.4')).status).toBe(200);
  expect(read).toHaveBeenCalledWith(52.5, -13.4);
  expect((await get('/places?name=%20Berlin%20&zone=Europe/Berlin')).status).toBe(200);
  expect(places).toHaveBeenCalledWith('Berlin', 'Europe/Berlin');
});
