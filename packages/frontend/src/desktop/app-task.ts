import { taskIsActive, taskProgressLabel } from '@runtipi/common/schemas/task-labels';
import type { TaskAction, TaskRecord } from '@runtipi/common/schemas/task-history';

/** What Orbis does with each app now, by its address. The latest counts when several wait. */
export function workingApps(tasks: readonly TaskRecord[] = []): Map<string, TaskRecord> {
  const found = new Map<string, TaskRecord>();
  for (const task of tasks) {
    const before = found.get(task.appUrn);
    if (taskIsActive(task) && !task.server && (!before || (before.status === 'queued' && task.status !== 'queued'))) found.set(task.appUrn, task);
  }
  return found;
}

/** What a menu, a list and the page of an app say about it. */
export const workOf = (task: TaskRecord | undefined) =>
  task ? { busy: true, step: taskStep(task), ...(task.percent !== undefined && { percent: task.percent }) } : undefined;
/** While it is in one of these, its page shows how the operation goes on. */
export const workingStates: readonly string[] = ['installing', 'updating', 'uninstalling', 'backing_up', 'restoring'];

const plain: Partial<Record<TaskAction, string>> = {
  install: 'Installing application',
  update: 'Updating application',
  uninstall: 'Removing application',
  backup: 'Saving backup',
  restore: 'Restoring backup',
  start: 'Starting application',
  stop: 'Stopping application',
  restart: 'Restarting application',
  reset: 'Resetting application',
};
/** One short line about what happens now. */
export const taskStep = (task: TaskRecord) =>
  task.status === 'queued' ? 'Waiting to start' : (taskProgressLabel(task) ?? plain[task.action] ?? 'In progress');
