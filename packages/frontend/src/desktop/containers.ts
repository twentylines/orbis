import { readJson } from '@/lib/dashboard-json';
import type { ContainerTelemetry } from '@runtipi/common/schemas';
import { useQuery } from '@tanstack/react-query';
import { useWindowVisible } from './window-visibility';
import { pairedHomeSchedule } from './telemetry';
import { useServerPath } from './cluster-data';

export const containerTelemetryKey = ['container-telemetry'] as const;
export const useContainerTelemetry = <T = ContainerTelemetry>(
  view: 'health' | 'metrics' | 'home' = 'metrics',
  enabled = true,
  select?: (data: ContainerTelemetry) => T,
) => {
  const visible = useWindowVisible();
  const path = useServerPath()(view === 'health' ? '/api/system/containers?view=health' : '/api/system/containers');
  return useQuery<ContainerTelemetry, Error, T>({
    select,
    enabled: visible && enabled,
    queryKey: [...containerTelemetryKey, path],
    queryFn: ({ signal }) => readJson(path, signal, 'Docker telemetry is unavailable'),
    ...(view === 'home' && path.startsWith('/api/cluster/') ? pairedHomeSchedule : { refetchInterval: 5000, staleTime: 4000 }),
    refetchIntervalInBackground: false,
  });
};
