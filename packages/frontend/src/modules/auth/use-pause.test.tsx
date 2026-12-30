import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { usePause } from './use-pause';

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

it('counts down and ends by itself', () => {
  const { result } = renderHook(() => usePause());
  expect(result.current.left).toBeUndefined();
  act(() => result.current.begin(65));
  expect(result.current.left).toBe('1:05');
  act(() => vi.advanceTimersByTime(6000));
  expect(result.current.left).toBe('0:59');
  act(() => vi.advanceTimersByTime(59_000));
  expect(result.current.left).toBeUndefined();
  expect(vi.getTimerCount()).toBe(0);
  act(() => result.current.begin(1));
  expect(result.current.left).toBe('0:01');
});
