import { SESSION_COOKIE_NAME } from '@/common/constants';
import type { CacheService } from '@/core/cache/cache.service';
import type { ConfigurationService } from '@/core/config/configuration.service';
import type { UserRepository } from '@/modules/user/user.repository';
import type { Request, Response } from 'express';
import { describe, expect, it, vi } from 'vitest';
import { AuthMiddleware } from '../auth.middleware';
import { browserSessionMatches, issueBrowserSession, parseBrowserSession, readForwardAuthAccount } from '../browser-session';
import { SessionManager } from '../session.manager';
import { randomUUID } from 'node:crypto';

const lanOrigin = 'http://192.0.2.5:18486';
const httpsOrigin = 'https://orbis.example.test';

const fixture = () => {
  const records = new Map<string, string>();
  const cache = {
    get: (key: string) => records.get(key),
    set: (key: string, value: string) => records.set(key, value),
    del: (key: string) => records.delete(key),
    getByPrefix: (prefix: string) => Promise.resolve([...records].filter(([key]) => key.startsWith(prefix)).map(([key, val]) => ({ key, val }))),
  } as unknown as CacheService;
  const user = { id: 8 };
  const users = { getUserDtoById: vi.fn(async (id: number) => (id === user.id ? user : undefined)) };
  const middleware = new AuthMiddleware(cache, {} as ConfigurationService, users as unknown as UserRepository);
  const sessions = new SessionManager(cache);

  const request = async (origin: string, options: { authorization?: string; cookie?: string; path?: string } = {}) => {
    const url = new URL(origin);
    const path = options.path ?? '/api/user-context';
    const current = {
      protocol: url.protocol.slice(0, -1),
      headers: { host: url.host, authorization: options.authorization },
      cookies: options.cookie ? { [SESSION_COOKIE_NAME]: options.cookie } : {},
      path,
    } as unknown as Request;
    const next = vi.fn();
    await middleware.use(current, {} as Response, next);
    expect(next).toHaveBeenCalledOnce();
    return current;
  };

  return { cache, user, sessions, request };
};

describe('dashboard origin-bound browser sessions', () => {
  it.each([lanOrigin, httpsOrigin, 'https://[fd00::b]:9443'])('authenticates only at the issued origin %s', async (origin) => {
    const { sessions, user, request } = fixture();
    const sessionId = await sessions.createSession(user.id);
    const authorization = sessions.bindBrowserSession(sessionId, origin);
    expect((await request(origin, { authorization })).dashboardSessionId).toBe(sessionId);
    const otherPort = new URL(origin);
    otherPort.port = '9444';
    expect((await request(otherPort.origin, { authorization })).user).toBeUndefined();
    expect((await request(origin, { authorization, path: '/api/auth/traefik' })).user).toBeUndefined();
    expect((await request(origin, { cookie: sessionId })).user).toBeUndefined();
  });

  it('keeps an expired proof and cookie mode separate', async () => {
    const { cache, sessions, user, request } = fixture();
    const sessionId = await sessions.createSession(user.id);
    const { authorization, record } = issueBrowserSession(sessionId, lanOrigin, Date.now() - 24 * 60 * 60 * 1000);
    cache.set(`browser-session:${sessionId}`, record);
    expect((await request(lanOrigin, { authorization })).user).toBeUndefined();
    expect((await request(lanOrigin, { cookie: sessionId })).user).toBeUndefined();
  });

  it('rejects legacy dashboard cookies even when their original cache record still exists', async () => {
    const { cache, sessions, user, request } = fixture();
    const sessionId = await sessions.createSession(user.id);
    expect((await request(lanOrigin, { cookie: sessionId })).user).toBeUndefined();
    expect((await request(lanOrigin, { cookie: sessionId, authorization: 'OrbisSession malformed' })).user).toBeUndefined();
    expect(readForwardAuthAccount(cache, sessionId)).toBeUndefined();
    sessions.bindBrowserSession(sessionId, lanOrigin);
    expect(readForwardAuthAccount(cache, sessionId)).toBe(user.id);
  });

  it('revokes the browser verifier and its dashboard session together', async () => {
    const { cache, sessions, user, request } = fixture();
    const single = await sessions.createSession(user.id);
    const authorization = sessions.bindBrowserSession(single, httpsOrigin);
    expect(() => sessions.bindBrowserSession(single, httpsOrigin)).toThrow();
    await sessions.deleteSession(single);
    expect(cache.get(`browser-session:${single}`)).toBeUndefined();
    expect((await request(httpsOrigin, { authorization })).user).toBeUndefined();
    const second = await sessions.createSession(user.id);
    const next = sessions.bindBrowserSession(second, httpsOrigin);
    await sessions.destroyAllSessionsByUserId(user.id);
    expect(cache.get(`browser-session:${second}`)).toBeUndefined();
    expect((await request(httpsOrigin, { authorization: next })).user).toBeUndefined();
  });

  it('stores only a proof digest and rejects malformed input', () => {
    const id = randomUUID();
    const { authorization, record } = issueBrowserSession(id, httpsOrigin);
    const session = parseBrowserSession(authorization);
    expect(session).toBeDefined();
    if (!session) throw new Error('Credential fixture could not be parsed');
    expect(record).not.toContain(session.proof);
    expect(browserSessionMatches(session, httpsOrigin, '{}')).toBe(false);
    expect(browserSessionMatches(session, httpsOrigin, '!invalid-json')).toBe(false);
    expect(parseBrowserSession(id)).toBeUndefined();
    expect(() => issueBrowserSession(id, 'https://operator@orbis.example.test')).toThrow();
  });
});
