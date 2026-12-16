import { act, renderHook } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { MotionPreferences, useReducedMotion, useReducedTransparency } from './motion-preferences';

afterEach(() => {
  vi.unstubAllGlobals();
});

test('mounted controls follow system motion changes independently of transparency and respect the Orbis override', () => {
  const motion = Object.assign(new EventTarget(), { matches: false });
  const transparency = Object.assign(new EventTarget(), { matches: true });
  vi.stubGlobal('matchMedia', (query: string) => (query.includes('transparency') ? transparency : motion));
  const system = renderHook(() => [useReducedMotion(), useReducedTransparency()]);
  const override = renderHook(useReducedMotion, { wrapper: ({ children }) => <MotionPreferences reduced>{children}</MotionPreferences> });
  expect(system.result.current).toEqual([false, true]);
  expect(override.result.current).toBe(true);

  const change = (query: typeof motion, matches: boolean) =>
    act(() => {
      query.matches = matches;
      query.dispatchEvent(new Event('change'));
    });
  change(motion, true);
  expect(system.result.current).toEqual([true, true]);
  change(transparency, false);
  expect(system.result.current).toEqual([true, false]);
  change(motion, false);
  expect(system.result.current).toEqual([false, false]);
  expect(override.result.current).toBe(true);
});
