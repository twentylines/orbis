import { CacheService } from '@/core/cache/cache.service';
import { ConfigurationService } from '@/core/config/configuration.service';
import { LoggerService } from '@/core/logger/logger.service';
import { Test } from '@nestjs/testing';
import { APP_GUARD } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { ThrottlerGuard, ThrottlerModule } from '@nestjs/throttler';
import { ArkValidationPipe } from 'nestjs-arktype';
import request from 'supertest';
import { expect, it, vi } from 'vitest';
import { mock } from 'vitest-mock-extended';
import { AuthController } from '../auth.controller';
import { AuthGuard } from '../auth.guard';
import { AuthService } from '../auth.service';
import { PasskeyService } from '../passkey.service';
import { SignInGuard } from '../sign-in-guard';
import { newGuard } from './kept-cache';
import { INTERNAL_FORWARD_AUTH_URL } from '@/common/constants';
import { installVerifiedIngress } from '@/common/verified-ingress';

const configuration = mock<ConfigurationService>();
configuration.get.calledWith('userSettings').mockReturnValue({ forwardAuthUrl: INTERNAL_FORWARD_AUTH_URL } as never);

async function withApp(authService: AuthService, run: (app: NestExpressApplication) => Promise<void>) {
  const moduleRef = await Test.createTestingModule({
    imports: [ThrottlerModule.forRoot([{ ttl: 60_000, limit: 100 }])],
    controllers: [AuthController],
    providers: [
      AuthGuard,
      { provide: PasskeyService, useValue: mock<PasskeyService>() },
      { provide: SignInGuard, useValue: newGuard() },
      { provide: APP_GUARD, useClass: ThrottlerGuard },
      { provide: AuthService, useValue: authService },
      { provide: LoggerService, useValue: mock<LoggerService>() },
      { provide: ConfigurationService, useValue: configuration },
      { provide: CacheService, useValue: mock<CacheService>() },
    ],
  }).compile();
  const app = moduleRef.createNestApplication<NestExpressApplication>();
  try {
    installVerifiedIngress(
      app,
      () => ['127.0.0.1'],
      async () => [],
    );
    app.useGlobalPipes(new ArkValidationPipe());
    await app.listen(0, '127.0.0.1');
    await run(app);
  } finally {
    await app.close();
  }
}

it('throttles repeated login attempts before they reach the controller', async () => {
  const authService = mock<AuthService>();
  authService.login.mockResolvedValue({ totpSessionId: '550e8400-e29b-41d4-a716-446655440000' });
  await withApp(authService, async (app) => {
    const login = (address: string, username = 'operator@example.com') =>
      request(app.getHttpServer())
        .post('/auth/login')
        .set('Host', 'dashboard.example')
        .set('Origin', 'http://dashboard.example')
        .set('X-Orbis-Session-Transport', 'authorization-v1')
        .set('X-Forwarded-For', address)
        .send({ username, password: 'password' });

    for (let index = 0; index < 20; index += 1) await login('192.0.2.20').expect(201);
    await login('192.0.2.20').expect(429);
    expect(authService.login).toHaveBeenCalledTimes(20);
    await login('192.0.2.21', 'another@example.com').expect(201);
  });
});

it('does not throttle repeated traefik auth checks', async () => {
  await withApp(mock<AuthService>(), async (app) => {
    for (let index = 0; index < 101; index += 1) {
      const response = await request(app.getHttpServer())
        .get('/auth/traefik')
        .set('x-forwarded-uri', '/')
        .set('x-forwarded-proto', 'https')
        .set('x-forwarded-host', 'app.example.com');

      expect(response.status).toBe(302);
      expect(response.headers.location).toBe('https://example.com/login?redirect_url=https%3A%2F%2Fapp.example.com%2F&app=app');
    }
  });
});

it('lets the owner of a server that was reset in, whatever was locked before', async () => {
  const authService = mock<AuthService>();
  authService.register.mockResolvedValue({ sessionId: '550e8400-e29b-41d4-a716-446655440000' });
  authService.bindBrowserSession.mockReturnValue('Orbis fixture');
  await withApp(authService, async (app) => {
    const cleared = vi.spyOn(app.get(SignInGuard), 'clear');
    await request(app.getHttpServer())
      .post('/auth/register')
      .set('Host', 'dashboard.example')
      .set('Origin', 'http://dashboard.example')
      .set('X-Orbis-Session-Transport', 'authorization-v1')
      .send({ username: 'operator', password: 'password-1' })
      .expect(201);
    expect(cleared).toHaveBeenCalledOnce();
  });
});
