import { skies } from '@runtipi/common/schemas/weather';
import { expect, test } from 'bun:test';
import { dotSigns, dotText, dotWeather } from './bar-glyphs';
import { fallsHere, moves } from './bar-weather';
import { clockOf } from './bar-still';
import { degrees } from './weather';

const even = (rows: readonly string[] | undefined) => {
  expect(rows).toHaveLength(7);
  expect(new Set(rows?.map((row) => row.length)).size).toBe(1);
};

test('everything the bar can write is seven dots high and has no missing letters', () => {
  const words = ['12:59', '0:00', '100%', '-12°', 'Wed 30 Dec  12:59', ...['Mon', 'Tue', 'Thu', 'Fri', 'Sat', 'Sun']];
  for (const month of ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov']) words.push(`28 ${month}`);
  for (const word of words) even(dotText(word));
  for (const sign of Object.values(dotSigns)) even(sign);
});

test('every kind of weather has a sign by day and by night', () => {
  const drawn = skies.flatMap((sky) => [true, false].map((day) => dotWeather(sky, day, '18°')));
  for (const picture of drawn) even(picture ?? undefined);
  expect(dotWeather('clear', true, '18°')).not.toEqual(dotWeather('clear', false, '18°'));
});

test('what moves stays within what a dot can show, and quieter than the writing', () => {
  for (let time = 0; time < 12; time += 0.37)
    for (let column = 0; column < 90; column += 3)
      for (let row = 0; row < 7; row++) {
        for (const kind of 'abrszw') {
          const light = moves(kind.charCodeAt(0), column, row, time);
          expect(light).toBeGreaterThan(0);
          expect(light).toBeLessThanOrEqual(1.0001);
        }
        for (const sky of skies)
          for (const day of [true, false]) {
            const light = fallsHere(sky, day, column, row, time, 90);
            expect(light).toBeGreaterThanOrEqual(0);
            expect(light).toBeLessThan(0.75);
          }
      }
});

test('time and warmth are written the way somebody chose', () => {
  const at = new Date(2026, 11, 30, 13, 5);
  expect(clockOf(at, true)).toBe('1:05');
  expect(clockOf(at, false)).toBe('13:05');
  expect(degrees(21.4, 'celsius')).toBe('21°');
  expect(degrees(21.4, 'fahrenheit')).toBe('71°');
  expect(degrees(-0.3, 'celsius')).toBe('0°');
});
