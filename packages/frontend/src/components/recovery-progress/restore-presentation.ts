import { travelled } from '@/modules/memory-lane/journey';
import type { RestoreJob } from '@/modules/system-backups/contracts';

const stages: Record<string, string> = {
  prepare: 'Preparing the restore',
  open: 'Opening the backup',
  stop: 'Stopping apps',
  replace: 'Restoring server',
  start: 'Restarting server',
  check: 'Checking your server',
  recovering: 'Restoring previous state',
};

export function restorePresentation(job: RestoreJob, reconnecting: boolean) {
  const active = !reconnecting && job.status === 'running';
  if (reconnecting) return { title: 'Reconnecting', status: 'Connecting to your server', detail: undefined, progress: undefined, active };
  if (job.status === 'succeeded') return { title: 'Restore complete', status: 'Your server is ready', detail: undefined, progress: 100, active };
  if (job.status === 'rolled-back')
    return { title: 'Previous state restored', status: 'Your previous state has been restored', detail: job.message, progress: 100, active };
  const progress = job.percent === null ? undefined : Math.min(99, Math.floor(travelled({ ...job, step: job.stage }) * 100));
  return { title: 'Restoring', status: stages[job.stage] ?? 'Restoring your server', detail: undefined, progress, active };
}

export function measuredPercent(completed: number, total: number | null): number | undefined {
  if (!Number.isSafeInteger(completed) || completed < 0 || total === null || !Number.isSafeInteger(total) || total <= 0 || completed > total)
    return undefined;
  return Math.min(99, Math.floor((completed / total) * 100));
}
