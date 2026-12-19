import { EventEmitter } from 'node:events';
import { afterEach, expect, it, vi } from 'vitest';
import type { Request, Response } from 'express';
import {
  acquireBackupMaintenance,
  BackupMaintenanceInterceptor,
  backupMaintenanceActive,
  backupMaintenanceLeaseHeld,
  backupMaintenanceMiddleware,
  enterBackupMutation,
  borrowBackupMutation,
  setBackupRecoveryRequired,
  setRestoreRecoveryRequired,
  waitForBackupMutation,
  setCorePreparationRecoveryRequired,
  backupMaintenanceOutsideResetActive,
} from '@/common/backup-maintenance';
import { Subject } from 'rxjs';
import { Logger, type ExecutionContext } from '@nestjs/common';

afterEach(() => {
  setBackupRecoveryRequired(false);
  setRestoreRecoveryRequired(false);
  setCorePreparationRecoveryRequired(false);
});
it('keeps unfinished core preparation independent and admits status/sign-in while blocking mutations and reset', () => {
  setCorePreparationRecoveryRequired(true);
  expect(backupMaintenanceActive()).toBe(true);
  expect(backupMaintenanceOutsideResetActive()).toBe(true);
  expect(enterBackupMutation()).toBeNull();
  setBackupRecoveryRequired(false);
  setRestoreRecoveryRequired(false);
  expect(backupMaintenanceActive()).toBe(true);
  const response = Object.assign(new EventEmitter(), { setHeader: vi.fn(), status: vi.fn().mockReturnThis(), json: vi.fn() });
  const next = vi.fn();
  for (const [method, originalUrl] of [
    ['GET', '/api/user'],
    ['POST', '/api/auth/login'],
    ['GET', '/api/health'],
    ['GET', '/api/system-backups/time-machine/points/fixture/core-preparations/fixture'],
    ['POST', '/api/host-updates/recover'],
    ['POST', '/api/apps'],
  ])
    backupMaintenanceMiddleware({ method, originalUrl } as Request, response as unknown as Response, next);
  expect(next).toHaveBeenCalledTimes(5);
  expect(response.status).toHaveBeenCalledExactlyOnceWith(503);
});
it('retains independent restore and backup recovery holds until both are cleared', async () => {
  setBackupRecoveryRequired(true);
  setRestoreRecoveryRequired(true);
  let admitted = false;
  const waiting = waitForBackupMutation().then((release) => {
    admitted = true;
    return release;
  });
  setBackupRecoveryRequired(false);
  await Promise.resolve();
  expect(backupMaintenanceActive()).toBe(true);
  expect(admitted).toBe(false);
  setRestoreRecoveryRequired(false);
  const release = await waiting;
  expect(admitted).toBe(true);
  release();
});
it('keeps fresh sign-in and progress available during restore recovery while blocking other mutations', () => {
  setRestoreRecoveryRequired(true);
  const response = Object.assign(new EventEmitter(), { setHeader: vi.fn(), status: vi.fn().mockReturnThis(), json: vi.fn() });
  const next = vi.fn();
  for (const [method, originalUrl] of [
    ['POST', '/api/auth/login'],
    ['POST', '/api/auth/verify-totp'],
    ['GET', '/api/user'],
    ['GET', '/api/system-backups/restores'],
    ['POST', '/api/apps'],
    ['POST', '/api/auth/change-password'],
  ])
    backupMaintenanceMiddleware({ method, originalUrl } as Request, response as unknown as Response, next);
  expect(next).toHaveBeenCalledTimes(4);
  expect(response.status).toHaveBeenCalledTimes(2);
});
it('closes admission, drains existing operations and releases exactly once', async () => {
  const first = enterBackupMutation();
  expect(first).not.toBeNull();
  const waiting = acquireBackupMaintenance(new AbortController().signal);
  const concurrent = enterBackupMutation();
  let release: (() => void) | undefined;
  try {
    expect(concurrent).toBeNull();
    first?.();
    first?.();
    release = await waiting;
    expect(backupMaintenanceActive()).toBe(true);
    expect(enterBackupMutation()).toBeNull();
    await expect(acquireBackupMaintenance(new AbortController().signal)).rejects.toThrow('Another full backup');
  } finally {
    concurrent?.();
    first?.();
    const unlock = release ?? (await waiting);
    unlock();
    unlock();
  }
  const next = enterBackupMutation();
  expect(next).not.toBeNull();
  next?.();
});
it('cancels a waiting snapshot without stranding the admission lock', async () => {
  const release = enterBackupMutation();
  const abort = new AbortController();
  const waiting = acquireBackupMaintenance(abort.signal);
  abort.abort();
  await expect(waiting).rejects.toThrow('cancelled');
  release?.();
  expect(backupMaintenanceActive()).toBe(false);
});
it('keeps writes and background operations blocked when app recovery is required', () => {
  setBackupRecoveryRequired(true);
  expect(enterBackupMutation()).toBeNull();
  setBackupRecoveryRequired(false);
  const release = enterBackupMutation();
  expect(release).not.toBeNull();
  release?.();
});
it('retains the recovery and health routes while returning a retryable response for other API requests', async () => {
  const release = await acquireBackupMaintenance(new AbortController().signal);
  try {
    const response = Object.assign(new EventEmitter(), { setHeader: vi.fn(), status: vi.fn().mockReturnThis(), json: vi.fn() });
    const next = vi.fn();
    backupMaintenanceMiddleware({ originalUrl: '/api/apps' } as Request, response as unknown as Response, next);
    expect(response.status).toHaveBeenCalledWith(503);
    expect(next).not.toHaveBeenCalled();
    backupMaintenanceMiddleware({ originalUrl: '/api/system-backups' } as Request, response as unknown as Response, next);
    backupMaintenanceMiddleware({ originalUrl: '/api/health' } as Request, response as unknown as Response, next);
    expect(next).toHaveBeenCalledTimes(2);
  } finally {
    release();
  }
});
it('admits only fresh sign-in and recovery while a restore holds the mutation lease', async () => {
  const release = await acquireBackupMaintenance(new AbortController().signal);
  setRestoreRecoveryRequired(true);
  try {
    const response = Object.assign(new EventEmitter(), { setHeader: vi.fn(), status: vi.fn().mockReturnThis(), json: vi.fn() });
    const next = vi.fn();
    for (const originalUrl of [
      '/api/auth/login',
      '/api/auth/verify-totp',
      '/api/auth/passkeys/login/options',
      '/api/auth/passkeys/login/verify',
      '/api/system-backups/restores/abc/recover',
    ])
      backupMaintenanceMiddleware({ method: 'POST', originalUrl } as Request, response as unknown as Response, next);
    expect(next).toHaveBeenCalledTimes(5);
    for (const originalUrl of ['/api/auth/register', '/api/auth/change-password', '/api/settings', '/api/apps'])
      backupMaintenanceMiddleware({ method: 'POST', originalUrl } as Request, response as unknown as Response, next);
    expect(next).toHaveBeenCalledTimes(5);
    expect(response.status).toHaveBeenCalledTimes(4);
    expect(backupMaintenanceActive()).toBe(true);
  } finally {
    setRestoreRecoveryRequired(false);
    release();
  }
});
it('waits for a disconnected handler to finish before taking a snapshot', async () => {
  const request = { originalUrl: '/api/apps', method: 'POST' } as Request;
  const response = Object.assign(new EventEmitter(), { setHeader: vi.fn() });
  backupMaintenanceMiddleware(request, response as unknown as Response, () => undefined);
  const handler = new Subject<void>();
  const context = { switchToHttp: () => ({ getRequest: () => request }) } as unknown as ExecutionContext;
  const subscription = new BackupMaintenanceInterceptor().intercept(context, { handle: () => handler }).subscribe();
  let acquired = false;
  const waiting = acquireBackupMaintenance(new AbortController().signal).then((release) => {
    acquired = true;
    return release;
  });
  response.emit('close');
  await Promise.resolve();
  expect(acquired).toBe(false);
  handler.complete();
  const release = await waiting;
  expect(acquired).toBe(true);
  release();
  subscription.unsubscribe();
});
it('allows sign-in and read-only recovery UI while uncertain app recovery blocks changes', () => {
  setBackupRecoveryRequired(true);
  const response = Object.assign(new EventEmitter(), { setHeader: vi.fn(), status: vi.fn().mockReturnThis(), json: vi.fn() });
  const next = vi.fn();
  for (const [method, originalUrl] of [
    ['POST', '/api/auth/login'],
    ['GET', '/api/user'],
    ['POST', '/api/apps'],
  ])
    backupMaintenanceMiddleware({ method, originalUrl } as Request, response as unknown as Response, next);
  expect(next).toHaveBeenCalledTimes(2);
  expect(response.status).toHaveBeenCalledWith(503);
});
it('refuses controller execution when a request disconnected during authentication', async () => {
  const request = { originalUrl: '/api/apps', method: 'POST' } as Request;
  const response = Object.assign(new EventEmitter(), { setHeader: vi.fn() });
  backupMaintenanceMiddleware(request, response as unknown as Response, () => undefined);
  response.emit('close');
  const release = await acquireBackupMaintenance(new AbortController().signal);
  const handle = vi.fn(() => new Subject<void>());
  const context = { switchToHttp: () => ({ getRequest: () => request }) } as unknown as ExecutionContext;
  try {
    expect(() => new BackupMaintenanceInterceptor().intercept(context, { handle })).toThrow('disconnected');
    expect(handle).not.toHaveBeenCalled();
  } finally {
    release();
  }
});

it('does not wait for read-only browser event streams while still draining mutations', async () => {
  const streams = new Subject<void>();
  const subscriptions = [];
  for (const pathname of ['/api/sse/app', '/api/sse/app-logs?appUrn=sample:catalogue', '/api/sse/runtipi-logs/']) {
    const request = { originalUrl: pathname, method: 'GET' } as Request;
    const response = Object.assign(new EventEmitter(), { setHeader: vi.fn() });
    const next = vi.fn();
    backupMaintenanceMiddleware(request, response as unknown as Response, next);
    expect(next).toHaveBeenCalledOnce();
    const context = { switchToHttp: () => ({ getRequest: () => request }) } as unknown as ExecutionContext;
    subscriptions.push(new BackupMaintenanceInterceptor().intercept(context, { handle: () => streams }).subscribe());
  }
  const mutation = enterBackupMutation();
  let acquired = false;
  const waiting = acquireBackupMaintenance(new AbortController().signal).then((release) => {
    acquired = true;
    return release;
  });
  await Promise.resolve();
  expect(acquired).toBe(false);
  mutation?.();
  const release = await waiting;
  expect(acquired).toBe(true);
  expect(enterBackupMutation()).toBeNull();
  release();
  streams.complete();
  for (const subscription of subscriptions) subscription.unsubscribe();
});
it('drains a real mutation while an authenticated monitor request is still sampling', async () => {
  const active = enterBackupMutation();
  if (!active) throw new Error('Missing mutation admission');
  const response = Object.assign(new EventEmitter(), { setHeader: vi.fn(), status: vi.fn().mockReturnThis(), json: vi.fn() });
  const monitor = (method: string, originalUrl: string) => {
    const request = { method, originalUrl } as Request;
    const next = vi.fn();
    backupMaintenanceMiddleware(request, response as unknown as Response, next);
    return { next, request };
  };
  const telemetry = monitor('GET', '/api/system/telemetry');
  expect(telemetry.next).toHaveBeenCalledOnce();
  const sample = new Subject<void>();
  const context = { switchToHttp: () => ({ getRequest: () => telemetry.request }) } as unknown as ExecutionContext;
  const subscription = new BackupMaintenanceInterceptor().intercept(context, { handle: () => sample }).subscribe();
  const waiting = acquireBackupMaintenance(AbortSignal.timeout(1000));
  try {
    expect(monitor('GET', '/api/system/containers?view=health').next).toHaveBeenCalledOnce();
    expect(monitor('GET', '/api/system/platform-access').next).toHaveBeenCalledOnce();
    expect(monitor('GET', '/api/system/platform-access/apps').next).toHaveBeenCalledOnce();
    expect(monitor('POST', '/api/system/platform-access/apps').next).not.toHaveBeenCalled();
    expect(monitor('POST', '/api/system/containers').next).not.toHaveBeenCalled();
    expect(monitor('GET', '/api/system/containers/modify').next).not.toHaveBeenCalled();
    expect(backupMaintenanceLeaseHeld()).toBe(false);
  } finally {
    active();
  }
  const release = await waiting;
  try {
    expect(backupMaintenanceLeaseHeld()).toBe(true);
    expect(subscription.closed).toBe(false);
    expect(monitor('GET', '/api/system/telemetry').next).not.toHaveBeenCalled();
    expect(monitor('GET', '/api/system/platform-access/apps').next).not.toHaveBeenCalled();
  } finally {
    release();
    subscription.unsubscribe();
  }
});

it('records the registered handler when a drain times out without logging request data', async () => {
  const request = {
    method: 'POST',
    originalUrl: '/api/apps/unpublished-app?token=fixture-secret',
    route: { path: '/api/apps/:urn' },
  } as Request;
  const response = Object.assign(new EventEmitter(), { setHeader: vi.fn() });
  backupMaintenanceMiddleware(request, response as unknown as Response, vi.fn());
  const handler = new Subject<void>();
  const context = { switchToHttp: () => ({ getRequest: () => request }) } as unknown as ExecutionContext;
  const subscription = new BackupMaintenanceInterceptor().intercept(context, { handle: () => handler }).subscribe();
  const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
  vi.useFakeTimers();
  try {
    const failed = expect(acquireBackupMaintenance(new AbortController().signal)).rejects.toThrow('Wait for current operations');
    await vi.advanceTimersByTimeAsync(30_000);
    await failed;
    expect(warn).toHaveBeenCalledExactlyOnceWith('Maintenance admission timed out. Active operations (1) include POST /api/apps/:urn.');
  } finally {
    vi.useRealTimers();
    warn.mockRestore();
    subscription.unsubscribe();
  }
});

it('keeps unknown event routes and mutation methods blocked during a snapshot', async () => {
  const release = await acquireBackupMaintenance(new AbortController().signal);
  try {
    for (const [method, originalUrl] of [
      ['POST', '/api/sse/app'],
      ['GET', '/api/sse/app/modify'],
    ]) {
      const response = Object.assign(new EventEmitter(), { setHeader: vi.fn(), status: vi.fn().mockReturnThis(), json: vi.fn() });
      const next = vi.fn();
      backupMaintenanceMiddleware({ method, originalUrl } as Request, response as unknown as Response, next);
      expect(next).not.toHaveBeenCalled();
      expect(response.status).toHaveBeenCalledWith(503);
    }
  } finally {
    release();
  }
});

it('drains an admitted continuation while refusing new, forged and released admissions', async () => {
  const parent = enterBackupMutation();
  if (!parent) throw new Error('Missing parent admission');
  const abort = new AbortController();
  const waiting = acquireBackupMaintenance(abort.signal);
  let lock: (() => void) | undefined;
  let child: (() => void) | null = null;
  let acquired = false;
  void waiting.then(
    () => {
      acquired = true;
    },
    () => {},
  );
  try {
    expect(enterBackupMutation()).toBeNull();
    expect(borrowBackupMutation(() => {})).toBeNull();
    child = borrowBackupMutation(parent);
    expect(child).not.toBeNull();
    parent();
    expect(borrowBackupMutation(parent)).toBeNull();
    await Promise.resolve();
    expect(acquired).toBe(false);
    child?.();
    child?.();
    lock = await waiting;
    expect(acquired).toBe(true);
    expect(enterBackupMutation()).toBeNull();
    expect(child && borrowBackupMutation(child)).toBeNull();
  } finally {
    parent();
    child?.();
    abort.abort();
    (lock ?? (await waiting.catch(() => undefined)))?.();
  }
});

it('does not lend an existing admission across a recovery hold', () => {
  const parent = enterBackupMutation();
  if (!parent) throw new Error('Missing parent admission');
  try {
    setRestoreRecoveryRequired(true);
    expect(borrowBackupMutation(parent)).toBeNull();
    setRestoreRecoveryRequired(false);
    setCorePreparationRecoveryRequired(true);
    expect(borrowBackupMutation(parent)).toBeNull();
  } finally {
    parent();
    setRestoreRecoveryRequired(false);
    setCorePreparationRecoveryRequired(false);
  }
});

it('wakes a queued mutation when a pending maintenance request is cancelled', async () => {
  const parent = enterBackupMutation();
  if (!parent) throw new Error('Missing parent admission');
  const abort = new AbortController();
  const maintenance = acquireBackupMaintenance(abort.signal);
  let admitted = false;
  const waiting = waitForBackupMutation().then((release) => {
    admitted = true;
    return release;
  });
  try {
    await Promise.resolve();
    expect(admitted).toBe(false);
    abort.abort();
    await expect(maintenance).rejects.toThrow('cancelled');
    const release = await waiting;
    expect(admitted).toBe(true);
    release();
  } finally {
    parent();
    abort.abort();
    await maintenance.catch(() => {});
    (await waiting)();
  }
});

it('keeps Sentinel authentication and control reachable during the drain without admitting settings mutations', async () => {
  const release = await acquireBackupMaintenance(new AbortController().signal);
  try {
    const response = Object.assign(new EventEmitter(), { setHeader: vi.fn(), status: vi.fn().mockReturnThis(), json: vi.fn() });
    const next = vi.fn();
    for (const [method, path] of [
      ['GET', 'unlock'],
      ['POST', 'unlock'],
      ['POST', 'lock'],
      ['POST', 'session'],
      ['POST', 'control'],
      ['POST', 'settings'],
    ])
      backupMaintenanceMiddleware({ method, originalUrl: `/api/system-reset/${path}` } as Request, response as unknown as Response, next);
    backupMaintenanceMiddleware({ method: 'GET', originalUrl: '/api/host-updates/status' } as Request, response as unknown as Response, next);
    expect(next).toHaveBeenCalledTimes(6);
    expect(response.status).toHaveBeenCalledExactlyOnceWith(503);
  } finally {
    release();
  }
});
