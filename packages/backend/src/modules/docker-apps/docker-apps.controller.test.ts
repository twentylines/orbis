import { Test } from '@nestjs/testing';
import type { INestApplication, NestMiddleware } from '@nestjs/common';
import { ArkValidationPipe } from 'nestjs-arktype';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mock } from 'vitest-mock-extended';
import { LoggerService } from '@/core/logger/logger.service';
import { AuthGuard } from '../auth/auth.guard';
import { DockerAppsController } from './docker-apps.controller';
import { DockerAppsService } from './docker-apps.service';

describe('Docker app HTTP permissions', () => {
  let app: INestApplication;
  const service = mock<DockerAppsService>();
  const id = 'a'.repeat(64);

  beforeEach(async () => {
    vi.clearAllMocks();
    const module = await Test.createTestingModule({
      controllers: [DockerAppsController],
      providers: [AuthGuard, { provide: DockerAppsService, useValue: service }, { provide: LoggerService, useValue: mock<LoggerService>() }],
    }).compile();
    app = module.createNestApplication();
    app.use(((req, _res, next) => {
      if (req.headers.authorization === 'Bearer test') {
        req.user = { id: 1, operator: req.headers['x-test-operator'] === 'yes' };
        req.authMethod = 'session';
      }
      next();
    }) as NestMiddleware['use']);
    app.useGlobalPipes(new ArkValidationPipe());
    await app.listen(0, '127.0.0.1');
  });
  afterEach(async () => app.close());

  it('requires authentication for inventory, review and uninstall', async () => {
    expect((await request(app.getHttpServer()).get('/docker-apps')).status).toBe(401);
    expect((await request(app.getHttpServer()).get(`/docker-apps/${id}/embedding-compatibility`)).status).toBe(401);
    expect((await request(app.getHttpServer()).get(`/docker-apps/${id}/uninstall`)).status).toBe(401);
    expect((await request(app.getHttpServer()).post(`/docker-apps/${id}/uninstall`)).status).toBe(401);
    expect(
      (
        await request(app.getHttpServer())
          .post('/docker-apps/removal-reviews')
          .send({ ids: [id] })
      ).status,
    ).toBe(401);
    expect(service.removalReviews).not.toHaveBeenCalled();
    expect(service.read).not.toHaveBeenCalled();
    expect(service.uninstall).not.toHaveBeenCalled();
  });

  it('accepts only bounded lists of review identifiers', async () => {
    const review = (ids: string[]) =>
      request(app.getHttpServer())
        .post('/docker-apps/removal-reviews')
        .set('Authorization', 'Bearer test')
        .set('Host', 'orbis.test')
        .set('Origin', 'http://orbis.test')
        .send({ ids });
    for (const ids of [[], ['bad'], Array(513).fill(id)]) expect((await review(ids)).status).toBe(400);
    expect(service.removalReviews).not.toHaveBeenCalled();
    service.removalReviews.mockResolvedValue([]);
    expect((await review([id])).status).toBe(201);
    expect(service.removalReviews).toHaveBeenCalledWith([id]);
  });

  it('rejects session mutations from another origin', async () => {
    const result = await request(app.getHttpServer())
      .post(`/docker-apps/${id}/uninstall`)
      .set('Authorization', 'Bearer test')
      .set('Origin', 'https://untrusted.invalid')
      .send({ reviewId: id, name: 'photos' });
    expect(result.status).toBe(403);
    expect(service.uninstall).not.toHaveBeenCalled();
  });

  it('limits power to authenticated same-origin operators with a specific action and inventory key', async () => {
    const power = (action: string, operator = 'yes', origin = 'http://orbis.test') =>
      request(app.getHttpServer())
        .post(`/docker-apps/${id}/power`)
        .set('Authorization', 'Bearer test')
        .set('Host', 'orbis.test')
        .set('Origin', origin)
        .set('x-test-operator', operator)
        .send({ action, powerKey: id });
    expect((await request(app.getHttpServer()).post(`/docker-apps/${id}/power`)).status).toBe(401);
    expect((await power('start', 'no')).status).toBe(403);
    expect((await power('stop', 'yes', 'https://elsewhere.invalid')).status).toBe(403);
    expect((await power('remove')).status).toBe(400);
    expect(service.power).not.toHaveBeenCalled();
    expect((await power('start')).status).toBe(201);
    expect(service.power).toHaveBeenCalledExactlyOnceWith(id, id, 'start');
  });

  it('requires an operator and prevents browser caching of container output', async () => {
    const logs = (role: string) =>
      request(app.getHttpServer())
        .post(`/docker-apps/${id}/logs`)
        .set('Authorization', 'Bearer test')
        .set('Host', 'orbis.test')
        .set('Origin', 'http://orbis.test')
        .set('x-test-operator', role)
        .send({ powerKey: id, containerId: id });
    expect((await logs('no')).status).toBe(403);
    expect(service.logs).not.toHaveBeenCalled();
    service.logs.mockResolvedValue({ text: 'ok' });
    const result = await logs('yes');
    expect(result.headers['cache-control']).toBe('no-store');
    expect(result.body.text).toBe('ok');
  });

  it('validates the review fingerprint and name before dispatch', async () => {
    const result = await request(app.getHttpServer())
      .post(`/docker-apps/${id}/uninstall`)
      .set('Authorization', 'Bearer test')
      .set('Host', 'orbis.test')
      .set('Origin', 'http://orbis.test')
      .send({ reviewId: 'invalid', name: '' });
    expect(result.status).toBe(400);
    expect(service.uninstall).not.toHaveBeenCalled();
  });

  it('dispatches a valid authenticated same-origin review', async () => {
    service.uninstall.mockResolvedValue({
      success: true,
      requestId: 'f92e8862-38b5-4e81-bc84-f9131944872d',
      removedContainers: 2,
      retainedData: true,
    });
    const result = await request(app.getHttpServer())
      .post(`/docker-apps/${id}/uninstall`)
      .set('Authorization', 'Bearer test')
      .set('Host', 'orbis.test')
      .set('Origin', 'http://orbis.test')
      .send({ reviewId: id, name: 'photos' });
    expect(result.status).toBe(201);
    expect(service.uninstall).toHaveBeenCalledExactlyOnceWith(id, id, 'photos');
  });
});
