import type { TaskRecord } from './task-history.js';

export const taskLabels: Record<TaskRecord['action'], string> = {
  start: 'Start',
  stop: 'Stop',
  install: 'Install',
  uninstall: 'Uninstall',
  reset: 'Reset',
  restart: 'Restart',
  generate_env: 'Configure',
  backup: 'Backup',
  restore: 'Restore',
  update: 'Update',
};
export const taskStates: Record<TaskRecord['status'], string> = {
  queued: 'Queued',
  running: 'In progress',
  cancelling: 'Cancelling',
  cancelled: 'Cancelled',
  succeeded: 'Completed',
  failed: 'Failed',
  interrupted: 'Interrupted',
  unconfirmed: 'Awaiting confirmation',
};
export const taskIsActive = (task: TaskRecord) => task.status === 'queued' || task.status === 'running' || task.status === 'cancelling';
