import { endDesktopSessionEvent } from '@/components/startup/auth-session-navigation';
import { act, cleanup, fireEvent, render } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import LiveThemeSound from './live-theme-sound';
import { publishThemeSound, takeEarlySounds } from './theme-sound-events';

const { played, state, session } = vi.hoisted(() => ({
  played: [] as string[],
  session: { sessionAbortSignal: new AbortController().signal },
  state: { own: {} as Record<string, { url: string }>, enabled: true, closed: 0 },
}));
vi.mock('@/context/user-context', () => ({ useUserContext: () => session }));
vi.mock('react-router', () => ({ useLocation: () => ({ pathname: '/', search: '' }) }));
vi.mock('./own-sounds', () => ({ useOwnSounds: () => ({ data: state.own, isPending: false }) }));
vi.mock('./theme-sound-preferences', () => ({ useThemeSoundPreferences: () => ({ enabled: state.enabled, volume: 50 }) }));
vi.mock('@/lib/dashboard-session-transport', () => ({
  dashboardFetch: async (url: string) => new Response(new TextEncoder().encode(url)),
}));
vi.mock('./theme-sound-engine', async (original) => ({
  ...(await original<typeof import('./theme-sound-engine')>()),
  createBrowserSoundTransport: () => ({
    resume: async () => true,
    suspend: async () => undefined,
    decode: async (bytes: ArrayBuffer) => ({ durationMs: 500, bytes: 10, name: new TextDecoder().decode(bytes) }),
    play: ({ name }: { name: string }) => {
      played.push(name);
      return () => undefined;
    },
    close: async () => {
      state.closed++;
    },
  }),
}));
const theme = { 'session.startup': '/startup', 'session.logout': '/logout', 'notification.info': '/info' };
const pass = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('navigator', { ...navigator, userActivation: { hasBeenActive: true } });
  takeEarlySounds();
  played.length = 0;
  state.own = {};
  state.enabled = true;
  state.closed = 0;
});
afterEach(async () => {
  cleanup();
  await pass(11_000);
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

test('a session that began before its sounds were there still sounds', async () => {
  publishThemeSound('session.login');
  publishThemeSound('session.startup');
  render(<LiveThemeSound sounds={theme} accountId={1} />);
  await pass(100);
  expect(played).toEqual(['/startup']);
});

test('an own sound plays instead of the one of the theme, also when the theme has none', async () => {
  state.own = { 'notification.info': { url: '/mine' }, control: { url: '/click' } };
  render(<LiveThemeSound sounds={undefined} accountId={1} />);
  await pass(100);
  publishThemeSound('notification.info');
  await pass(200);
  publishThemeSound('control');
  await pass(200);
  expect(played).toEqual(['/mine', '/click']);
});

test('the goodbye plays after the session and its page are gone, and nothing else does', async () => {
  const view = render(<LiveThemeSound sounds={theme} accountId={1} />);
  await pass(100);
  publishThemeSound('session.logout');
  fireEvent(window, new Event(endDesktopSessionEvent));
  view.unmount();
  await pass(200);
  publishThemeSound('notification.info');
  await pass(200);
  expect(played).toEqual(['/logout']);
  expect(state.closed).toBe(0);
  await pass(11_000);
  expect(state.closed).toBe(1);
});

test('switching sounds off is silent at once', async () => {
  const view = render(<LiveThemeSound sounds={theme} accountId={1} />);
  await pass(100);
  state.enabled = false;
  view.rerender(<LiveThemeSound sounds={theme} accountId={1} />);
  expect(state.closed).toBe(1);
  publishThemeSound('notification.info');
  await pass(200);
  expect(played).toEqual([]);
});
