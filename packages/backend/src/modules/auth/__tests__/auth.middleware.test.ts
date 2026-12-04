import { FORWARD_AUTH_COOKIE_NAME, SESSION_COOKIE_NAME } from '@/common/constants';
import { CacheService } from '@/core/cache/cache.service';
import { ConfigurationService } from '@/core/config/configuration.service';
import { UserRepository } from '@/modules/user/user.repository';
import type { NextFunction, Request, Response } from 'express';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type MockProxy, mock } from 'vitest-mock-extended';
import { AuthMiddleware } from '../auth.middleware';
import { issueBrowserSession } from '../browser-session';
import { NativeDownloadTickets, nativeDownloadPath, nativeDownloadRequestPath, nativeDownloadTickets } from '../native-download-ticket';

describe('AuthMiddleware', () => {
  afterEach(() => vi.unstubAllEnvs());
  const user = {
    id: 1,
    username: 'operator@example.com',
    totpEnabled: false,
    locale: 'en',
    operator: true,
    hasSeenWelcome: true,
  };

  let cache: MockProxy<CacheService>;
  let config: MockProxy<ConfigurationService>;
  let userRepository: MockProxy<UserRepository>;
  let middleware: AuthMiddleware;
  let next: NextFunction;

  beforeEach(() => {
    cache = mock<CacheService>();
    config = mock<ConfigurationService>();
    userRepository = mock<UserRepository>();
    middleware = new AuthMiddleware(cache, config, userRepository);
    next = vi.fn();
  });

  it('keeps installer health and status checks independent of saved user sessions', async () => {
    vi.stubEnv('ORBIS_INSTALLER_TRANSACTION', 'f92e8862-38b5-4e81-bc84-f9131944872d');
    vi.stubEnv('ORBIS_INSTALLER_PHASE', 'hold');
    const req = { cookies: { [SESSION_COOKIE_NAME]: 'saved-session' }, headers: {}, path: '/api/health' } as unknown as Request;
    await middleware.use(req, {} as Response, next);
    expect(next).toHaveBeenCalledOnce();
    expect(cache.get).not.toHaveBeenCalled();
    expect(userRepository.getUserDtoById).not.toHaveBeenCalled();
  });

  it('ignores dashboard session cookies for traefik auth requests', async () => {
    const req = {
      cookies: {
        [SESSION_COOKIE_NAME]: '550e8400-e29b-41d4-a716-446655440000',
      },
      headers: {},
      path: '/auth/traefik',
    } as unknown as Request;

    cache.get.mockReturnValue('1');
    userRepository.getUserDtoById.mockResolvedValue(user);

    await middleware.use(req, {} as Response, next);

    expect(req.user).toBeUndefined();
    expect(req.authMethod).toBeUndefined();
    expect(userRepository.getUserDtoById).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalledOnce();
  });

  it('prefers forward-auth cookies over dashboard session cookies for traefik auth requests', async () => {
    const req = {
      cookies: {
        [SESSION_COOKIE_NAME]: '550e8400-e29b-41d4-a716-446655440000',
        [FORWARD_AUTH_COOKIE_NAME]: 'forward-session-id',
      },
      path: '/auth/traefik',
      headers: {
        'x-forwarded-host': 'app.example.com',
        'x-forwarded-proto': 'https',
      },
    } as unknown as Request;

    cache.get.mockImplementation((key: string) => {
      if (key === 'forward-auth-session:forward-session-id')
        return JSON.stringify({ sessionId: '550e8400-e29b-41d4-a716-446655440000', host: 'app.example.com' });
      if (key === 'session:550e8400-e29b-41d4-a716-446655440000') return '1';
      if (key === 'browser-session:550e8400-e29b-41d4-a716-446655440000')
        return issueBrowserSession('550e8400-e29b-41d4-a716-446655440000', 'https://example.com').record;
      return undefined;
    });
    userRepository.getUserDtoById.mockResolvedValue(user);

    await middleware.use(req, {} as Response, next);

    expect(cache.get).toHaveBeenCalledWith('forward-auth-session:forward-session-id');
    expect(cache.get).toHaveBeenCalledWith('session:550e8400-e29b-41d4-a716-446655440000');
    expect(req.user).toEqual(user);
    expect(req.authMethod).toBe('forward-auth');
    expect(next).toHaveBeenCalledOnce();
  });

  it('detects traefik auth requests from the original url when path is rewritten', async () => {
    const req = {
      cookies: {
        [FORWARD_AUTH_COOKIE_NAME]: 'forward-session-id',
      },
      headers: {
        'x-forwarded-host': 'app.example.com',
        'x-forwarded-proto': 'https',
      },
      originalUrl: '/api/auth/traefik',
      path: '/',
      url: '/',
    } as unknown as Request;

    cache.get.mockImplementation((key: string) => {
      if (key === 'forward-auth-session:forward-session-id')
        return JSON.stringify({ sessionId: '550e8400-e29b-41d4-a716-446655440000', host: 'app.example.com' });
      if (key === 'session:550e8400-e29b-41d4-a716-446655440000') return '1';
      if (key === 'browser-session:550e8400-e29b-41d4-a716-446655440000')
        return issueBrowserSession('550e8400-e29b-41d4-a716-446655440000', 'https://example.com').record;
      return undefined;
    });
    userRepository.getUserDtoById.mockResolvedValue(user);

    await middleware.use(req, {} as Response, next);

    expect(cache.get).toHaveBeenCalledWith('forward-auth-session:forward-session-id');
    expect(cache.get).toHaveBeenCalledWith('session:550e8400-e29b-41d4-a716-446655440000');
    expect(req.user).toEqual(user);
    expect(req.authMethod).toBe('forward-auth');
    expect(next).toHaveBeenCalledOnce();
  });

  it('rejects forward-auth cookies issued for a different app host', async () => {
    const req = {
      cookies: {
        [FORWARD_AUTH_COOKIE_NAME]: 'forward-session-id',
      },
      headers: {
        'x-forwarded-host': 'other.example.com',
        'x-forwarded-proto': 'https',
      },
      path: '/auth/traefik',
    } as unknown as Request;

    cache.get.mockImplementation((key: string) => {
      if (key === 'forward-auth-session:forward-session-id')
        return JSON.stringify({ sessionId: '550e8400-e29b-41d4-a716-446655440000', host: 'app.example.com' });
      if (key === 'session:550e8400-e29b-41d4-a716-446655440000') return '1';
      if (key === 'browser-session:550e8400-e29b-41d4-a716-446655440000')
        return issueBrowserSession('550e8400-e29b-41d4-a716-446655440000', 'https://example.com').record;
      return undefined;
    });
    userRepository.getUserDtoById.mockResolvedValue(user);

    await middleware.use(req, {} as Response, next);

    expect(cache.get).toHaveBeenCalledWith('forward-auth-session:forward-session-id');
    expect(cache.get).not.toHaveBeenCalledWith('session:550e8400-e29b-41d4-a716-446655440000');
    expect(req.user).toBeUndefined();
    expect(req.authMethod).toBeUndefined();
    expect(userRepository.getUserDtoById).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalledOnce();
  });

  it('does not accept a dashboard session id as a forward-auth cookie value', async () => {
    const req = {
      cookies: {
        [FORWARD_AUTH_COOKIE_NAME]: '550e8400-e29b-41d4-a716-446655440000',
      },
      headers: {},
      path: '/auth/traefik',
    } as unknown as Request;

    cache.get.mockImplementation((key: string) => (key === 'session:550e8400-e29b-41d4-a716-446655440000' ? '1' : undefined));
    userRepository.getUserDtoById.mockResolvedValue(user);

    await middleware.use(req, {} as Response, next);

    expect(cache.get).toHaveBeenCalledWith('forward-auth-session:550e8400-e29b-41d4-a716-446655440000');
    expect(cache.get).not.toHaveBeenCalledWith('session:550e8400-e29b-41d4-a716-446655440000');
    expect(req.user).toBeUndefined();
    expect(req.authMethod).toBeUndefined();
    expect(userRepository.getUserDtoById).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalledOnce();
  });

  it('requires an HTTPS origin-bound cookie for a private Tailscale app', async () => {
    const host = 'notes.example-tailnet.ts.net';
    const appSession = { sessionId: '550e8400-e29b-41d4-a716-446655440000', host, origin: `https://${host}`, appUrn: 'notes:store' };
    userRepository.getUserDtoById.mockResolvedValue(user);
    for (const [record, forwardedHost, protocol, allowed] of [
      [appSession, host, 'https', true],
      [appSession, `${host}:8443`, 'https', false],
      [appSession, host, 'http', false],
      [{ sessionId: '550e8400-e29b-41d4-a716-446655440000', host }, host, 'https', false],
    ] as const) {
      cache.get.mockImplementation((key) =>
        key === 'forward-auth-session:app-cookie'
          ? JSON.stringify(record)
          : key === 'session:550e8400-e29b-41d4-a716-446655440000'
            ? '1'
            : key === 'browser-session:550e8400-e29b-41d4-a716-446655440000'
              ? issueBrowserSession('550e8400-e29b-41d4-a716-446655440000', 'https://example.com').record
              : undefined,
      );
      const req = {
        cookies: { [FORWARD_AUTH_COOKIE_NAME]: 'app-cookie' },
        headers: { 'x-forwarded-host': forwardedHost, 'x-forwarded-proto': protocol },
        path: '/api/auth/traefik',
      } as unknown as Request;
      await middleware.use(req, {} as Response, next);
      expect(req.user).toEqual(allowed ? user : undefined);
    }
  });

  it('redeems a native attachment grant once with its live operator session and leaves download credentials intact', async () => {
    const id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const path = `/api/system-backups/${id}/download`;
    const origin = 'https://dashboard.example:8443';
    const sessionId = 'original-session';
    const createRequest = (ticket: string | undefined, originalUrl = path, requestOrigin = origin) =>
      ({
        method: 'POST',
        originalUrl,
        cookies: {},
        headers: { host: 'dashboard.example:8443', origin: requestOrigin },
        protocol: 'https',
        body: { orbisDownloadTicket: ticket, creationSession: 'true' },
      }) as unknown as Request;

    const issue = () => nativeDownloadTickets.issue({ path, origin, sessionId, userId: user.id });
    cache.get.mockImplementation((key) => (key === `session:${sessionId}` ? String(user.id) : undefined));
    userRepository.getUserDtoById.mockResolvedValue(user);
    const ticket = issue();
    expect(ticket).toHaveLength(43);
    for (const req of [
      createRequest(ticket, `/api/system-backups/capsules/${id}/download`),
      createRequest(ticket, path, 'https://dashboard.example:8444'),
      createRequest(ticket, path, 'null'),
    ]) {
      await middleware.use(req, {} as Response, next);
      expect(req.user).toBeUndefined();
    }
    const request = createRequest(ticket);
    await middleware.use(request, {} as Response, next);
    expect(request.user).toEqual(user);
    expect(request.dashboardSessionId).toBe(sessionId);
    expect(request.nativeDownloadAuthorized).toBe(true);
    expect(request.body).toEqual({ creationSession: 'true' });

    const replay = createRequest(ticket);
    await middleware.use(replay, {} as Response, next);
    expect(replay.user).toBeUndefined();
    const afterLogout = createRequest(issue());
    cache.get.mockReturnValue(undefined);
    await middleware.use(afterLogout, {} as Response, next);
    expect(afterLogout.user).toBeUndefined();
  });

  it('does not change existing authorization on unrelated JSON routes', async () => {
    const issued = issueBrowserSession('550e8400-e29b-41d4-a716-446655440000', 'https://example.com');
    const req = {
      method: 'POST',
      originalUrl: '/api/other-action',
      cookies: {},
      headers: { host: 'example.com', authorization: issued.authorization },
      protocol: 'https',
      body: { orbisDownloadTicket: 'an unrelated field' },
    } as unknown as Request;
    cache.get.mockImplementation((key) =>
      key === 'session:550e8400-e29b-41d4-a716-446655440000'
        ? '1'
        : key === 'browser-session:550e8400-e29b-41d4-a716-446655440000'
          ? issued.record
          : undefined,
    );
    userRepository.getUserDtoById.mockResolvedValue(user);
    await middleware.use(req, {} as Response, next);
    expect(req.user).toEqual(user);
    expect(req.body).toEqual({ orbisDownloadTicket: 'an unrelated field' });
  });
});

it('limits download grants to known attachment routes and expires pending grants', () => {
  const id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const path = nativeDownloadPath({ kind: 'settings', id });
  expect(path).toBe(`/api/system-backups/settings-bundles/${id}/download`);
  expect(nativeDownloadPath({ kind: 'capture', id })).toBe(`/api/system-backups/capsules/${id}/download`);
  expect(nativeDownloadPath({ kind: 'backup', id: '../settings' })).toBeUndefined();
  expect(nativeDownloadPath({ kind: 'other', id })).toBeUndefined();
  const appPath = '/api/backups/media:catalogue/2026-12-04T06:11:12.tar.gz/download';
  expect(nativeDownloadPath({ kind: 'app', urn: 'media:catalogue', id: '2026-12-04T06:11:12.tar.gz' })).toBe(appPath);
  expect(nativeDownloadRequestPath(appPath)).toBe(appPath);
  const tickets = new NativeDownloadTickets();
  const origin = 'http://localhost:3000';
  const grant = { origin, path: `/api/system-backups/settings-bundles/${id}/download`, sessionId: 'saved-session', userId: 1 };
  const token = tickets.issue(grant, 0);
  expect(tickets.consume(token, origin, path, 30_000)).toBeUndefined();
  const usable = tickets.issue(grant, 30_001);
  expect(tickets.consume(usable, origin, path, 60_000)).toMatchObject(grant);
});
