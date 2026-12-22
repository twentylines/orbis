import { dashboardFetch } from '@/lib/dashboard-session-transport';
import { taskHistorySchema, type TaskRecord } from '@runtipi/common/schemas/task-history';
import { type } from 'arktype';
import { useQuery } from '@tanstack/react-query';
import { useWindowVisible } from './window-visibility';
import { useConnectionStore } from '@/stores/connection-store';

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
export const useTasks = (enabled = true) => {
  const visible = useWindowVisible();
  const sseConnected = useConnectionStore((state) => state.status === 'connected');
  return useQuery({
    enabled: visible && enabled,
    queryKey: ['tasks'],
    queryFn: async ({ signal }) => {
      const response = await dashboardFetch('/api/tasks', { credentials: 'include', cache: 'no-store', signal });
      if (!response.ok) throw new Error('Task history is unavailable');
      const parsed = taskHistorySchema(await response.json());
      if (parsed instanceof type.errors) throw new Error('Task history returned an invalid response');
      return parsed;
    },
    refetchInterval: sseConnected ? 30_000 : 5000,
    staleTime: 4000,
    refetchIntervalInBackground: false,
  });
};
