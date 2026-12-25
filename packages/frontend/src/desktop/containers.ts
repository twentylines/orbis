import { useContext } from 'react';
import { ClusterContext } from './cluster-context';
import { readJson } from '@/lib/dashboard-json';
import type { ContainerTelemetry } from '@runtipi/common/schemas';
import { useQuery } from '@tanstack/react-query';
import { useWindowVisible } from './window-visibility';
import { pairedHomeSchedule } from './telemetry';
import { pairedContainersKey, useServerPath } from './cluster-data';

export const containerTelemetryKey = ['container-telemetry'] as const;
export const useContainerTelemetry = <T = ContainerTelemetry>(
  view: 'health' | 'metrics' | 'home' = 'metrics',
  enabled = true,
  select?: (data: ContainerTelemetry) => T,
) => {
  const visible = useWindowVisible();
  const server = useContext(ClusterContext)?.selectedServer;
  const remote = server && !server.local && view !== 'health';
  const path = useServerPath()(view === 'health' ? '/api/system/containers?view=health' : '/api/system/containers');
  return useQuery<ContainerTelemetry, Error, T>({
    select,
    enabled: visible && enabled,
    queryKey: remote ? pairedContainersKey(server) : [...containerTelemetryKey, path],
    queryFn: ({ signal }) => readJson(path, signal, 'Docker telemetry is unavailable'),
    ...(view === 'home' && remote ? pairedHomeSchedule : { refetchInterval: 5000, staleTime: 4000 }),
    refetchIntervalInBackground: false,
  });
};
