import { afterEach, expect, it, vi } from 'vitest';
import { userContext, type UserContextDto } from '@/api-client';
import { prepareAuthRedirect, routeSession } from './route-session';

vi.mock('@/api-client', () => ({ userContext: vi.fn(async () => ({ data: undefined })) }));
const login = () => new Request('https://orbis.example/login');
const guest = { isConfigured: true, isLoggedIn: false } as UserContextDto;
afterEach(() => {
  vi.clearAllMocks();
  vi.useRealTimers();
});

it('shares one session lookup between loaders and starts fresh on the next navigation', async () => {
  const request = login();
  await Promise.all([routeSession(request), routeSession(request)]);
  expect(userContext).toHaveBeenCalledTimes(1);
  await routeSession(login());
  expect(userContext).toHaveBeenCalledTimes(2);
});

it('only reuses a fresh anonymous redirect once at its own destination', async () => {
  vi.useFakeTimers();
  expect(prepareAuthRedirect(guest)).toBe('/login');
  expect((await routeSession(login())).data).toBe(guest);
  await routeSession(login());
  expect(userContext).toHaveBeenCalledTimes(1);
  prepareAuthRedirect({ ...guest, isConfigured: false });
  await routeSession(login());
  prepareAuthRedirect(guest);
  vi.advanceTimersByTime(2001);
  await routeSession(login());
  expect(userContext).toHaveBeenCalledTimes(3);
});
