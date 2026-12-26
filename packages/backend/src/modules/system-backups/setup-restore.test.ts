import { randomUUID } from 'node:crypto';
import { Test } from '@nestjs/testing';
import type { INestApplication } from '@nestjs/common';
import type { NextFunction, Request, Response } from 'express';
import request from 'supertest';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { AuthGuard } from '../auth/auth.guard';
import { SetupRestoreController } from './setup-restore.controller';
import { BackupRestoresService } from './backup-restores.service';
import { HostBackups } from './host-backups';

const credentials = { password: 'local password' };
const moment = randomUUID();
const history = randomUUID();
const importId = randomUUID();
const manifestSha256 = 'c'.repeat(64);
const until = Date.now() + 300_000;
const job = { id: randomUUID(), state: 'changing', step: 'open', percent: 30, changed: 1, early: true };
const check = { until, bytes: 200, orbis: '0.9.15', apps: [{ app: 'notes:store' }], gone: [], notes: [], media: true };
const verifySensitiveAction = vi.fn();
const host = {
  history: vi.fn(async (action: string) => {
    if (action === '/find') return { folders: ['/mnt/backups/orbis-history'] };
    if (action === '/open')
      return { history, until, moments: [{ id: moment, at: 123, serverName: 'Home', bytes: 200, whole: true, parts: check.apps }] };
    if (action === '/inspect') return check;
    if (action === '/restore') return job;
    throw new Error('Unknown route');
  }),
  backups: vi.fn(async (action: string) => {
    if (action === '/restore') return job;
    if (action === '/inspect') return { gone: [] };
    return {
      restore: job,
      backups: [
        {
          id: importId,
          origin: 'brought',
          state: 'ready',
          notes: [],
          openUntil: until,
          review: {
            summary: { orbis: check.orbis, apps: [{ urn: 'notes:store' }], media: true },
            seal: manifestSha256,
            bytes: 200,
          },
        },
      ],
    };
  }),
};
let app: INestApplication;
beforeEach(async () => {
  vi.clearAllMocks();
  const auth = { verifySensitiveAction, operatorActionContext: async () => ({ userId: 1 }) };
  const service = new BackupRestoresService(
    new HostBackups(host as never, {} as never),
    auth as never,
    {} as never,
    {} as never,
    { read: async () => ({ requireRestoreAuthentication: true, revision: 1 }) } as never,
  );
  const module = await Test.createTestingModule({
    controllers: [SetupRestoreController],
    providers: [{ provide: BackupRestoresService, useValue: service }],
  })
    .overrideGuard(AuthGuard)
    .useValue({ canActivate: () => true })
    .compile();
  app = module.createNestApplication({ logger: false });
  app.use((req: Request, _res: Response, next: NextFunction) => {
    if (!req.headers['x-no-session']) {
      req.user = { id: 1, operator: true } as Request['user'];
      req.authMethod = 'session';
    }
    next();
  });
  await app.init();
});
afterEach(() => app.close());

const post = (action: string) => request(app.getHttpServer()).post(`/system-backups/setup/${action}`);
it('opens a chosen history only for an operator with proof and never echoes the recovery key', async () => {
  await post('find').set('x-no-session', '1').send({}).expect(403);
  await post('find')
    .send({})
    .expect(200, { folders: ['/mnt/backups/orbis-history'] });
  const input = { folder: '/mnt/backups', key: 'recovery key' };
  await post('open').send(input).expect(400);
  await post('open')
    .send({ ...input, credentials })
    .expect(200, {
      history,
      until,
      moments: [{ id: moment, at: 123, serverName: 'Home', bytes: 200, whole: true, apps: ['notes:store'] }],
    });
  expect(verifySensitiveAction).toHaveBeenCalledWith(1, credentials.password, undefined);
  expect(host.history).toHaveBeenCalledWith('/open', { owner: 1, ...input });
});
it.each([
  { history, moment },
  { importId, manifestSha256 },
])('uses one review, confirmation and progress shape for %j', async (source) => {
  await post('check')
    .send(source)
    .expect(200, { source, until, bytes: 200, version: '0.9.15', apps: ['notes:store'], gone: [], notes: [], media: true, accounts: 'from-backup' });
  await post('restore').send(source).expect(400);
  await post('restore')
    .send({ ...source, confirmation: 'replace-server' })
    .expect(403);
  const result = await post('restore')
    .send({ ...source, confirmation: 'replace-server', credentials })
    .expect(202);
  expect(result.body.job).toMatchObject({ id: job.id, percent: 30, status: 'running' });
  await post('progress').set('x-no-session', '1').send({ id: randomUUID() }).expect(404);
  await post('progress')
    .set('x-no-session', '1')
    .send({ id: job.id })
    .expect(200, { job: { ...result.body.job, canCancel: false } });
});
it('refuses mixed sources and a changed manifest', async () => {
  await post('check').send({ history, moment, importId, manifestSha256 }).expect(400);
  await post('check')
    .send({ importId, manifestSha256: 'd'.repeat(64) })
    .expect(400);
});
