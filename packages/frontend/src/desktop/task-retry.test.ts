import { expect, test } from 'bun:test';
import type { TaskRecord } from '@runtipi/common/schemas/task-history';
import type { AppDetails, AppInfo, AppMetadata } from '@/types/app.types';
import { canTryAgain, isLatestFailure } from './task-retry';

let count = 0;
function task(minute: number, value: Partial<TaskRecord> = {}): TaskRecord {
  const at = `2026-12-25T10:${String(minute).padStart(2, '0')}:00.000Z`;
  return {
    id: `00000000-0000-4000-8000-${String(++count).padStart(12, '0')}`,
    appUrn: 'photos:main' as TaskRecord['appUrn'],
    action: 'start',
    status: 'failed',
    createdAt: at,
    updatedAt: at,
    startedAt: at,
    finishedAt: at,
    ...value,
  };
}

test('only the latest failure of an action can be tried again', () => {
  const first = task(1);
  const second = task(2);
  expect(isLatestFailure(first, [first, second])).toBe(false);
  expect(isLatestFailure(second, [first, second])).toBe(true);
  expect(isLatestFailure(first, [first, task(3, { action: 'stop', status: 'succeeded' })])).toBe(false);
  expect(isLatestFailure(first, [first, task(3, { action: 'backup' })])).toBe(true);
  const remote = task(4, { server: { id: 'attic', name: 'Attic', pairing: 'p' } });
  expect(isLatestFailure(remote, [remote])).toBe(false);
  expect(isLatestFailure(first, [first, task(3, { appUrn: 'music:main' as TaskRecord['appUrn'] })])).toBe(true);
});

test('unfinished, unknown and foreign operations are never offered again', () => {
  for (const value of [
    { status: 'running' as const },
    { status: 'unconfirmed' as const },
    { status: 'succeeded' as const },
    { action: 'restore' as const },
    { action: 'reset' as const },
    { status: 'interrupted' as const, action: 'update' as const },
    { appUrn: 'docker-abc:external' as TaskRecord['appUrn'], action: 'uninstall' as const },
  ]) {
    const record = task(1, value);
    expect(isLatestFailure(record, [record])).toBe(false);
  }
  const waiting = task(1, { status: 'interrupted', action: 'update', startedAt: null });
  expect(isLatestFailure(waiting, [waiting])).toBe(true);
});

test('the present state of the app decides', () => {
  const state = (status?: string, version = 1, latestVersion = 2, ignoredVersion: number | null = null) => ({
    app: status ? ({ status, version, ignoredVersion } as AppDetails) : null,
    info: { available: true } as AppInfo,
    metadata: { latestVersion } as AppMetadata,
  });
  expect(canTryAgain('start', state('stopped'))).toBe(true);
  expect(canTryAgain('start', state('running'))).toBe(false);
  expect(canTryAgain('stop', state('running'))).toBe(true);
  expect(canTryAgain('stop', state('stopped'))).toBe(false);
  expect(canTryAgain('update', state('running'))).toBe(true);
  expect(canTryAgain('update', state('running', 2))).toBe(false);
  expect(canTryAgain('update', state('running', 1, 3, 3))).toBe(false);
  expect(canTryAgain('update', state('running', 1, 3, 2))).toBe(true);
  expect(canTryAgain('install', state('running'))).toBe(false);
  for (const action of ['restart', 'backup', 'uninstall'] as const) {
    expect(canTryAgain(action, state('stopped'))).toBe(true);
    expect(canTryAgain(action, state('installing'))).toBe(false);
    expect(canTryAgain(action, state())).toBe(false);
  }
});
