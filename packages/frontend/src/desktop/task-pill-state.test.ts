import { describe, expect, test } from 'bun:test';
import type { TaskRecord } from '@runtipi/common/schemas';
import type { DesktopActivity } from './desktop-activity-state';
import { finishedBackupPill, finishedTaskPill, pillWords, runningTaskPill, taskPillWidths } from './task-pill-state';

const task = (id: string, status: string, action = 'update') => ({ id, status, action, appUrn: 'jellyfin:store' }) as unknown as TaskRecord;
const group = (titles: string[], percentage?: number) =>
  ({
    kind: 'app',
    title: 'Updating',
    detail: titles[0]?.replace('Updating ', ''),
    percentage,
    items: titles.map((title) => ({ kind: 'app', title, detail: '', state: 'running', appUrn: 'jellyfin:store' })),
  }) as unknown as DesktopActivity;

describe('running task label', () => {
  test('stays closed without work', () => expect(runningTaskPill([])).toBeNull());
  test('names a single task and carries its progress', () =>
    expect(runningTaskPill([group(['Updating Jellyfin'], 40)])).toEqual({
      label: 'Updating Jellyfin',
      name: 'Jellyfin',
      tone: 'running',
      percentage: 40,
      to: '/apps/store/jellyfin',
    }));
  test('counts several tasks', () => expect(runningTaskPill([group(['A', 'B']), group(['C'])])?.label).toBe('3 tasks running'));
});

describe('where a task leads', () => {
  const to = (item: object) =>
    runningTaskPill([
      { kind: 'app', title: 'A', detail: 'B', items: [{ title: 'A', detail: '', state: 'running', ...item }] } as unknown as DesktopActivity,
    ])?.to;
  test('opens the app, or what works on the server', () => {
    expect(to({ kind: 'app', appUrn: 'notes:_user' })).toBe('/apps/notes');
    expect(to({ kind: 'packages' })).toBe('/updates');
    expect(to({ kind: 'backup' })).toBe('/settings?tab=backups#setting-memory-lane');
  });
  test('opens all tasks where there is no page', () => {
    expect(to({ kind: 'app', appUrn: 'media:external' })).toBe('/tasks');
    expect(to({ kind: 'app', appUrn: 'jellyfin:store', action: 'uninstall' })).toBe('/tasks');
    expect(runningTaskPill([group(['A', 'B'])])?.to).toBe('/tasks');
  });
});

describe('finished task label', () => {
  const names = new Map([['1', 'Jellyfin']]);
  test('announces success and failure', () => {
    expect(finishedTaskPill([task('1', 'succeeded')], names)).toEqual({
      label: 'Jellyfin updated',
      name: 'Jellyfin',
      tone: 'done',
      to: '/apps/store/jellyfin',
    });
    expect(finishedTaskPill([task('1', 'failed')], names)?.tone).toBe('failed');
  });
  test('says nothing until every followed task has a result', () => {
    expect(finishedTaskPill([task('1', 'running')], names)).toBeNull();
    expect(finishedTaskPill([], names)).toBeNull();
    expect(finishedTaskPill([task('1', 'succeeded')], new Map([...names, ['2', 'Immich']]))).toBeNull();
  });
  test('never hides a failure among successes', () => {
    const both = new Map([...names, ['2', 'Immich']]);
    expect(finishedTaskPill([task('1', 'succeeded'), task('2', 'failed')], both)).toEqual({ label: '1 task failed', tone: 'failed', to: '/tasks' });
    expect(finishedTaskPill([task('1', 'succeeded'), task('2', 'succeeded')], both)).toEqual({
      label: '2 tasks finished',
      tone: 'done',
      to: '/tasks',
    });
  });
});

test('the bar says the name louder than what happens to it', () => {
  expect(pillWords({ label: 'Updating Jellyfin', name: 'Jellyfin', tone: 'running' })).toEqual([
    { text: 'Updating', quiet: true },
    { text: 'Jellyfin' },
  ]);
  expect(pillWords({ label: 'Jellyfin update failed', name: 'Jellyfin', tone: 'failed' })).toEqual([
    { text: 'Jellyfin' },
    { text: 'update failed', quiet: true },
  ]);
  expect(pillWords({ label: '3 tasks running', tone: 'running' })).toEqual([{ text: '3 tasks running' }]);
});

describe('task button width', () => {
  test('fits its label with equal insets', () => expect(taskPillWidths(97, 40, 400)).toEqual({ label: 97, open: 149 }));
  test('shortens a long label to the free room', () => expect(taskPillWidths(300, 40, 192)).toEqual({ label: 140, open: 192 }));
  test('keeps the ring alone when no readable label fits', () => expect(taskPillWidths(97, 60, 110)).toEqual({ label: 0, open: 60 }));
  test('never narrows a wide phone cell', () => expect(taskPillWidths(20, 82, 300)).toEqual({ label: 20, open: 82 }));
});

test('a backup of Memory Lane says how it ended, unless it was stopped or is another one', () => {
  const run = { id: 'a', status: 'succeeded', percent: null } as const;
  expect(finishedBackupPill(run, 'a')).toEqual({
    label: 'Memory Lane saved',
    name: 'Memory Lane',
    tone: 'done',
    to: '/settings?tab=backups#setting-memory-lane',
  });
  expect(finishedBackupPill({ ...run, status: 'failed' }, 'a')?.tone).toBe('failed');
  expect(finishedBackupPill({ ...run, status: 'cancelled' }, 'a')).toBeNull();
  expect(finishedBackupPill(run, 'b')).toBeNull();
  expect(finishedBackupPill(run, undefined)).toBeNull();
});
