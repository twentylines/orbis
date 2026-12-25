import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR } from '@/common/constants';
import { AuthGuard } from '@/modules/auth/auth.guard';
import { DesktopPreferencesService } from '@/modules/desktop-preferences/desktop-preferences.service';
import { type INestApplication, type NestMiddleware } from '@nestjs/common';
import { APP_INTERCEPTOR, APP_PIPE } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { ArkValidationPipe } from 'nestjs-arktype';
import { EMPTY, of, Subject } from 'rxjs';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mock } from 'vitest-mock-extended';
import { LoggerService } from '../logger/logger.service';
import { SSEController } from './sse.controller';
import { SSEService } from './sse.service';
import { MonitoringActivityService } from '../monitoring/monitoring-activity.service';
import { notifyClientStatusChanged, notifyShutdown } from '@/common/restoration-status';
import { acquireBackupMaintenance, BackupMaintenanceInterceptor } from '@/common/backup-maintenance';
import { TasksService } from '@/modules/tasks/tasks.service';
import { CacheService } from '../cache/cache.service';

describe('SSEController log query validation', () => {
  let app: INestApplication;
  const service = mock<SSEService>();
  const preferences = mock<DesktopPreferencesService>();
  const activity = new MonitoringActivityService();
  const tasks = mock<TasksService>();
  const cache = mock<CacheService>();

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [SSEController],
      providers: [
        AuthGuard,
        { provide: APP_PIPE, useClass: ArkValidationPipe },
        { provide: APP_INTERCEPTOR, useClass: BackupMaintenanceInterceptor },
        { provide: LoggerService, useValue: mock<LoggerService>() },
        { provide: SSEService, useValue: service },
        { provide: DesktopPreferencesService, useValue: preferences },
        { provide: MonitoringActivityService, useValue: activity },
        { provide: TasksService, useValue: tasks },
        { provide: CacheService, useValue: cache },
      ],
    }).compile();

    app = moduleRef.createNestApplication();
    app.use(((req, _res, next) => {
      if (req.headers.authorization === 'Bearer test') req.user = { id: 1, operator: true };
      if (req.headers.authorization === 'Bearer guest') req.user = { id: 2, operator: false };
      next();
    }) as NestMiddleware['use']);
    await app.init();
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(() => {
    service.shutdownEvents.mockReturnValue(EMPTY);
    service.telemetryEvents.mockReset();
    service.telemetryEvents.mockReturnValue(EMPTY);
    tasks.changesForClient.mockReset();
    tasks.changesForClient.mockReturnValue(EMPTY);
    preferences.changesFor.mockReset();
    preferences.changesFor.mockReturnValue(EMPTY);
    service.getLogStreamObservable.mockReset();
    service.getLogStreamObservable.mockResolvedValue(of({ data: { lines: ['fixture log'] } }));
    service.getTopicObservable.mockReset();
    service.getTopicObservable.mockReturnValue(of({ data: JSON.stringify({ event: 'status_change', appUrn: 'media:test' }) }));
  });

  const get = (path: string) => request(app.getHttpServer()).get(path).set('Authorization', 'Bearer test').timeout(3000);

  it('delivers account notices as named events on the existing app stream', async () => {
    preferences.changesFor.mockReturnValue(of({ data: { changed: true } }));
    const response = await get('/sse/app');
    expect(response.status).toBe(200);
    expect(preferences.changesFor).toHaveBeenCalledExactlyOnceWith(1);
    expect(response.text).toContain('event: desktop-preferences');
    expect(response.text).toContain('data: {"changed":true}');
    expect(response.text).toContain('"event":"status_change"');
    expect(response.text).not.toContain('userId');
  });

  it('sends the reason of a failure to operators only', () => {
    const failure = { event: 'install_error', appUrn: 'media:test', appStatus: 'missing', error: 'Port 8096 is already in use.' };
    service.getTopicObservable.mockReturnValue(of(new MessageEvent('message', { data: JSON.stringify(failure) })) as never);
    const controller = new SSEController(service, preferences, activity, tasks, cache);
    const seen = (user?: object) => {
      const events: { data?: unknown }[] = [];
      controller
        .appEvents({ user } as never)
        .subscribe((event) => events.push(event))
        .unsubscribe();
      return events.map(({ data }) => JSON.parse(String(data)));
    };
    const { error: _error, ...outcome } = failure;
    expect(seen({ id: 1, operator: true })).toEqual([failure]);
    expect(seen({ id: 2, operator: false })).toEqual([outcome]);
    expect(seen()).toEqual([outcome]);
  });

  it('counts subscribed authenticated app streams and releases demand on unsubscribe', () => {
    const changes: boolean[] = [];
    const stop = activity.subscribe((active) => changes.push(active));
    service.getTopicObservable.mockReturnValue(new Subject());
    const controller = new SSEController(service, preferences, activity, tasks, cache);
    const stream = controller.appEvents({ user: { id: 1 } } as never);
    expect(changes).toEqual([false]);
    const first = stream.subscribe();
    const second = stream.subscribe();
    expect(changes).toEqual([false, true]);
    first.unsubscribe();
    expect(changes).toEqual([false, true]);
    second.unsubscribe();
    expect(changes).toEqual([false, true, false]);
    stop();
  });

  it('sends task invalidations only to authenticated opted-in streams with no task payload', () => {
    service.getTopicObservable.mockReturnValue(EMPTY);
    const changed = new Subject<void>();
    tasks.changesForClient.mockReturnValue(changed);
    const controller = new SSEController(service, preferences, activity, tasks, cache);
    const opted: unknown[] = [];
    const legacy: unknown[] = [];
    const guest: unknown[] = [];
    const subscriptions = [
      controller.appEvents({ user: { id: 1 } } as never, '1').subscribe((event) => opted.push(event)),
      controller.appEvents({ user: { id: 1 } } as never).subscribe((event) => legacy.push(event)),
      controller.appEvents({} as never, '1').subscribe((event) => guest.push(event)),
    ];
    changed.next();
    expect(opted).toEqual([{ data: { changed: true }, type: 'tasks-changed' }]);
    expect(legacy).toEqual([]);
    expect(guest).toEqual([]);
    for (const subscription of subscriptions) subscription.unsubscribe();
    expect(changed.observed).toBe(false);
  });

  it('streams telemetry only to authenticated opted-in streams and shares one sampler across subscribers', async () => {
    service.getTopicObservable.mockReturnValue(EMPTY);
    const telemetry = new Subject<{ type: string; data: unknown }>();
    service.telemetryEvents.mockReturnValue(telemetry as never);
    const controller = new SSEController(service, preferences, activity, tasks, cache);
    const opted: unknown[] = [];
    const withoutFlag: unknown[] = [];
    const guest: unknown[] = [];
    const subscriptions = [
      controller.appEvents({ user: { id: 1 } } as never, '1', undefined, '1').subscribe((event) => opted.push(event)),
      controller.appEvents({ user: { id: 1 } } as never, '1').subscribe((event) => withoutFlag.push(event)),
      controller.appEvents({} as never, '1', undefined, '1').subscribe((event) => guest.push(event)),
    ];
    const sample = { type: 'telemetry', data: { telemetry: { sampledAt: 'now' }, hostTelemetry: { available: false } } };
    telemetry.next(sample);
    expect(opted).toEqual([sample]);
    expect(withoutFlag).toEqual([]);
    expect(guest).toEqual([]);
    for (const subscription of subscriptions) subscription.unsubscribe();
    expect(telemetry.observed).toBe(false);

    const realService = new SSEService(mock<LoggerService>(), {} as never);
    let calls = 0;
    realService.registerTelemetrySampler(async () => ({ telemetry: { tick: ++calls } }));
    const receivedA: unknown[] = [];
    const receivedB: unknown[] = [];
    const subA = realService.telemetryEvents(50).subscribe((event) => receivedA.push(event));
    await Promise.resolve();
    expect(receivedA).toHaveLength(1);
    const subB = realService.telemetryEvents(50).subscribe((event) => receivedB.push(event));
    expect(receivedB).toEqual(receivedA);
    expect(calls).toBe(1);
    subA.unsubscribe();
    subB.unsubscribe();
    const countAfterStop = calls;
    await new Promise((resolve) => setTimeout(resolve, 90));
    expect(calls).toBe(countAfterStop);
    realService.onModuleDestroy();
  });

  it('delivers shutdown immediately while the controller is draining', async () => {
    service.getTopicObservable.mockReturnValue(EMPTY);
    const controller = new SSEController(service, preferences, activity, tasks, cache);
    const events: unknown[] = [];
    const stream = controller.appEvents({ user: { id: 1 } } as never, '1').subscribe((event) => events.push(event));
    const release = await acquireBackupMaintenance(AbortSignal.timeout(1000));
    try {
      for (const action of ['stop-orbis', 'shutdown']) {
        await fs.promises.mkdir(path.join(DATA_DIR, 'state'), { recursive: true });
        await fs.promises.writeFile(path.join(DATA_DIR, 'state', 'power.json'), JSON.stringify({ action, at: Date.now() / 1000 }));
        notifyShutdown();
      }
      expect(events).toEqual([
        { type: 'orbis-shutdown', data: { changed: true } },
        { type: 'host-shutdown', data: { changed: true } },
      ]);
    } finally {
      release();
      stream.unsubscribe();
    }
  });

  it('notifies both opted-in client streams after reset without exposing journal or account details', async () => {
    service.getTopicObservable.mockReturnValue(EMPTY);
    const controller = new SSEController(service, preferences, activity, tasks, cache);
    const first: unknown[] = [];
    const second: unknown[] = [];
    const legacy: unknown[] = [];
    const subscriptions = [
      controller.appEvents({ user: { id: 1 } } as never, '1').subscribe((event) => first.push(event)),
      controller.appEvents({ user: { id: 2 } } as never, '1').subscribe((event) => second.push(event)),
      controller.appEvents({ user: { id: 1 } } as never).subscribe((event) => legacy.push(event)),
    ];
    try {
      const release = await acquireBackupMaintenance(AbortSignal.timeout(1000));
      notifyClientStatusChanged();
      notifyClientStatusChanged();
      await Promise.resolve();
      expect(first).toEqual([]);
      expect(second).toEqual([]);
      release();
      await vi.waitFor(() => expect(first).toHaveLength(1));
      expect(first).toEqual([{ type: 'client-status', data: { changed: true } }]);
      expect(second).toEqual(first);
      expect(legacy).toEqual([]);
    } finally {
      for (const subscription of subscriptions) subscription.unsubscribe();
    }
  });

  it.each(['/sse/app', '/sse/app-logs?appUrn=media:test', '/sse/runtipi-logs'])('requires authentication before accessing %s', async (path) => {
    const response = await request(app.getHttpServer()).get(path).timeout(3000);
    expect(response.status).toBe(401);
    expect(response.headers['content-type']).toContain('application/json');
    expect(service.getLogStreamObservable).not.toHaveBeenCalled();
    expect(service.getTopicObservable).not.toHaveBeenCalled();
  });

  it.each(['/sse/app-logs?appUrn=media:test', '/sse/runtipi-logs'])('gives %s to operators only', async (path) => {
    const response = await request(app.getHttpServer()).get(path).set('Authorization', 'Bearer guest').timeout(3000);
    expect(response.status).toBe(403);
    expect(response.headers['content-type']).toContain('application/json');
    expect(service.getLogStreamObservable).not.toHaveBeenCalled();
  });

  it.each([
    { path: '/sse/app-logs?appUrn=media:test', args: ['app-logs', 300, 'media:test'] },
    { path: '/sse/runtipi-logs', args: ['runtipi-logs', 300] },
  ])('defaults to 300 lines for $path', async ({ path, args }) => {
    const response = await get(path);
    expect(response.status).toBe(200);
    expect(response.headers['content-type']).toContain('text/event-stream');
    expect(response.text).toContain('data: {"lines":["fixture log"]}');
    expect(service.getLogStreamObservable).toHaveBeenCalledExactlyOnceWith(...args);
  });

  it.each([
    { path: '/sse/app-logs?appUrn=media:test', topic: 'app-logs', urn: 'media:test', maxLines: 1 },
    { path: '/sse/app-logs?appUrn=media:test', topic: 'app-logs', urn: 'media:test', maxLines: 1000 },
    { path: '/sse/runtipi-logs', topic: 'runtipi-logs', maxLines: 1 },
    { path: '/sse/runtipi-logs', topic: 'runtipi-logs', maxLines: 1000 },
  ])('converts maxLines=$maxLines to a number for $topic', async ({ path, topic, urn, maxLines }) => {
    const response = await get(`${path}${path.includes('?') ? '&' : '?'}maxLines=${maxLines}`);
    expect(response.status).toBe(200);
    const args = urn ? [topic, maxLines, urn] : [topic, maxLines];
    expect(service.getLogStreamObservable).toHaveBeenCalledExactlyOnceWith(...args);
    expect(typeof service.getLogStreamObservable.mock.calls[0]?.[1]).toBe('number');
  });

  for (const path of ['/sse/app-logs?appUrn=media:test', '/sse/runtipi-logs']) {
    it.each(['0', '-1', '1001', '1.5', 'NaN', '1&maxLines=1000'])(`rejects maxLines=%s before opening ${path}`, async (value) => {
      const response = await get(`${path}${path.includes('?') ? '&' : '?'}maxLines=${value}`);
      expect(service.getLogStreamObservable).not.toHaveBeenCalled();
      expect(response.status, `${response.headers['content-type']}: ${response.text}`).toBe(400);
      expect(response.headers['content-type']).toContain('application/json');
    });
  }

  it.each(['media:_user', 'My-App_1:store-2_test'])('accepts a valid namespaced app URN %s', async (urn) => {
    const response = await get(`/sse/app-logs?appUrn=${encodeURIComponent(urn)}`);
    expect(response.status).toBe(200);
    expect(service.getLogStreamObservable).toHaveBeenCalledExactlyOnceWith('app-logs', 300, urn);
  });

  it.each([
    '',
    '?maxLines=300',
    '?appUrn=',
    '?appUrn=media',
    '?appUrn=media:',
    '?appUrn=:test',
    '?appUrn=media:test:extra',
    '?appUrn=..%2Fmedia:test',
    '?appUrn=media:test&appUrn=other:test',
  ])('rejects missing or malformed app URNs %s before opening a log reader', async (query) => {
    const response = await get(`/sse/app-logs${query}`);
    expect(service.getLogStreamObservable).not.toHaveBeenCalled();
    expect(response.status, `${response.headers['content-type']}: ${response.text}`).toBe(400);
    expect(response.headers['content-type']).toContain('application/json');
  });
});
