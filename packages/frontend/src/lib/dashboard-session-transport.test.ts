import { expect, test } from 'bun:test';
import { createDashboardSessionTransport } from './dashboard-session-transport';

test('a fresh Tailscale document can restore the verified credential only after persistence', () => {
  const origin = 'https://orbis.example.ts.net:8443';
  for (const unavailable of [false, true]) {
    const data = new Map<string, string>();
    const storage = () => {
      if (unavailable) throw new Error('Storage denied');
      return {
        getItem: (key: string) => data.get(key) ?? null,
        setItem: (key: string, value: string) => data.set(key, value),
        removeItem: (key: string) => data.delete(key),
      };
    };
    const session = createDashboardSessionTransport(origin, storage);
    const login = session.request(new Request(`${origin}/api/auth/login`, { method: 'POST' }));
    const response = new Response('{}', { headers: { 'x-orbis-session-authorization': `OrbisSession ${'a'.repeat(36)}.${'b'.repeat(43)}` } });
    Object.defineProperty(response, 'url', { value: login.url });
    expect(session.canRestore()).toBe(false);
    session.response(login, response);
    expect(session.canRestore()).toBe(!unavailable);
    expect(session.hasAuthorization()).toBe(true);
    expect(createDashboardSessionTransport(origin, storage).hasAuthorization()).toBe(!unavailable);
  }
});
