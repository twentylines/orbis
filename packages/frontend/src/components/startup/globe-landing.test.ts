import { afterEach, expect, test } from 'bun:test';
import { globeBootstrap, type Globe } from './globe';
import { whenGlobe } from './globe-landing';
import { startupViewportBootstrap } from './startup-surface';

const original = Object.getOwnPropertyDescriptor(globalThis, 'window');
afterEach(() => {
  if (original) Object.defineProperty(globalThis, 'window', original);
  else Reflect.deleteProperty(globalThis, 'window');
});

test('a hidden page opens as well, and only once', async () => {
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { setTimeout, clearTimeout } });
  let drawn: () => void = () => undefined;
  const ball = {
    when: (_: number, then: () => void) => {
      drawn = then;
      return () => undefined;
    },
  } as unknown as Globe;
  let runs = 0;
  whenGlobe(ball, -0.69, () => runs++);
  expect(runs).toBe(0);
  await Bun.sleep(40);
  expect(runs).toBe(1);

  whenGlobe(ball, 5, () => runs++);
  drawn();
  expect(runs).toBe(2);

  const stop = whenGlobe(ball, -0.69, () => runs++);
  stop();
  await Bun.sleep(40);
  expect(runs).toBe(2);
});

test('the script before the ball can be read', () => {
  expect(() => new Function(startupViewportBootstrap)).not.toThrow();
});

test('the ball in the page needs nothing of the bundle', () => {
  expect(() => new Function(globeBootstrap)).not.toThrow();
  expect(globeBootstrap).not.toMatch(/<\/script|\bimport\b|__name|_jsx/);
});
