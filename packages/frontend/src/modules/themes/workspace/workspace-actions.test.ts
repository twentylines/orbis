import { expect, test, vi } from 'vitest';

vi.mock('@/desktop/app-launcher', () => ({}));
vi.mock('@/desktop/app-window-area', () => ({}));
const { cascade, tile } = await import('./workspace-actions');
const { flyoutPlace } = await import('../shell/start-folder');

const area = { x: 0, y: 0, width: 1280, height: 772 };
const windows = ['a', 'b', 'c', 'd'].map((key) => ({ key, bounds: { x: 9, y: 9, width: 400, height: 300 } }));

test('windows beside each other fill the space without gaps', () => {
  const places = [...tile(windows.slice(0, 3), area, false).values()];
  expect(places.map(({ width }) => width).reduce((sum, width) => sum + width)).toBe(1280);
  expect(places.every(({ height }) => height === 772)).toBe(true);
  const four = [...tile(windows, area, true).values()];
  expect(four.reduce((sum, { width, height }) => sum + width * height, 0)).toBe(1280 * 772);
});

test('cascading keeps sizes and stays inside', () => {
  const places = [...cascade(windows, area).values()];
  expect(places[1]).toEqual({ x: 26, y: 26, width: 400, height: 300 });
  expect(places.every(({ x, y, width, height }) => x + width <= 1280 && y + height <= 772)).toBe(true);
});

test('a flyout opens to the free side and stays on the screen', () => {
  const view = { width: 1280, height: 772 };
  expect(flyoutPlace({ left: 0, right: 200, top: 700 }, { width: 180, height: 300 }, view)).toEqual({ left: 200, top: 472 });
  expect(flyoutPlace({ left: 1000, right: 1200, top: 10 }, { width: 180, height: 300 }, view)).toEqual({ left: 820, top: 10 });
});
