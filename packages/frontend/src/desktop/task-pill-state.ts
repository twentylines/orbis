import type { TaskRecord } from '@runtipi/common/schemas';
import type { DesktopActivity } from './desktop-activity-state';
import { taskLabels } from './tasks';

export type TaskPill = { label: string; tone: 'running' | 'done' | 'failed'; percentage?: number };

const finished: Record<TaskRecord['action'], string> = {
  start: 'started',
  stop: 'stopped',
  install: 'installed',
  uninstall: 'uninstalled',
  reset: 'reset',
  restart: 'restarted',
  generate_env: 'configured',
  backup: 'backed up',
  restore: 'restored',
  update: 'updated',
};

export function runningTaskPill(groups: readonly DesktopActivity[]): TaskPill | null {
  const items = groups.flatMap((group) => group.items);
  const [item] = items;
  const [group] = groups;
  if (!item || !group) return null;
  if (items.length > 1) return { label: `${items.length} tasks running`, tone: 'running' };
  const label = item.state === 'checking' ? `${item.title} ${item.detail}` : item.title;
  return { label, tone: 'running', percentage: group.percentage };
}

export const taskResult = (task: TaskRecord, name: string) =>
  task.status === 'failed' ? `${name} ${taskLabels[task.action].toLowerCase()} failed` : `${name} ${finished[task.action]}`;

// Only a recorded result is announced. Work that merely disappears says nothing.
export function finishedTaskPill(tasks: readonly TaskRecord[], names: ReadonlyMap<string, string>): TaskPill | null {
  const results = tasks.filter((task) => names.has(task.id) && (task.status === 'succeeded' || task.status === 'failed'));
  const [task] = results;
  if (!task || results.length < names.size) return null;
  const failures = results.filter((task) => task.status === 'failed');
  if (results.length > 1)
    return failures.length
      ? { label: failures.length === 1 ? '1 task failed' : `${failures.length} tasks failed`, tone: 'failed' }
      : { label: `${results.length} tasks finished`, tone: 'done' };
  return { label: taskResult(task, names.get(task.id) ?? ''), tone: failures.length ? 'failed' : 'done' };
}

export const taskPillInset = 12;
export const taskPillGap = 8;
const icon = 20;
const smallestLabel = 72;

export function taskPillWidths(label: number, closed: number, available: number) {
  const chrome = icon + taskPillGap + taskPillInset * 2;
  const room = Math.min(260, available - chrome);
  // Without room for a readable label the moving ring speaks for the task.
  if (room < Math.min(label, smallestLabel)) return { label: 0, open: closed };
  const text = Math.min(label, room);
  return { label: text, open: Math.max(closed, text + chrome) };
}
