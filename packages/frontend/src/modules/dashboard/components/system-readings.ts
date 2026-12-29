import type { HostTelemetry, HostSensors } from '@runtipi/common/schemas';
import type { Telemetry } from '@/desktop/telemetry';

export const sensorRefreshInterval = (data?: HostSensors) =>
  !data || (data.available ? data.stale : data.reason === 'Collecting sensor readings.') ? 2000 : 10_000;

export function cpuTemperature(data?: HostSensors) {
  if (!data?.available) return null;
  const readings = data.temperatures.filter(
    (sensor) =>
      sensor.status === 'available' &&
      sensor.celsius !== null &&
      Number.isFinite(sensor.celsius) &&
      /(?:coretemp|k10temp|zenpower|cpu[_ -]?thermal|\bcpu\b|package id|\btctl\b|\btdie\b)/i.test(`${sensor.chip} ${sensor.label}`),
  );
  return (
    readings.sort((left, right) => {
      // A board often measures the processor as well, but only its own sensor knows its limit.
      const rank = ({ chip, label }: typeof left) =>
        Number(/package|\btctl\b|\btdie\b/i.test(label)) * 2 + Number(/coretemp|k10temp|zenpower/i.test(chip));
      return rank(right) - rank(left) || (right.celsius ?? 0) - (left.celsius ?? 0);
    })[0] ?? null
  );
}

export const statusBytes = (value: number | null) => {
  if (value === null || !Number.isFinite(value) || value < 0) return 'Unavailable';
  const units = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];
  const index = Math.min(units.length - 1, Math.floor(Math.log2(Math.max(1, value)) / 10));
  return `${(value / 1024 ** index).toFixed(index > 0 && value / 1024 ** index < 100 ? 1 : 0)} ${units[index]}`;
};
export const usagePercent = (used: number | null, total: number | null) =>
  used !== null && total !== null && Number.isFinite(used) && Number.isFinite(total) && total > 0 && used >= 0 && used <= total
    ? (used / total) * 100
    : null;

export function statusNetwork(host: HostTelemetry | undefined, core: Telemetry | undefined) {
  const current = host?.available && !host.stale ? host : null;
  const candidate = current?.network
    .filter((item) => item.state === 'up' && !/^(?:lo$|veth|docker|br-)/.test(item.interface))
    .sort((left, right) => Number(right.speedMbps !== null) - Number(left.speedMbps !== null) || left.interface.localeCompare(right.interface))[0];
  if (candidate) return { ...candidate, label: 'Network', scope: 'host' as const };
  const fallback = core?.network.find((item) => item.interface !== 'lo');
  return fallback ? { ...fallback, label: 'Network', speedMbps: null, scope: 'runtime' as const } : null;
}

export const bytes = (value: number | null) => {
  if (value === null || !Number.isFinite(value) || value < 0) return 'Unavailable';
  if (value < 1024) return `${value.toFixed(0)} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let amount = value;
  let index = -1;
  do {
    amount /= 1024;
    index++;
  } while (amount >= 1024 && index < units.length - 1);
  return `${amount.toFixed(amount < 10 ? 1 : 0)} ${units[index]}`;
};
export const rate = (value: number | null | undefined) => (value === null || value === undefined ? 'Unavailable' : `${bytes(value)}/s`);
