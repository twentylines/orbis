import { dashboardFetch } from '@/lib/dashboard-session-transport';
import type { ContainerTelemetry } from '@runtipi/common/schemas';
import { useQuery } from '@tanstack/react-query';
import { useWindowVisible } from './window-visibility';
import { useServerPath } from './cluster-data';

export const containerTelemetryKey = ['container-telemetry'] as const;
export const useContainerTelemetry = <T = ContainerTelemetry>(
  view: 'health' | 'metrics' = 'metrics',
  enabled = true,
  select?: (data: ContainerTelemetry) => T,
) => {
  const visible = useWindowVisible();
  const path = useServerPath()(view === 'health' ? '/api/system/containers?view=health' : '/api/system/containers');
  return useQuery<ContainerTelemetry, Error, T>({
    select,
    enabled: visible && enabled,
    queryKey: [...containerTelemetryKey, path],
    queryFn: async ({ signal }) => {
      const response = await dashboardFetch(path, { credentials: 'include', signal });
      if (!response.ok) throw new Error('Docker telemetry is unavailable');
      return response.json();
    },
    refetchInterval: 5000,
    staleTime: 4000,
    refetchIntervalInBackground: false,
  });
};
