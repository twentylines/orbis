import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { randomUUID } from 'node:crypto';
import { CacheService } from '@/core/cache/cache.service';
import { ConfigurationService } from '@/core/config/configuration.service';
import { LoggerService } from '@/core/logger/logger.service';
import { FORWARD_AUTH_COOKIE_NAME, INTERNAL_FORWARD_AUTH_URL, SESSION_COOKIE_NAME } from '@/common/constants';
import { Test } from '@nestjs/testing';
import { type INestApplication, type NestMiddleware } from '@nestjs/common';
import { ArkValidationPipe } from 'nestjs-arktype';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mock } from 'vitest-mock-extended';
import { AuthController } from '../auth.controller';
import { AuthGuard } from '../auth.guard';
import { forwardAuthProblem } from '../external-forward-auth';
import { issueBrowserSession } from '../browser-session';
import { AuthService } from '../auth.service';
import { PasskeyService } from '../passkey.service';
import { SignInGuard } from '../sign-in-guard';
import { newGuard } from './kept-cache';
import { PlatformAccessService } from '../../platform-access/platform-access.service';

const cliUser = {
  id: 1,
  username: 'operator@example.com',
  totpEnabled: false,
  locale: 'en',
  operator: true,
  hasSeenWelcome: true,
};

describe('AuthController reset-password security', () => {
  let app: INestApplication;
  const authService = mock<AuthService>();
  const logger = mock<LoggerService>();
  const config = mock<ConfigurationService>();
  const cache = mock<CacheService>();
  const platformAccess = mock<PlatformAccessService>();

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [AuthController],
      providers: [
        { provide: PasskeyService, useValue: mock<PasskeyService>() },
        { provide: SignInGuard, useValue: newGuard() },
        { provide: PlatformAccessService, useValue: platformAccess },
        AuthGuard,
        {
          provide: AuthService,
          useValue: authService,
        },
        {
          provide: LoggerService,
          useValue: logger,
        },
        {
          provide: ConfigurationService,
          useValue: config,
        },
        {
          provide: CacheService,
          useValue: cache,
        },
      ],
    }).compile();

    app = moduleRef.createNestApplication();
    app.useGlobalPipes(new ArkValidationPipe());
    app.use(((req, _res, next) => {
      req.cookies = {};
      if (req.headers.cookie?.includes(`${SESSION_COOKIE_NAME}=550e8400-e29b-41d4-a716-446655440000`)) {
        req.cookies[SESSION_COOKIE_NAME] = '550e8400-e29b-41d4-a716-446655440000';
        req.dashboardSessionId = '550e8400-e29b-41d4-a716-446655440000';
        req.user = cliUser;
        req.authMethod = 'session';
      }
      if (req.headers.cookie?.includes(`${FORWARD_AUTH_COOKIE_NAME}=forward-session-id`)) {
        req.cookies[FORWARD_AUTH_COOKIE_NAME] = 'forward-session-id';
        req.user = cliUser;
        req.authMethod = 'forward-auth';
      }
      if (req.headers.authorization === 'Bearer cli-token') {
        req.user = cliUser;
        req.authMethod = 'cli';
      }
      next();
    }) as NestMiddleware['use']);
    await app.listen(0, '127.0.0.1');
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(() => {
    logger.debug.mockReset();
    authService.login.mockReset();
    authService.bindBrowserSession.mockReset();
    authService.changeOperatorPassword.mockReset();
    authService.checkPasswordChangeRequest.mockReset();
    authService.getCookieDomain.mockReset();
    authService.logout.mockReset();
    cache.set.mockReset();
    cache.del.mockReset();
    cache.get.mockReset();
    cache.getByPrefix.mockReset();
    platformAccess.privateAppRoute.mockReset();
    config.get.mockReset();
    config.get.mockReturnValue({ forwardAuthUrl: INTERNAL_FORWARD_AUTH_URL } as never);
  });

  it('issues negotiated dashboard authorization without setting a live session cookie', async () => {
    const origin = 'http://orbis.example.test:18486';
    const authorization = 'authorization-fixture';
    const sessionId = randomUUID();
    authService.login.mockResolvedValue({ sessionId });
    authService.bindBrowserSession.mockReturnValue(authorization);
    const response = await request(app.getHttpServer())
      .post('/auth/login')
      .set('Host', 'orbis.example.test:18486')
      .set('Origin', origin)
      .set('X-Orbis-Session-Transport', 'authorization-v1')
      .send({ username: 'operator-fixture', password: 'fixture-password' });
    expect(response.status).toBe(201);
    expect(response.headers['x-orbis-session-authorization']).toBe(authorization);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.headers['set-cookie']).toEqual(expect.arrayContaining([expect.stringContaining(`${SESSION_COOKIE_NAME}=;`)]));
    expect(response.headers['set-cookie']).not.toEqual(expect.arrayContaining([expect.stringContaining(`${SESSION_COOKIE_NAME}=${sessionId}`)]));
    expect(authService.bindBrowserSession).toHaveBeenCalledWith(sessionId, origin, expect.objectContaining({ address: '127.0.0.1' }), undefined);
  });

  it('refuses the retired client without logging raw authentication headers', async () => {
    authService.login.mockResolvedValue({ sessionId: '550e8400-e29b-41d4-a716-446655440000' });
    config.get.mockReturnValue(mock<ReturnType<ConfigurationService['getConfig']>['userSettings']>({ experimental: { insecureCookie: false } }));

    const response = await request(app.getHttpServer())
      .post('/auth/login')
      .set('Cookie', 'prior-session=fixture-cookie-secret')
      .set('Authorization', 'Bearer fixture-header-secret')
      .send({ username: 'operator@example.com', password: 'fixture-password' });

    expect(response.status).toBe(401);
    expect(response.headers['set-cookie']).toBeUndefined();
    expect(authService.login).not.toHaveBeenCalled();
    const log = JSON.stringify(logger.debug.mock.calls);
    expect(log).not.toContain('fixture-cookie-secret');
    expect(log).not.toContain('fixture-header-secret');
    expect(log).not.toContain('fixture-password');
  });

  it('redirects an app request without logging its query credentials', async () => {
    const response = await request(app.getHttpServer())
      .get('/auth/traefik')
      .set('X-Forwarded-Uri', '/library?token=fixture-link-secret')
      .set('X-Forwarded-Proto', 'https')
      .set('X-Forwarded-Host', 'app.example.com');

    expect(response.status).toBe(302);
    expect(new URL(response.headers.location ?? '').searchParams.get('redirect_url')).toBe(
      'https://app.example.com/library?token=fixture-link-secret',
    );
    expect(JSON.stringify(logger.debug.mock.calls)).not.toContain('fixture-link-secret');
  });

  it('does not expose a public password reset status endpoint', async () => {
    authService.checkPasswordChangeRequest.mockResolvedValue(true);
    const response = await request(app.getHttpServer()).get('/auth/reset-password');

    expect(response.status).toBe(404);
    expect(authService.checkPasswordChangeRequest).not.toHaveBeenCalled();
  });

  it('rejects unauthenticated password reset completion attempts', async () => {
    authService.checkPasswordChangeRequest.mockResolvedValue(true);
    const response = await request(app.getHttpServer()).post('/auth/reset-password').send({ newPassword: 'new-password-123' });

    expect(response.status).toBe(401);
    expect(authService.changeOperatorPassword).not.toHaveBeenCalled();
  });

  it('does not expose a public password reset cancellation endpoint', async () => {
    const response = await request(app.getHttpServer()).delete('/auth/reset-password');

    expect(response.status).toBe(404);
  });

  it('allows authenticated password reset completion attempts', async () => {
    authService.changeOperatorPassword.mockResolvedValue({ email: 'operator@example.com' });

    const response = await request(app.getHttpServer())
      .post('/auth/reset-password')
      .set('Authorization', 'Bearer cli-token')
      .send({ newPassword: 'new-password-123' });

    expect(response.status).toBe(201);
    expect(authService.changeOperatorPassword).toHaveBeenCalledWith({ newPassword: 'new-password-123' });
  });

  it('does not let a dashboard session use local operator recovery', async () => {
    authService.checkPasswordChangeRequest.mockResolvedValue(true);
    const response = await request(app.getHttpServer())
      .post('/auth/reset-password')
      .set('Cookie', `${SESSION_COOKIE_NAME}=550e8400-e29b-41d4-a716-446655440000`)
      .set('Host', 'orbis.example.test')
      .set('Origin', 'http://orbis.example.test')
      .send({ newPassword: 'new-password-123' });

    expect(response.status).toBe(401);
    expect(authService.changeOperatorPassword).not.toHaveBeenCalled();
  });

  it('does not let an app-host session use local operator recovery', async () => {
    const response = await request(app.getHttpServer())
      .post('/auth/reset-password')
      .set('Cookie', `${FORWARD_AUTH_COOKIE_NAME}=forward-session-id`)
      .send({ newPassword: 'new-password-123' });

    expect(response.status).toBe(401);
    expect(authService.changeOperatorPassword).not.toHaveBeenCalled();
  });

  it('revokes forward-auth grants and app-host sessions on logout', async () => {
    cache.getByPrefix.mockResolvedValue([
      { key: 'forward-auth-by-session:550e8400-e29b-41d4-a716-446655440000:grant:grant-id', val: 'forward-auth-grant:grant-id' },
      {
        key: 'forward-auth-by-session:550e8400-e29b-41d4-a716-446655440000:session:forward-session-id',
        val: 'forward-auth-session:forward-session-id',
      },
    ]);

    const response = await request(app.getHttpServer())
      .post('/auth/logout')
      .set('Cookie', `${SESSION_COOKIE_NAME}=550e8400-e29b-41d4-a716-446655440000`);

    expect(response.status).toBe(204);
    expect(cache.getByPrefix).toHaveBeenCalledWith('forward-auth-by-session:550e8400-e29b-41d4-a716-446655440000:');
    expect(cache.del).toHaveBeenCalledWith('forward-auth-by-session:550e8400-e29b-41d4-a716-446655440000:grant:grant-id');
    expect(cache.del).toHaveBeenCalledWith('forward-auth-grant:grant-id');
    expect(cache.del).toHaveBeenCalledWith('forward-auth-by-session:550e8400-e29b-41d4-a716-446655440000:session:forward-session-id');
    expect(cache.del).toHaveBeenCalledWith('forward-auth-session:forward-session-id');
    expect(authService.logout).toHaveBeenCalledWith('550e8400-e29b-41d4-a716-446655440000');
  });

  it('returns a one-time app-host redirect for safe forward-auth redirects', async () => {
    const response = await request(app.getHttpServer())
      .post('/auth/forward-auth')
      .set('Host', 'Example.COM')
      .set('Origin', 'http://example.com')
      .set('Cookie', `${SESSION_COOKIE_NAME}=550e8400-e29b-41d4-a716-446655440000`)
      .send({ redirectUrl: 'https://app.example.com' });

    expect(response.status).toBe(201);
    expect(response.headers['set-cookie']).toBeUndefined();
    const redirectUrl = new URL(response.body.redirectUrl);
    expect(redirectUrl.origin).toBe('https://app.example.com');
    expect(redirectUrl.searchParams.get('runtipi_forward_auth')).toBeTruthy();
    expect(cache.set).toHaveBeenCalledWith(
      expect.stringMatching(/^forward-auth-grant:/),
      JSON.stringify({ sessionId: '550e8400-e29b-41d4-a716-446655440000', host: 'app.example.com' }),
      60,
    );
  });

  it('creates separate grants for different app hosts', async () => {
    const firstResponse = await request(app.getHttpServer())
      .post('/auth/forward-auth')
      .set('Host', 'example.com')
      .set('Origin', 'http://example.com')
      .set('Cookie', `${SESSION_COOKIE_NAME}=550e8400-e29b-41d4-a716-446655440000`)
      .send({ redirectUrl: 'https://app-one.example.com' });

    const secondResponse = await request(app.getHttpServer())
      .post('/auth/forward-auth')
      .set('Host', 'example.com')
      .set('Origin', 'http://example.com')
      .set('Cookie', `${SESSION_COOKIE_NAME}=550e8400-e29b-41d4-a716-446655440000`)
      .send({ redirectUrl: 'https://app-two.example.com' });

    expect(firstResponse.status).toBe(201);
    expect(secondResponse.status).toBe(201);
    expect(new URL(firstResponse.body.redirectUrl).hostname).toBe('app-one.example.com');
    expect(new URL(secondResponse.body.redirectUrl).hostname).toBe('app-two.example.com');
    expect(cache.set).toHaveBeenCalledWith(
      expect.stringMatching(/^forward-auth-grant:/),
      JSON.stringify({ sessionId: '550e8400-e29b-41d4-a716-446655440000', host: 'app-one.example.com' }),
      60,
    );
    expect(cache.set).toHaveBeenCalledWith(
      expect.stringMatching(/^forward-auth-grant:/),
      JSON.stringify({ sessionId: '550e8400-e29b-41d4-a716-446655440000', host: 'app-two.example.com' }),
      60,
    );
  });

  it('rejects forward-auth for unsafe redirects', async () => {
    authService.getCookieDomain.mockReturnValue('.example.com');

    const response = await request(app.getHttpServer())
      .post('/auth/forward-auth')
      .set('Host', 'example.com')
      .set('Origin', 'http://example.com')
      .set('Cookie', `${SESSION_COOKIE_NAME}=550e8400-e29b-41d4-a716-446655440000`)
      .send({ redirectUrl: 'https://evil.com' });

    expect(response.status).toBe(401);
    expect(response.headers['set-cookie']).toBeUndefined();
  });

  it('does not authorize traefik auth checks with a dashboard session cookie', async () => {
    const response = await request(app.getHttpServer())
      .get('/auth/traefik')
      .set('X-Forwarded-Uri', '/')
      .set('X-Forwarded-Proto', 'https')
      .set('X-Forwarded-Host', 'app.example.com')
      .set('Cookie', `${SESSION_COOKIE_NAME}=550e8400-e29b-41d4-a716-446655440000`);

    expect(response.status).toBe(302);
    expect(response.headers.location).toBe('https://example.com/login?redirect_url=https%3A%2F%2Fapp.example.com%2F&app=app');
  });

  it('exchanges a one-time grant for a host-only forward-auth cookie on the app host', async () => {
    cache.get.mockImplementation((key: string) => {
      if (key === 'forward-auth-grant:grant-id')
        return JSON.stringify({ sessionId: '550e8400-e29b-41d4-a716-446655440000', host: 'app.example.com' });
      if (key === 'session:550e8400-e29b-41d4-a716-446655440000') return '1';
      if (key === 'browser-session:550e8400-e29b-41d4-a716-446655440000')
        return issueBrowserSession('550e8400-e29b-41d4-a716-446655440000', 'https://example.com').record;
      return undefined;
    });

    const response = await request(app.getHttpServer())
      .get('/auth/traefik')
      .set('X-Forwarded-Uri', '/?runtipi_forward_auth=grant-id')
      .set('X-Forwarded-Proto', 'https')
      .set('X-Forwarded-Host', 'app.example.com');

    expect(response.status).toBe(302);
    expect(response.headers.location).toBe('https://app.example.com/');
    expect(response.headers['set-cookie']?.[0]).toContain(`${FORWARD_AUTH_COOKIE_NAME}=`);
    expect(response.headers['set-cookie']?.[0]).not.toContain('Domain=');
    expect(cache.del).toHaveBeenCalledWith('forward-auth-grant:grant-id');
    expect(cache.set).toHaveBeenCalledWith(
      expect.stringMatching(/^forward-auth-session:/),
      JSON.stringify({ sessionId: '550e8400-e29b-41d4-a716-446655440000', host: 'app.example.com' }),
      86_400,
    );
  });

  it('authorizes traefik auth checks with a forward-auth cookie', async () => {
    const response = await request(app.getHttpServer())
      .get('/auth/traefik')
      .set('X-Forwarded-Uri', '/')
      .set('X-Forwarded-Proto', 'https')
      .set('X-Forwarded-Host', 'app.example.com')
      .set('Cookie', `${SESSION_COOKIE_NAME}=550e8400-e29b-41d4-a716-446655440000; ${FORWARD_AUTH_COOKIE_NAME}=forward-session-id`);

    expect(response.status).toBe(200);
  });

  it('binds a Tailscale grant and cookie to the exact verified dashboard, app origin and installation', async () => {
    const dashboardOrigin = 'https://orbis.example-tailnet.ts.net:8443';
    const appOrigin = 'https://notes.example-tailnet.ts.net';
    const grant = {
      sessionId: '550e8400-e29b-41d4-a716-446655440000',
      host: 'notes.example-tailnet.ts.net',
      origin: appOrigin,
      appUrn: 'notes:store',
    };
    const route = { appOrigin, dashboardOrigin, urn: grant.appUrn, requiresSignIn: true };
    platformAccess.privateAppRoute.mockImplementation(async (origin) => (origin === appOrigin ? route : null));
    const issue = (host: string, redirectUrl: string) =>
      request(app.getHttpServer())
        .post('/auth/forward-auth')
        .set('Cookie', `${SESSION_COOKIE_NAME}=550e8400-e29b-41d4-a716-446655440000`)
        .set('X-Forwarded-Proto', 'https')
        .set('X-Forwarded-Host', host)
        .set('Origin', `https://${host}`)
        .send({ redirectUrl });
    const { host } = new URL(dashboardOrigin);
    await issue('orbis.example-tailnet.ts.net', `${appOrigin}/journal`).expect(401);
    await issue(host, 'https://notes.example-tailnet.ts.net:8443/journal').expect(401);
    await issue(host, 'https://elsewhere.example-tailnet.ts.net/journal').expect(401);
    expect(cache.set).not.toHaveBeenCalled();
    const grantResponse = await issue(host, `${appOrigin}/journal?${new URLSearchParams({ page: '2' })}`).expect(201);
    const granted = new URL(grantResponse.body.redirectUrl);
    const grantId = granted.searchParams.get('runtipi_forward_auth');
    expect(cache.set).toHaveBeenCalledWith(`forward-auth-grant:${grantId}`, JSON.stringify(grant), 60);
    const auth = (appHost: string, uri: string) =>
      request(app.getHttpServer())
        .get('/auth/traefik')
        .set('X-Forwarded-Uri', uri)
        .set('X-Forwarded-Proto', 'https')
        .set('X-Forwarded-Host', appHost);
    const challenge = await auth(grant.host, '/journal?page=2').expect(302);
    const location = challenge.headers.location;
    if (!location) throw new Error('Expected the private app challenge to redirect to the dashboard');
    const login = new URL(location);
    expect(login.origin).toBe(dashboardOrigin);
    expect(login.searchParams.get('redirect_url')).toBe(`${appOrigin}/journal?page=2`);
    await auth(grant.host, '//outside.example/path').expect(401);
    cache.get.mockImplementation((key) =>
      key === `forward-auth-grant:${grantId}` || key === 'forward-auth-session:forward-session-id'
        ? JSON.stringify(grant)
        : key === 'session:550e8400-e29b-41d4-a716-446655440000'
          ? '1'
          : key === 'browser-session:550e8400-e29b-41d4-a716-446655440000'
            ? issueBrowserSession('550e8400-e29b-41d4-a716-446655440000', dashboardOrigin).record
            : undefined,
    );
    const response = await auth(grant.host, granted.pathname + granted.search).expect(302);
    expect(response.headers.location).toBe(`${appOrigin}/journal?page=2`);
    expect(response.headers['referrer-policy']).toBe('no-referrer');
    const cookie = response.headers['set-cookie']?.[0];
    expect(cookie).toContain('Secure');
    expect(cookie).not.toContain('Domain=');
    expect(cache.del).toHaveBeenCalledWith(`forward-auth-grant:${grantId}`);
    await auth(grant.host, '/journal').set('Cookie', `${FORWARD_AUTH_COOKIE_NAME}=forward-session-id`).expect(200);
    route.urn = 'different:store';
    await auth(grant.host, '/journal').set('Cookie', `${FORWARD_AUTH_COOKIE_NAME}=forward-session-id`).expect(302);
    platformAccess.privateAppRoute.mockResolvedValue(null);
    await auth(grant.host, '/journal').set('Cookie', `${FORWARD_AUTH_COOKIE_NAME}=forward-session-id`).expect(401);
  });

  it('passes a known private app only while Orbis sign-in is disabled and never forwards an obsolete grant', async () => {
    const appOrigin = 'https://photos.example-tailnet.ts.net';
    const dashboardOrigin = 'https://orbis.example-tailnet.ts.net';
    const route = { appOrigin, dashboardOrigin, urn: 'photos:store', requiresSignIn: false };
    platformAccess.privateAppRoute.mockImplementation(async (origin) => (origin === appOrigin ? route : null));
    const verify = (uri: string, host = new URL(appOrigin).host, scheme = 'https') =>
      request(app.getHttpServer()).get('/auth/traefik').set('X-Forwarded-Uri', uri).set('X-Forwarded-Proto', scheme).set('X-Forwarded-Host', host);
    await verify('/albums').expect(200).expect('Cache-Control', 'no-store');
    await verify('/albums', 'unknown.example-tailnet.ts.net').expect(401);
    await verify('/albums', new URL(appOrigin).host, 'http').expect(401);
    await verify('/albums?page=2&runtipi_forward_auth=old').expect(302).expect('Location', `${appOrigin}/albums?page=2`);
    expect(cache.set).not.toHaveBeenCalled();
    route.requiresSignIn = true;
    const response = await verify('/albums').expect(302);
    expect(response.headers.location).toContain(`${dashboardOrigin}/login?`);
  });

  it('asks another sign-in service about visitors, and only Orbis itself where that service cannot sign anybody in', async () => {
    const decide = vi.fn<http.RequestListener>((_, res) => void res.writeHead(403).end());
    const service = http.createServer(decide);
    await new Promise<void>((resolve) => service.listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${(service.address() as AddressInfo).port}/verify`;
    config.get.mockReturnValue({ forwardAuthUrl: url } as never);
    const route = { appOrigin: '', dashboardOrigin: 'https://orbis.example-tailnet.ts.net', urn: 'photos:store', requiresSignIn: true };
    platformAccess.privateAppRoute.mockImplementation(async (origin) => (origin.includes('unknown') ? null : { ...route, appOrigin: origin }));
    const verify = (host: string) =>
      request(app.getHttpServer())
        .get('/auth/traefik')
        .set({ 'X-Forwarded-Uri': '/', 'X-Forwarded-Proto': 'https', 'X-Forwarded-Host': host })
        .set('Cookie', `${FORWARD_AUTH_COOKIE_NAME}=forward-session-id`);
    for (const host of ['photos.example.com', 'photos.orbis.lan']) await verify(host).expect(403);
    expect(decide).toHaveBeenCalledTimes(2);
    for (const host of ['photos.example-tailnet.ts.net', 'orbis.example-tailnet.ts.net:21001']) {
      const { headers } = await verify(host).expect(302);
      expect(headers.location).toContain('https://orbis.example-tailnet.ts.net/login?');
    }
    await verify('unknown.example-tailnet.ts.net').expect(401);
    expect(decide).toHaveBeenCalledTimes(2);

    const own = 'orbis.example-tailnet.ts.net:21001';
    vi.stubGlobal('fetch', async () => new Response(null, { status: (await verify(own)).status }));
    try {
      expect(await forwardAuthProblem(`https://${own}/`, 'example.com')).toContain('leads back to Orbis');
    } finally {
      vi.unstubAllGlobals();
    }
    service.close();
  });
});
