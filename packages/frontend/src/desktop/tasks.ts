import { readJson } from '@/lib/dashboard-json';
import { taskIsActive, taskLabels, taskStates } from '@runtipi/common/schemas/task-labels';
import { isTaskHistory } from './tasks-validators';
import { useQuery } from '@tanstack/react-query';
import { useWindowVisible } from './window-visibility';
import { useConnectionStore } from '@/stores/connection-store';

export { taskIsActive, taskLabels, taskStates };
export const useTasks = (enabled = true) => {
  const visible = useWindowVisible();
  const sseConnected = useConnectionStore((state) => state.status === 'connected');
  return useQuery({
    enabled: visible && enabled,
    queryKey: ['tasks'],
    queryFn: async ({ signal }) => {
      const parsed = await readJson('/api/tasks', signal, 'Task history is unavailable', 'no-store');
      if (!isTaskHistory(parsed)) throw new Error('Task history returned an invalid response');
      return parsed;
    },
    refetchInterval: sseConnected ? 30_000 : 5000,
    staleTime: 4000,
    refetchIntervalInBackground: false,
  });
};
