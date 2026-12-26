import { afterEach, expect, test, vi } from 'vitest';
import { opensInWindow, rememberFirst, takeFirst } from './first-address';
import { setLook } from './active-look';

afterEach(() => {
  setLook(null);
  vi.useRealTimers();
});

test('a theme that arrives just after the page was left opens it as a window, once', () => {
  vi.useFakeTimers();
  window.history.replaceState(null, '', '/ask?conversation=c1');
  rememberFirst();
  window.history.replaceState(null, '', '/dashboard');
  expect(takeFirst()).toEqual({ pathname: '/ask', search: '?conversation=c1', hash: '' });
  expect(takeFirst()).toBeNull();
});

test('a theme chosen later opens nothing', () => {
  vi.useFakeTimers();
  window.history.replaceState(null, '', '/search');
  rememberFirst();
  vi.advanceTimersByTime(11_000);
  expect(takeFirst()).toBeNull();
});

test('the assistant and the search say in their window when they cannot be loaded', () => {
  setLook({ id: 'hills', windows: true, categories: 'windows' });
  for (const place of ['/ask', '/search', '/settings?tab=logs']) {
    window.history.replaceState(null, '', place);
    expect(opensInWindow(new Error('gone'))).toBe(true);
  }
  window.history.replaceState(null, '', '/dashboard');
  expect(opensInWindow(new Error('gone'))).toBe(false);
});
