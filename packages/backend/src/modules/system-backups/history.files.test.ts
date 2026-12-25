import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import type { NextFunction, Request, Response } from 'express';
import request from 'supertest';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { AuthGuard } from '../auth/auth.guard';
import { HistoryController } from './history.controller';
import { type HostHistory, HistoryService } from './history.service';
import { HostBackups, type HostBackup } from './host-backups';

const moment = randomUUID();
const run: HostBackup = {
  id: randomUUID(),
  origin: 'history',
  owner: 1,
  state: 'working',
  step: 'copy',
  created: 5,
  changed: 6,
  expires: null,
  done: 30,
  total: 120,
  reason: null,
  label: 'hand',
  local: false,
  notes: [],
  size: 0,
  review: null,
};
const history: HostHistory = {
  run,
  schedule: { every: 'day', day: 0, hour: 3, minute: 30 },
  next: 9000,
  moments: [
    {
      id: moment,
      at: 4000,
      why: 'hand',
      whole: true,
      added: 12,
      parts: [
        { app: null, at: 4000, complete: true, empty: false },
        { app: 'photos:store', at: 4000, complete: false, empty: false },
        { app: 'gone:store', at: 4000, complete: true, empty: true },
      ],
    },
  ],
  problem: null,
  locked: false,
  place: { folder: null, state: 'full', sameDisk: true, free: 7 },
  keySaved: false,
  restore: null,
};

let root: string;
let app: INestApplication;
let owner: number;
let answer: HostHistory;
let taken: HostBackup;
const host = { status: vi.fn(), history: vi.fn(), backups: vi.fn() };
const auth = { operatorActionContext: vi.fn(), verifySensitiveAction: vi.fn() };
const security = { read: vi.fn() };
const at = (where = '') => `/system-backups/history${where}`;
const asked = () => host.history.mock.calls.filter(([, body]) => body);

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'history-'));
  vi.resetAllMocks();
  owner = 1;
  answer = structuredClone(history);
  taken = { ...run, id: randomUUID(), origin: 'taken', state: 'ready', label: '写真 "1".txt', size: 5 };
  host.status.mockResolvedValue({ capabilities: ['history.v1'] });
  host.history.mockImplementation(async (action: string) => (action.startsWith('/take') ? taken : action === '/key' ? { key: 'ABCD' } : answer));
  auth.operatorActionContext.mockResolvedValue({ userId: 1, sessionBinding: 'a', securityBinding: 'b' });
  security.read.mockResolvedValue({ revision: 1, requireCaptureAuthentication: false, requireRestoreAuthentication: true });
  const config = { get: () => ({ dataDir: root }) };
  const files = new HostBackups(host as never, config as never);
  const module = await Test.createTestingModule({
    controllers: [HistoryController],
    providers: [{ provide: HistoryService, useValue: new HistoryService(host as never, files, auth as never, config as never, security as never) }],
  })
    .overrideGuard(AuthGuard)
    .useValue({ canActivate: () => true })
    .compile();
  app = module.createNestApplication();
  app.use((req: Request, _: Response, next: NextFunction) => {
    Object.assign(req, { authMethod: 'session', user: { id: owner, operator: owner < 3 } });
    next();
  });
  await app.init();
});

afterEach(async () => {
  await app.close();
  await fs.rm(root, { recursive: true, force: true });
});

const get = (where?: string) => request(app.getHttpServer()).get(at(where));
const post = (where: string, body: object = {}) => request(app.getHttpServer()).post(at(where)).send(body);

it('says what there is and what is going on', async () => {
  const { body } = await get().expect(200);
  expect(body).toMatchObject({
    available: true,
    next: 9000,
    run: { status: 'running', percent: 25, message: 'Reading what changed. Your apps keep running.' },
    keySaved: false,
    moments: [{ id: moment, whole: true, addedBytes: 12, apps: [{ urn: 'photos:store', complete: false }] }],
    restore: null,
  });
  host.status.mockResolvedValue({ capabilities: [] });
  expect((await get().expect(200)).body).toEqual({ available: false });
  owner = 3;
  await get().expect(403);
});

it('shows only restores that come from the history', async () => {
  const restore = {
    id: randomUUID(),
    backup: randomUUID(),
    state: 'undone',
    step: 'open',
    percent: 3,
    reason: 'The disk is full.',
    started: 1,
    changed: 2,
    early: true,
  };
  answer.restore = { ...restore, state: 'undone' };
  expect((await get()).body.restore).toBeNull();
  answer.restore = { ...restore, state: 'undone', app: 'photos:store' };
  expect((await get()).body.restore).toMatchObject({
    app: 'photos:store',
    status: 'rolled-back',
    message: 'The disk is full. Everything is as it was before.',
  });
  answer.restore = { ...restore, state: 'changing', backup: moment };
  expect((await get()).body.restore).toMatchObject({ app: null, moment, percent: 3, canCancel: true });
});

it('puts nothing back without the password, and never takes half a request', async () => {
  const wanted = { moment, app: 'photos:store', confirmation: 'replace' };
  await post('/back', wanted).expect(403);
  for (const wrong of [
    { ...wanted, app: '../etc' },
    { ...wanted, confirmation: undefined },
    { ...wanted, moment: 'x' },
    { ...wanted, extra: 1 },
  ])
    await post('/back', { ...wrong, credentials: { password: 'right' } }).expect(400);
  expect(asked()).toEqual([]);
  await post('/back', { ...wanted, credentials: { password: 'right' } }).expect(202);
  expect(auth.verifySensitiveAction).toHaveBeenCalledWith(1, 'right', undefined);
  expect(asked()).toEqual([['/back', { id: moment, app: 'photos:store' }]]);
  await post('/key').expect(400);
  expect((await post('/key', { password: 'right' }).expect(200)).body).toEqual({ key: 'ABCD' });
  host.history.mockClear();
  await post('/unlock', { key: 'ABCD' }).expect(400);
  await post('/new').expect(400);
  expect(asked()).toEqual([]);
  await post('/unlock', { key: 'ABCD', credentials: { password: 'right' } }).expect(200);
  await post('/new', { password: 'right' }).expect(200);
  expect(asked()).toEqual([
    ['/unlock', { key: 'ABCD' }],
    ['/new', {}],
  ]);
});

it('tells what going back would replace without changing anything', async () => {
  const part = { at: 4000, bytes: 9, complete: true, empty: false, replaces: true };
  const look = {
    until: 99,
    orbis: '1.0.0',
    installed: '1.0.1',
    bytes: 9,
    apps: [{ app: 'photos:store', ...part }],
    gone: [],
    notes: ['Not included: x'],
  };
  host.history.mockResolvedValue(look);
  const { body } = await post('/check', { moment, app: 'photos:store' }).expect(200);
  expect(body).toEqual({
    moment,
    app: 'photos:store',
    until: 99,
    version: '1.0.0',
    installedVersion: '1.0.1',
    bytes: 9,
    apps: [{ urn: 'photos:store', ...part }],
    gone: [],
    notes: ['Not included: x'],
  });
  expect((await post('/check', { moment }).expect(200)).body.app).toBeNull();
  await post('/check', { moment, app: '../etc' }).expect(400);
  owner = 3;
  await post('/check', { moment }).expect(403);
  expect(asked()).toEqual([
    ['/check', { id: moment, app: 'photos:store' }],
    ['/check', { id: moment }],
  ]);
});

it('hears that the recovery key was written down', async () => {
  await post('/key/saved', { end: 'ABCD' }).expect(200);
  await post('/key/saved', { end: '' }).expect(400);
  expect(asked()).toEqual([['/key/saved', { end: 'ABCD' }]]);
});

it('moves the history only with the password', async () => {
  expect((await get()).body.place).toEqual({ folder: null, state: 'full', sameDisk: true, freeBytes: 7 });
  await post('/place', { folder: '/mnt/usb' }).expect(400);
  await post('/place', { credentials: { password: 'right' } }).expect(400);
  expect(asked()).toEqual([]);
  for (const folder of ['/mnt/usb', null]) await post('/place', { folder, credentials: { password: 'right' } }).expect(200);
  expect(asked()).toEqual([
    ['/place', { folder: '/mnt/usb' }],
    ['/place', { folder: null }],
  ]);
});

it('only accepts a schedule that exists', async () => {
  const schedule = { every: 'week', day: 6, hour: 23, minute: 59 };
  await post('/schedule', schedule).expect(200);
  for (const wrong of [{ day: 7 }, { hour: 24 }, { minute: 1.5 }, { every: 'hour' }]) await post('/schedule', { ...schedule, ...wrong }).expect(400);
  expect(asked()).toEqual([['/schedule', schedule]]);
});

it('gives a file from the history only to whoever asked for it', async () => {
  await fs.mkdir(path.join(root, 'backups', 'orbis', taken.id), { recursive: true });
  await fs.writeFile(path.join(root, 'backups', 'orbis', taken.id, 'backup.orbis'), 'hello');
  expect((await post('/take', { moment, app: 'photos:store', path: 'data/x' }).expect(202)).body).toMatchObject({ status: 'succeeded', bytes: 5 });
  const file = await post(`/taken/${taken.id}/download`).responseType('blob').expect(200);
  expect(file.body.toString()).toBe('hello');
  expect(file.headers).toMatchObject({ 'content-type': 'application/octet-stream', 'content-length': '5', 'x-content-type-options': 'nosniff' });
  expect(file.headers['content-disposition']).toContain("filename*=UTF-8''%E5%86%99%E7%9C%9F%20%221%22.txt");
  owner = 2;
  await post(`/taken/${taken.id}/download`).expect(404);
  await get(`/taken/${taken.id}`).expect(404);
  owner = 1;
  taken.state = 'working';
  await post(`/taken/${taken.id}/download`).expect(409);
});
