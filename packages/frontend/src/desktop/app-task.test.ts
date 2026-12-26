import type { TaskRecord } from '@runtipi/common/schemas/task-history';
import { expect, test } from 'bun:test';
import { taskStep, workingApps, workOf } from './app-task';

const task = (more: Partial<TaskRecord>) => ({ id: 'a', appUrn: 'cup:store', action: 'install', status: 'running', ...more }) as TaskRecord;

test('an app works while a task of this server does, the running one before the waiting ones', () => {
  const found = workingApps([
    task({ id: 'waits', status: 'queued' }),
    task({ id: 'runs' }),
    task({ appUrn: 'gone:store' as TaskRecord['appUrn'], status: 'succeeded' }),
    task({ appUrn: 'far:store' as TaskRecord['appUrn'], server: { id: 'b' } as TaskRecord['server'] }),
  ]);
  expect([...found].map(([urn, { id }]) => [urn, id])).toEqual([['cup:store', 'runs']]);
  expect(workingApps(undefined).size).toBe(0);
});

test('a row says the step, and the percentage only when the server knows it', () => {
  expect(workOf(undefined)).toBeUndefined();
  expect(workOf(task({ phase: 'pulling_images' }))).toEqual({ busy: true, step: 'Downloading images' });
  expect(workOf(task({ phase: 'pulling_images', percent: 0 }))).toEqual({ busy: true, step: 'Downloading images', percent: 0 });
  expect(taskStep(task({ status: 'queued' }))).toBe('Waiting to start');
  expect(taskStep(task({ action: 'uninstall' }))).toBe('Removing application');
});
