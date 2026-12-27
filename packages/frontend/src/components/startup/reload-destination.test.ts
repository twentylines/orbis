import { expect, test } from 'bun:test';
import { interruptedOpening, reloadDestination } from './reload-destination';
const base = { navigationType: 'reload', pathname: '/settings', authenticated: true, restorationIdle: true };

function browser() {
  const values = new Map<string, string>();
  return Object.assign(new EventTarget(), {
    sessionStorage: {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => values.set(key, value),
      removeItem: (key: string) => values.delete(key),
    },
    location: { pathname: '/settings' },
    navigator: { userActivation: { hasBeenActive: false } },
    performance: { now: (): number => 1500 },
  });
}

test('an interrupted first opening keeps the requested page once', () => {
  const page = browser();
  const start = (type: string) => interruptedOpening(type, '/settings', page as unknown as Window);
  expect(start('navigate')).toBe(false);
  page.dispatchEvent(new Event('pagehide'));
  expect(reloadDestination({ ...base, interrupted: start('reload') })).toBeNull();
  expect(reloadDestination({ ...base, interrupted: start('reload') })).toBe('/dashboard');
});

test('a settled page, user interaction, history navigation or a different path retains normal refresh behavior', () => {
  for (const reason of ['settled', 'interaction', 'cached', 'navigated', 'different', 'history', 'expired', 'blocked']) {
    const page = browser();
    const start = (type: string, path = '/settings') => interruptedOpening(type, path, page as unknown as Window);
    if (reason === 'blocked')
      Object.defineProperty(page, 'sessionStorage', {
        get: () => {
          throw new Error('disabled');
        },
      });
    start('navigate');
    if (reason === 'settled') page.performance.now = () => 2000;
    if (reason === 'interaction') page.navigator.userActivation.hasBeenActive = true;
    if (reason === 'navigated') page.location.pathname = '/apps';
    page.dispatchEvent(Object.assign(new Event('pagehide'), { persisted: reason === 'cached' }));
    if (reason === 'history') start('back_forward');
    if (reason === 'expired') page.sessionStorage.setItem('orbis-opening-route-v1', JSON.stringify({ pathname: '/settings', at: Date.now() - 5001 }));
    expect(start('reload', reason === 'different' ? '/apps' : '/settings')).toBe(false);
  }
});

test('an authenticated normal-route reload returns to Dashboard only after authoritative idle', () => {
  for (const pathname of ['/monitor', '/updates', '/tasks', '/time-machine', '/settings', '/apps/a', '/app-store/a'])
    expect(reloadDestination({ ...base, pathname })).toBe('/dashboard');
  expect(reloadDestination({ ...base, restorationIdle: false })).toBeNull();
  expect(reloadDestination({ ...base, authenticated: false })).toBeNull();
});
test('direct visits, history navigation, auth/onboarding and explicit authentication handoffs retain their destinations', () => {
  for (const navigationType of ['navigate', 'back_forward', undefined]) expect(reloadDestination({ ...base, navigationType })).toBeNull();
  for (const pathname of ['/', '/dashboard', '/login', '/register', '/reset-password', '/not-found'])
    expect(reloadDestination({ ...base, pathname })).toBeNull();
  expect(reloadDestination({ ...base, authHandoff: true })).toBeNull();
});
test('an app of a paired server stays open after a reload', () => {
  expect(reloadDestination({ ...base, pathname: '/apps/servers/11111111-1111-4111-8111-111111111111/main/photos' })).toBeNull();
});
