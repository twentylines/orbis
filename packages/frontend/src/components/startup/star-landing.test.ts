import { afterEach, expect, test } from 'bun:test';
import { starBoxes, whenStars } from './star-landing';
import { starSkyBootstrap, type StarSky } from './star-sky';

const original = { style: globalThis.getComputedStyle, window: Object.getOwnPropertyDescriptor(globalThis, 'window') };
afterEach(() => {
  globalThis.getComputedStyle = original.style;
  if (original.window) Object.defineProperty(globalThis, 'window', original.window);
  else Reflect.deleteProperty(globalThis, 'window');
});

test('the bars come after the cards, and a card is as round as its glass', () => {
  const element = (x: number, radius: string, face?: { radius: string }) => ({
    radius,
    getBoundingClientRect: () => ({ x, y: 1, width: 2, height: 3 }),
    querySelector: () => face ?? null,
  });
  globalThis.getComputedStyle = ((of: { radius: string }) => ({ borderTopLeftRadius: of.radius })) as unknown as typeof getComputedStyle;
  const root = {
    querySelectorAll: (selector: string) =>
      selector.includes('.desktop-dock-main') ? [element(30, '12px')] : [element(10, '0px', { radius: '24px' }), element(20, '')],
  };
  expect(starBoxes(root as unknown as ParentNode)().map(({ x, radius }) => [x, radius])).toEqual([
    [10, 24],
    [20, 0],
    [30, 12],
  ]);
});

test('a hidden page opens as well, and only once', async () => {
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { setTimeout, clearTimeout } });
  let drawn: () => void = () => undefined;
  const sky = {
    when: (_: number, then: () => void) => {
      drawn = then;
      return () => undefined;
    },
  } as unknown as StarSky;
  let runs = 0;
  whenStars(sky, -0.69, () => runs++);
  expect(runs).toBe(0);
  await Bun.sleep(40);
  expect(runs).toBe(1);

  whenStars(sky, 5, () => runs++);
  drawn();
  expect(runs).toBe(2);

  const stop = whenStars(sky, -0.69, () => runs++);
  stop();
  await Bun.sleep(40);
  expect(runs).toBe(2);
});

test('the sky in the page needs nothing of the bundle', () => {
  expect(() => new Function(starSkyBootstrap)).not.toThrow();
  expect(starSkyBootstrap).not.toMatch(/<\/script|\bimport\b|__name|_jsx/);
});
