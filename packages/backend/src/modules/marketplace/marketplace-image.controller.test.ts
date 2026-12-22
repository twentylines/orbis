import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { AppStoreService } from '../app-stores/app-store.service';
import { AuthGuard } from '../auth/auth.guard';
import { MarketplaceController } from './marketplace.controller';
import { MarketplaceService } from './marketplace.service';

const imagePath = '/marketplace/apps/notes%3Afixture/image';
const cache = 'public, max-age=86400, stale-while-revalidate=604800, stale-if-error=604800';
const getAppImage = vi.fn();
let app: INestApplication;

beforeEach(async () => {
  getAppImage.mockReset();
  const module = await Test.createTestingModule({
    controllers: [MarketplaceController],
    providers: [
      { provide: MarketplaceService, useValue: { getAppImage } },
      { provide: AppStoreService, useValue: {} },
    ],
  })
    .overrideGuard(AuthGuard)
    .useValue({ canActivate: () => true })
    .compile();
  app = module.createNestApplication({ logger: false });
  await app.init();
});

afterEach(async () => {
  await app.close();
});

it('lets browsers reuse the icon and revalidate it after its bytes change', async () => {
  getAppImage.mockResolvedValue({ image: Buffer.from('one'), etag: '"one"', contentType: 'image/png' });
  await request(app.getHttpServer())
    .get(imagePath)
    .expect(200)
    .expect('Cache-Control', cache)
    .expect('Content-Type', 'image/png')
    .expect('X-Content-Type-Options', 'nosniff')
    .expect('ETag', '"one"');
  expect(getAppImage).toHaveBeenCalledWith('notes:fixture');

  await request(app.getHttpServer())
    .get(imagePath)
    .set('If-None-Match', '"other", W/"one"')
    .expect(304)
    .expect('Cache-Control', cache)
    .expect('ETag', '"one"');

  getAppImage.mockResolvedValue({ image: Buffer.from('two'), etag: '"two"', contentType: 'image/png' });
  const updated = await request(app.getHttpServer()).get(imagePath).set('If-None-Match', '"one"').expect(200).expect('ETag', '"two"');
  expect(updated.body).toEqual(Buffer.from('two'));
});

it('sets cache policy on a successful icon redirect', async () => {
  const location = 'https://gallery.example.invalid/notes/icon.svg';
  getAppImage.mockResolvedValue({ image: null, remoteUrl: location });
  await request(app.getHttpServer()).get(imagePath).expect(302).expect('Location', location).expect('Cache-Control', cache);
});

it('keeps missing icons out of the image cache', async () => {
  getAppImage.mockResolvedValue({ image: null });
  const response = await request(app.getHttpServer()).get(imagePath).expect(404);
  expect(response.headers['cache-control']).toBeUndefined();
});
