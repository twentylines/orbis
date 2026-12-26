import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { setLook, type ThemeOfLook } from '../active-look';
import { closeCover, currentCover } from './session-cover';
import { showSuspended } from './suspended';

const { sentinel, orbis, left } = vi.hoisted(() => ({
  orbis: { answers: false },
  sentinel: { status: { suspended: true, coreState: 'exited' } as object, wake: async () => undefined as unknown },
  left: vi.fn(),
}));
vi.mock('@/lib/orbis-answers', () => ({ orbisAnswers: async () => orbis.answers }));
vi.mock('@/lib/suspension', () => ({ openSuspensionScreen: left }));
vi.mock('@/modules/settings/containers/sentinel-access', () => ({
  sentinelReason: (error: { reason?: string }) => error.reason,
  sentinelRequest: (operation: string) => (operation === 'wake' ? sentinel.wake() : Promise.resolve(sentinel.status)),
}));
const reload = vi.fn();

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('location', { ...window.location, reload });
  orbis.answers = false;
  sentinel.status = { suspended: true, coreState: 'exited' };
  sentinel.wake = async () => undefined;
  setLook({ id: 'hills', windows: false, categories: 'cards', theme: { screens: { shutdown: () => null } } as unknown as ThemeOfLook });
  showSuspended();
});
afterEach(() => {
  const cover = currentCover();
  if (cover) closeCover(cover.id, true);
  setLook(null);
  sessionStorage.clear();
  localStorage.clear();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

test('the button answers at once, and the page starts anew as soon as Orbis is there', async () => {
  expect(currentCover()).toMatchObject({ reason: 'suspend', over: true, step: 'Orbis is suspended' });
  currentCover()?.wake?.();
  expect(currentCover()).toMatchObject({ waking: true, step: 'Waking Orbis' });
  orbis.answers = true;
  await vi.advanceTimersByTimeAsync(1600);
  expect(reload).toHaveBeenCalledOnce();
  expect(sessionStorage.getItem('orbis-session-arrival')).toContain('suspend');
  expect(left).not.toHaveBeenCalled();
});

test('a refusal is told in its own words and can be tried again', async () => {
  sentinel.wake = () => Promise.reject({ reason: 'An update is running.' });
  currentCover()?.wake?.();
  await vi.advanceTimersByTimeAsync(0);
  expect(currentCover()).toMatchObject({ waking: false, problem: 'An update is running.', failed: true });
  sentinel.wake = async () => undefined;
  currentCover()?.wake?.();
  expect(currentCover()).toMatchObject({ waking: true, problem: undefined, failed: undefined });
  await vi.advanceTimersByTimeAsync(21_000);
  expect(currentCover()).toMatchObject({ waking: false, failed: undefined });
  expect(currentCover()?.problem).toContain('longer than usual');
});

test('somebody else can wake it, and an update or a stopped Orbis belongs to the page of Sentinel', async () => {
  sentinel.status = { suspended: false, coreState: 'created' };
  await vi.advanceTimersByTimeAsync(1600);
  expect(currentCover()).toMatchObject({ waking: true });
  const cover = currentCover();
  if (cover) closeCover(cover.id, true);
  expect(left).toHaveBeenCalledOnce();
  expect(sessionStorage.getItem('orbis-suspended-plain')).toBe('1');
  sessionStorage.clear();
  showSuspended();
  sentinel.status = { suspended: false, coreState: 'exited' };
  await vi.advanceTimersByTimeAsync(1600);
  expect(left).toHaveBeenCalledTimes(2);
  expect(sessionStorage.getItem('orbis-suspended-plain')).toBeNull();
});
