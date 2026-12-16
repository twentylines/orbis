import { afterEach, expect, test, vi } from 'vitest';
import { watchTabViewport } from './window-viewport';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

test('a desktop tab retains its height through toolbar travel, without locking real resizes', () => {
  vi.useFakeTimers();
  vi.stubGlobal('matchMedia', () => ({ matches: true }));
  const shell = document.createElement('div');
  const active = () => shell.style.getPropertyValue('--orbis-tab-height');
  const visibility = vi.spyOn(document, 'visibilityState', 'get');
  const change = (state: DocumentVisibilityState) => {
    visibility.mockReturnValue(state);
    document.dispatchEvent(new Event('visibilitychange'));
  };
  vi.stubGlobal('innerHeight', 1010);
  const stop = watchTabViewport(shell);
  try {
    change('hidden');
    vi.stubGlobal('innerHeight', 1054);
    window.dispatchEvent(new Event('resize'));
    change('visible');
    vi.advanceTimersByTime(200);
    expect(active()).toBe('1010px');
    vi.stubGlobal('innerHeight', 1010);
    window.dispatchEvent(new Event('resize'));
    vi.advanceTimersByTime(200);
    expect(active()).toBe('');
    change('hidden');
    vi.stubGlobal('innerWidth', innerWidth - 100);
    window.dispatchEvent(new Event('resize'));
    expect(active()).toBe('');
  } finally {
    visibility.mockRestore();
    stop();
  }
});
