import { expect, test } from 'bun:test';
import { Glide } from './spring';

const frame = 1 / 60;

test('news that comes in steps moves every frame alike, and never past the news', () => {
  const glide = new Glide(0, 0.4);
  const moves: number[] = [];
  let news = 0;
  for (let at = 0; at < 60 * 20; at++) {
    if (at % 60 === 0) news += 0.01;
    const before = glide.value;
    glide.step(news, frame);
    if (at > 60 * 8) moves.push(glide.value - before);
  }
  const average = moves.reduce((all, move) => all + move, 0) / moves.length;
  expect(Math.min(...moves)).toBeGreaterThan(average * 0.6);
  expect(Math.max(...moves)).toBeLessThan(average * 1.4);
  expect(glide.value).toBeLessThanOrEqual(news);
});

test('it comes to rest at the last news', () => {
  const glide = new Glide(0, 0.4);
  let moving = true;
  for (let at = 0; at < 60 * 30 && moving; at++) moving = glide.step(1, frame, true);
  expect(moving).toBe(false);
  expect(glide.value).toBe(1);
});
