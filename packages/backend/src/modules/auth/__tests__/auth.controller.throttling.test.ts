import { CacheService } from '@/core/cache/cache.service';
import { ConfigurationService } from '@/core/config/configuration.service';
import { LoggerService } from '@/core/logger/logger.service';
import { Test } from '@nestjs/testing';
import { APP_GUARD } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { ThrottlerGuard, ThrottlerModule } from '@nestjs/throttler';
import { ArkValidationPipe } from 'nestjs-arktype';
import request from 'supertest';
import { expect, it } from 'vitest';
import { mock } from 'vitest-mock-extended';
import { AuthController } from '../auth.controller';
import { AuthGuard } from '../auth.guard';
import { AuthService } from '../auth.service';
import { PasskeyService } from '../passkey.service';

it('throttles repeated login attempts before they reach the controller', async () => {
  let app: NestExpressApplication | undefined;
  const authService = mock<AuthService>();
  const logger = mock<LoggerService>();
  const config = mock<ConfigurationService>();
  const cache = mock<CacheService>();

  authService.login.mockResolvedValue({ totpSessionId: '550e8400-e29b-41d4-a716-446655440000' });

  const moduleRef = await Test.createTestingModule({
    imports: [ThrottlerModule.forRoot([{ ttl: 60_000, limit: 100 }])],
    controllers: [AuthController],
    providers: [
      { provide: PasskeyService, useValue: mock<PasskeyService>() },
      AuthGuard,
      {
        provide: APP_GUARD,
        useClass: ThrottlerGuard,
      },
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

  try {
    app = moduleRef.createNestApplication<NestExpressApplication>();
    installVerifiedIngress(
      app,
      ['127.0.0.1'],
      async () => [],
      async () => false,
    );
    app.useGlobalPipes(new ArkValidationPipe());
    await app.listen(0, '127.0.0.1');

    for (let index = 0; index < 20; index += 1) {
      const response = await request(app.getHttpServer())
        .post('/auth/login')
        .set('Host', 'dashboard.example')
        .set('Origin', 'http://dashboard.example')
        .set('X-Orbis-Session-Transport', 'authorization-v1')
        .set('X-Forwarded-For', '192.0.2.20')
        .send({ username: 'operator@example.com', password: 'password' });

      expect(response.status).toBe(201);
    }

    const throttledResponse = await request(app.getHttpServer())
      .post('/auth/login')
      .set('Host', 'dashboard.example')
      .set('Origin', 'http://dashboard.example')
      .set('X-Orbis-Session-Transport', 'authorization-v1')
      .set('X-Forwarded-For', '192.0.2.20')
      .send({ username: 'operator@example.com', password: 'password' });

    expect(throttledResponse.status).toBe(429);
    expect(authService.login).toHaveBeenCalledTimes(20);
    await request(app.getHttpServer())
      .post('/auth/login')
      .set('Host', 'dashboard.example')
      .set('Origin', 'http://dashboard.example')
      .set('X-Orbis-Session-Transport', 'authorization-v1')
      .set('X-Forwarded-For', '192.0.2.21')
      .send({ username: 'another@example.com', password: 'password' })
      .expect(201);
  } finally {
    if (app) {
      await app.close();
    }
  }
});

it('does not throttle repeated traefik auth checks', async () => {
  let app: NestExpressApplication | undefined;
  const authService = mock<AuthService>();
  const logger = mock<LoggerService>();
  const config = mock<ConfigurationService>();
  const cache = mock<CacheService>();

  const moduleRef = await Test.createTestingModule({
    imports: [ThrottlerModule.forRoot([{ ttl: 60_000, limit: 100 }])],
    controllers: [AuthController],
    providers: [
      { provide: PasskeyService, useValue: mock<PasskeyService>() },
      AuthGuard,
      {
        provide: APP_GUARD,
        useClass: ThrottlerGuard,
      },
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

  try {
    app = moduleRef.createNestApplication<NestExpressApplication>();
    installVerifiedIngress(
      app,
      ['127.0.0.1'],
      async () => [],
      async () => false,
    );
    app.useGlobalPipes(new ArkValidationPipe());
    await app.listen(0, '127.0.0.1');

    for (let index = 0; index < 101; index += 1) {
      const response = await request(app.getHttpServer())
        .get('/auth/traefik')
        .set('x-forwarded-uri', '/')
        .set('x-forwarded-proto', 'https')
        .set('x-forwarded-host', 'app.example.com');

      expect(response.status).toBe(302);
      expect(response.headers.location).toBe('https://example.com/login?redirect_url=https%3A%2F%2Fapp.example.com%2F&app=app');
    }
  } finally {
    if (app) {
      await app.close();
    }
  }
});
import { installVerifiedIngress } from '@/common/verified-ingress';
