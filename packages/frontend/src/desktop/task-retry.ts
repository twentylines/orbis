import type { TaskAction, TaskRecord } from '@runtipi/common/schemas/task-history';
import type { AppDetails, AppInfo, AppMetadata } from '@/types/app.types';
import { catalogueInstallAllowed } from '@/modules/app/helpers/catalogue-compatibility';

const power = new Set<TaskAction>(['start', 'stop', 'restart']);
const retryable = new Set<TaskAction>([...power, 'install', 'update', 'backup', 'uninstall']);

/** The latest attempt only. What happened to the app since then can have made it pointless. */
export function isLatestFailure(task: TaskRecord, tasks: TaskRecord[]) {
  // An update or a backup that was cut off in the middle ends as failed once Orbis or a choice has settled it.
  const settled = task.status === 'failed' || (task.status === 'interrupted' && (!task.startedAt || !['update', 'backup'].includes(task.action)));
  if (task.server || !settled || !retryable.has(task.action) || task.appUrn.endsWith(':external')) return false;
  return !tasks.some(
    (other) =>
      other.id !== task.id &&
      other.appUrn === task.appUrn &&
      Date.parse(other.createdAt) >= Date.parse(task.createdAt) &&
      (other.action === task.action || other.action === 'install' || (power.has(task.action) && power.has(other.action))),
  );
}

export function canTryAgain(action: TaskAction, { app, info, metadata }: { app?: AppDetails | null; info: AppInfo; metadata: AppMetadata }) {
  const status = app?.status ?? 'missing';
  const settled = status === 'running' || status === 'stopped';
  switch (action) {
    case 'install':
      return status === 'missing' && catalogueInstallAllowed(info);
    case 'start':
      return status === 'stopped';
    case 'stop':
      return status === 'running';
    case 'update':
      return settled && Number(app?.version ?? 0) < Number(metadata.latestVersion || 0) && app?.ignoredVersion !== metadata.latestVersion;
    case 'restart':
    case 'backup':
    case 'uninstall':
      return settled;
    default:
      return false;
  }
}
