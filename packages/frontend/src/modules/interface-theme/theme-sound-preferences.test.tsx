import { act, renderHook } from '@testing-library/react';
import { beforeEach, expect, test } from 'vitest';
import { useThemeSoundPreferences } from './theme-sound-preferences';

beforeEach(() => localStorage.clear());

test('theme sounds are on until somebody turns them off, and then stay off', () => {
  const first = renderHook(() => useThemeSoundPreferences(7));
  expect(first.result.current).toMatchObject({ enabled: true, volume: 25 });
  expect(localStorage).toHaveLength(0);
  act(() => first.result.current.save(false, 25));
  first.unmount();
  expect(renderHook(() => useThemeSoundPreferences(7)).result.current).toMatchObject({ enabled: false, volume: 25 });
  expect(renderHook(() => useThemeSoundPreferences(8)).result.current.enabled).toBe(true);
});

test.each(['-26', '-1', 'x'])('reads the saved value %s of an older version', (saved) => {
  localStorage.setItem('orbis-theme-sounds-v1:7', saved);
  expect(renderHook(() => useThemeSoundPreferences(7)).result.current.enabled).toBe(saved === 'x');
});
