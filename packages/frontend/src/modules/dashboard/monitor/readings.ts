import { useQuery } from '@tanstack/react-query';
import { useEffect, useRef } from 'react';
import { useSearchParams } from 'react-router';
import type { HostDeviceHistory, HostTelemetry, HostTemperature } from '@runtipi/common/schemas';
import { metricHistoryRanges, type MetricHistoryRange } from '@runtipi/common/schemas/metric-history';
import { useCluster } from '@/desktop/cluster';
import { useServerPath } from '@/desktop/cluster-data';
import { useMetricHistory } from '@/desktop/metric-history';
import { telemetryOptions } from '@/desktop/telemetry';
import { useWindowVisible } from '@/desktop/window-visibility';
import { readJson } from '@/lib/dashboard-json';
import { useConnectionStore } from '@/stores/connection-store';
import { useHostReadings } from '../components/host-readings';
import { temperatureLimit } from '../components/system-health';
import { bytes, rate, statusNetwork } from '../components/system-readings';
import { sensorOptions } from '../components/use-system-health';
import { keepCores, type Reading } from './trails';

export type HostReady = Extract<HostTelemetry, { available: true }>;

/** Everything Monitor knows about the chosen server right now. */
export function useBoard(live: boolean) {
  const visible = useWindowVisible();
  const { selectedId } = useCluster();
  const serverPath = useServerPath();
  const path = serverPath('/api/system/telemetry');
  const sensorPath = serverPath('/api/system/host-sensors');
  const streamFresh = useConnectionStore((state) => state.telemetryFresh);
  const telemetry = useQuery(telemetryOptions(visible, path, selectedId, streamFresh, live));
  const sensors = useQuery(sensorOptions(visible, sensorPath));
  const host = useHostReadings(live);
  const sample = telemetry.data;
  useEffect(() => {
    if (sample && live) keepCores(path, sample);
  }, [path, sample, live]);
  const ready = host.data?.available && !host.data.stale && !host.isError ? host.data : undefined;
  return { path, sensorPath, telemetry, sample, sensors, host, ready, network: statusNetwork(ready, sample) };
}
export type Board = ReturnType<typeof useBoard>;

export const ranges = [
  ['5m', '5 min'],
  ['1h', '1 h'],
  ['24h', '24 h'],
  ['7d', '7 d'],
] as const satisfies readonly (readonly [MetricHistoryRange, string])[];

export function useRange() {
  const [params, setParams] = useSearchParams();
  const asked = params.get('range') ?? '';
  const range = Object.hasOwn(metricHistoryRanges, asked) ? (asked as MetricHistoryRange) : '5m';
  const choose = (value: MetricHistoryRange) => {
    const next = new URLSearchParams(params);
    next.set('range', value);
    setParams(next, { replace: true, preventScrollReset: true });
  };
  return [range, choose] as const;
}

export type View = { from: number; to: number; gapMs: number };
/** The newest reading stands at the right edge, unless nothing was recorded for a while. */
export function viewOf(range: MetricHistoryRange, end: number, last: number | undefined): View {
  const { seconds, resolutionSeconds } = metricHistoryRanges[range];
  const step = resolutionSeconds * 1000;
  const to = last !== undefined && end - last < 3 * step ? last : end;
  return { from: to - seconds * 1000 + 2 * step, to, gapMs: 2.5 * step };
}

type Recorded = { to: string; storage: string; collectorAvailable: boolean; points: { until: string }[] } | undefined;
const viewFor = (range: MetricHistoryRange, history: Recorded) => {
  const last = history?.points.at(-1);
  return viewOf(range, history ? Date.parse(history.to) : 0, last && Date.parse(last.until));
};
const troubleOf = (history: Recorded, failed: boolean) =>
  failed
    ? 'The history could not be read.'
    : history?.storage === 'unavailable'
      ? 'Orbis cannot save the history at the moment.'
      : history && !history.collectorAvailable
        ? 'Recording has stopped. The chart ends with the last reading.'
        : null;

export function useRecorded(range: MetricHistoryRange, enabled = true) {
  const history = useMetricHistory(range, enabled);
  const points = (key: 'cpu' | 'memory' | 'download' | 'upload'): Reading[] =>
    (history.data?.points ?? []).map((point) => ({
      at: Date.parse(point.until),
      value: key === 'cpu' && point.cpuScope !== 'host-proc' ? null : point[key].average,
    }));
  return { points, view: viewFor(range, history.data), loading: history.isPending, trouble: troubleOf(history.data, history.isError) };
}

export function useDeviceRecorded(range: MetricHistoryRange, device: string | null) {
  const visible = useWindowVisible();
  const base = useServerPath()('/api/system/host-history');
  const history = useQuery<HostDeviceHistory>({
    queryKey: ['host-device-history', base, range, device],
    queryFn: ({ signal }) => readJson(`${base}?range=${range}&device=${encodeURIComponent(device ?? '')}`, signal, 'Host history is unavailable'),
    enabled: visible && device !== null,
    staleTime: 9000,
    refetchInterval: range === '5m' ? 10_000 : 30_000,
    refetchIntervalInBackground: false,
  });
  const points = (key: 'inbound' | 'outbound'): Reading[] =>
    (history.data?.points ?? []).map((point) => ({ at: Date.parse(point.until), value: point[key].average }));
  return {
    points,
    view: viewFor(range, history.data),
    loading: device !== null && history.isPending,
    trouble: history.data?.reason ?? troubleOf(history.data, history.isError),
  };
}

/** Down and up of the connection this server uses, from the host or, where it reports nothing, from Orbis itself. */
export function useNetworkRecorded(range: MetricHistoryRange, { network, telemetry, host }: Board) {
  const known = network?.scope === 'host';
  const device = useDeviceRecorded(range, known ? `network:${network.interface}` : null);
  const own = useRecorded(range, !known && !telemetry.isPending && !host.isPending);
  return known
    ? { ...device, download: device.points('inbound'), upload: device.points('outbound') }
    : { ...own, download: own.points('download'), upload: own.points('upload') };
}

export const highest = (...lines: Reading[][]) => Math.max(1024, ...lines.flat().map(({ value }) => value ?? 0)) * 1.15;

export const whole = (value: number | null | undefined) => (value == null || !Number.isFinite(value) ? '–' : `${Math.round(value)}%`);
export const degrees = (value: number | null | undefined) => (value == null ? '–' : `${Math.round(value)} °C`);
export const speed = (value: number | null | undefined) => (value == null ? '–' : rate(value));
export const size = (value: number | null | undefined) => (value == null ? '–' : bytes(value));

/** Close to its limit, a few degrees before the alarm. */
export function warm(sensor: HostTemperature | null | undefined) {
  const limit = sensor ? temperatureLimit(sensor) : null;
  return limit !== null && sensor?.celsius != null && sensor.celsius >= limit - 5;
}
/** Where the hardware slows down or stops. Nothing stands here when neither it nor its maker says so. */
export function limitOf(sensor: HostTemperature | null | undefined) {
  const value = sensor?.criticalCelsius ?? null;
  return value === null || value <= 0 ? undefined : { value, label: `limit ${Math.round(value)} °C` };
}

/** Keeps a reading that only wavers, so that words made of it do not change every second. */
export function useSteady(value: number | null, tolerance: number) {
  const kept = useRef(value);
  if (value === null || kept.current === null || Math.abs(kept.current - value) > tolerance) kept.current = value;
  return kept.current;
}

export function uptimeParts(seconds: number | null | undefined): [amount: string, unit: string, rest: string] {
  if (seconds == null || !Number.isFinite(seconds) || seconds < 0) return ['–', '', ''];
  const minutes = Math.floor(seconds / 60);
  const hours = Math.floor(minutes / 60);
  const days = Math.floor(hours / 24);
  if (days) return [String(days), days === 1 ? 'day' : 'days', `${hours % 24} h ${minutes % 60} min`];
  if (hours) return [String(hours), hours === 1 ? 'hour' : 'hours', `${minutes % 60} min`];
  return [String(minutes), 'min', ''];
}
