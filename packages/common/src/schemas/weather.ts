import { type } from 'arktype';

export const skies = ['clear', 'partly', 'cloudy', 'fog', 'rain', 'snow', 'storm'] as const;
export type Sky = (typeof skies)[number];

const text = type('1 <= string <= 80');
export const weatherPlaceSchema = type({
  name: text,
  'region?': text,
  latitude: '-90 <= number <= 90',
  longitude: '-180 <= number <= 180',
  unit: type.enumerated('celsius', 'fahrenheit'),
}).onUndeclaredKey('reject');
export type WeatherPlace = typeof weatherPlaceSchema.infer;

export type Weather = { sky: Sky; day: boolean; celsius: number; at: number };
