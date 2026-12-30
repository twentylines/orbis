import { queryOptions, useQuery } from '@tanstack/react-query';
import { useAppContext } from '@/context/app-context';
import { readJson } from '@/lib/dashboard-json';

/** What Memory Lane is saving now, or saved last. */
export type BackupRun = { id: string; status: 'running' | 'succeeded' | 'failed' | 'cancelled'; percent: number | null };

export const backupRunQuery = queryOptions({
  queryKey: ['history', 'run'] as const,
  queryFn: ({ signal }) => readJson<{ run: BackupRun | null }>('/api/system-backups/history/run', signal, 'The backup could not be read.'),
  // A schedule and other people start one too.
  refetchInterval: ({ state }) => (state.data?.run?.status === 'running' ? 1500 : 15_000),
  refetchIntervalInBackground: false,
  retry: false,
});

export function useBackupRun(): BackupRun | null {
  const { user } = useAppContext();
  return useQuery({ ...backupRunQuery, enabled: user.operator === true }).data?.run ?? null;
}
