import type { TaskRecord } from '@runtipi/common/schemas';
import { MEMORY_LANE } from '@/modules/memory-lane/memory-lane-name';
import type { BackupRun } from './backup-activity';
import type { DesktopActivity } from './desktop-activity-state';
import type { Words } from './bar-context';
import { taskLabels } from './tasks';

export type TaskPill = {
  label: string /** The part of the label that names the app. */;
  name?: string;
  tone: 'running' | 'done' | 'failed';
  percentage?: number;
};

export const finished: Record<TaskRecord['action'], string> = {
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
  return { label, name: label.includes(group.detail) ? group.detail : undefined, tone: 'running', percentage: group.percentage };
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
  const name = names.get(task.id) ?? '';
  return { label: taskResult(task, name), name, tone: failures.length ? 'failed' : 'done' };
}

/** How the backup that was followed ended. One that was stopped says nothing. */
export function finishedBackupPill(backup: BackupRun | null, id: string | undefined): TaskPill | null {
  if (!id || backup?.id !== id || !['succeeded', 'failed'].includes(backup.status)) return null;
  const failed = backup.status === 'failed';
  return { label: `${MEMORY_LANE} ${failed ? 'backup failed' : 'saved'}`, name: MEMORY_LANE, tone: failed ? 'failed' : 'done' };
}

export function pillWords({ label, name }: TaskPill): Words {
  if (!name) return [{ text: label }];
  const at = label.indexOf(name);
  return [{ text: label.slice(0, at).trim(), quiet: true }, { text: name }, { text: label.slice(at + name.length).trim(), quiet: true }].filter(
    ({ text }) => text,
  );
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
