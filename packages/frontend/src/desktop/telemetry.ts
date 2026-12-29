import { heardFrom } from './server-power';
import { readJson } from '@/lib/dashboard-json';
import { useConnectionStore } from '@/stores/connection-store';
import { queryOptions, type QueryClient } from '@tanstack/react-query';

export type Telemetry = {
  sampledAt: string;
  cpu: {
    scope: 'host-proc' | 'runtime';
    model?: string | null;
    /** The cores of the chip, where Linux tells them apart from their threads. */
    cores?: number | null;
    totalPercent: number | null;
    perCorePercent: (number | null)[];
    uptimeSeconds: number | null;
    reportedClockGHz?: number | null;
  };
  memory: {
    scope: 'host-proc' | 'cgroup' | 'containers' | 'runtime' | 'unavailable';
    totalBytes: number | null;
    availableBytes: number | null;
    swapTotalBytes: number | null;
    swapFreeBytes: number | null;
  };
  networkStatus?: 'current' | 'stale' | 'refreshing' | 'unavailable';
  networkSampledAt?: string;
  filesystemStatus?: 'stale' | 'refreshing' | 'current' | 'unavailable';
  filesystems: {
    mount: string;
    filesystem: string;
    sizeBytes: number | null;
    usedBytes: number | null;
    availableBytes: number | null;
    scope: 'runtime';
  }[];
  network: {
    interface: string;
    rxBytesPerSecond: number | null;
    txBytesPerSecond: number | null;
    receivedBytes: number | null;
    transmittedBytes: number | null;
    scope: 'runtime';
  }[];
};

export const telemetryQueryKey = ['system-telemetry'] as const;
export const hostTelemetryQueryKey = ['host-telemetry', '/api/system/host-telemetry'] as const;
export const telemetryFreshMs = 2000;
const channels = { telemetry: telemetryQueryKey, hostTelemetry: hostTelemetryQueryKey };
type Channel = keyof typeof channels;

// A live app connection can still lose either reading independently.
export function createTelemetryReceiver(client: QueryClient) {
  const timers = new Map<Channel, ReturnType<typeof setTimeout>>();
  const receive = (channel: Channel, value: unknown) => {
    if (!value || typeof value !== 'object') return;
    if (channel === 'telemetry' && (!('sampledAt' in value) || typeof value.sampledAt !== 'string')) return;
    if (channel === 'hostTelemetry' && (!('available' in value) || typeof value.available !== 'boolean')) return;
    const queryKey = channels[channel];
    if (client.getQueryState(queryKey)?.fetchStatus === 'fetching') void client.cancelQueries({ queryKey, exact: true });
    client.setQueryData(queryKey, value);
    const fresh = channel === 'telemetry' ? 'telemetryFresh' : 'hostTelemetryFresh';
    if (!timers.has(channel)) useConnectionStore.setState({ [fresh]: true });
    clearTimeout(timers.get(channel));
    timers.set(
      channel,
      setTimeout(() => {
        timers.delete(channel);
        useConnectionStore.setState({ [fresh]: false });
      }, telemetryFreshMs),
    );
  };
  return {
    accept(payload: Partial<Record<Channel, unknown>>) {
      receive('telemetry', payload.telemetry);
      receive('hostTelemetry', payload.hostTelemetry);
    },
    reset() {
      for (const timer of timers.values()) clearTimeout(timer);
      timers.clear();
      useConnectionStore.setState({ telemetryFresh: false, hostTelemetryFresh: false });
    },
  };
}

export function readingSchedule(streamFresh: boolean, live = true) {
  return {
    staleTime: streamFresh ? telemetryFreshMs : 800,
    refetchInterval: streamFresh ? (false as const) : live ? 1000 : 30_000,
    refetchIntervalInBackground: false,
  };
}

/** For Home of a paired server. Every reading is a signed request, and that server refuses more than 512 in two minutes. */
export const pairedHomeSchedule = { staleTime: 9000, refetchInterval: 10_000 };

export function hostCpuPercent(cpu?: Telemetry['cpu']) {
  const value = cpu?.totalPercent;
  return cpu?.scope === 'host-proc' && typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 100 ? value : null;
}

export function telemetryOptions(visible: boolean, path = '/api/system/telemetry', serverId?: string | null, streamFresh = false, live = true) {
  const isLocal = path === '/api/system/telemetry';
  return queryOptions<Telemetry>({
    queryKey: isLocal ? telemetryQueryKey : serverId ? ['cluster-server', serverId, 'telemetry'] : [...telemetryQueryKey, path],
    queryFn: async ({ signal }) => {
      if (isLocal) return loadTelemetry(signal);
      const telemetry = await readJson<Telemetry>(path, signal, 'The selected server is unavailable');
      if (serverId) heardFrom(serverId);
      return telemetry;
    },
    enabled: visible,
    ...readingSchedule(isLocal && streamFresh, live),
  });
}

export const loadTelemetry = (signal: AbortSignal): Promise<Telemetry> =>
  readJson('/api/system/telemetry', signal, 'Unable to read system telemetry');
