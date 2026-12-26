import type { HostTelemetry } from '@runtipi/common/schemas';
import { useQuery } from '@tanstack/react-query';
import { useServerPath } from '@/desktop/cluster-data';
import { pairedHomeSchedule, readingSchedule } from '@/desktop/telemetry';
import { useWindowVisible } from '@/desktop/window-visibility';
import { readJson } from '@/lib/dashboard-json';
import { useConnectionStore } from '@/stores/connection-store';

export function useHostReadings(active = true, home = false) {
  const visible = useWindowVisible();
  const streamFresh = useConnectionStore((state) => state.hostTelemetryFresh);
  const path = useServerPath()('/api/system/host-telemetry');
  const isLocal = path === '/api/system/host-telemetry';
  return useQuery<HostTelemetry>({
    queryKey: ['host-telemetry', path],
    queryFn: ({ signal }) => readJson(path, signal, 'Unable to read host devices'),
    enabled: visible && active,
    ...readingSchedule(isLocal && streamFresh),
    ...(home && !isLocal ? pairedHomeSchedule : {}),
  });
}
