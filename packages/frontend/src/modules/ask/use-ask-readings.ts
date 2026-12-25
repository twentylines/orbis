import { useQuery } from '@tanstack/react-query';
import type { HostTelemetry } from '@runtipi/common/schemas';
import { useAppContext } from '@/context/app-context';
import { hostCpuPercent, hostTelemetryQueryKey, readingSchedule, telemetryOptions } from '@/desktop/telemetry';
import { formatUptime } from '@/desktop/uptime';
import { useWindowVisible } from '@/desktop/window-visibility';
import { formatBytes } from '@/lib/format-bytes';
import { readJson } from '@/lib/dashboard-json';
import { temperatureLimit } from '@/modules/dashboard/components/system-health';
import { sensorOptions } from '@/modules/dashboard/components/use-system-health';
import { useConnectionStore } from '@/stores/connection-store';
import type { ValueName } from './understand';

export type Reading = { label: string; detail: string; meter?: number; copy?: string };
type Read = 'disk' | 'memory' | 'processor' | 'temperature' | 'address' | 'uptime';

const names: Record<Read, string> = {
  disk: 'Free disk space',
  memory: 'Free memory',
  processor: 'Processor use',
  temperature: 'Temperature',
  address: 'Address of this server',
  uptime: 'Uptime',
};
const share = (part: number, whole: number) => Math.max(0, Math.min(100, (part / whole) * 100));
const known = (value: number | null | undefined): value is number => typeof value === 'number' && Number.isFinite(value);

/** The readings a sentence asked for. A reading that is missing says so and never shows a number. */
export function useAskReadings(wanted: readonly ValueName[], open: boolean): Partial<Record<ValueName, Reading>> {
  const { userSettings } = useAppContext();
  const visible = useWindowVisible() && open;
  const wants = (...these: ValueName[]) => visible && these.some((one) => wanted.includes(one));
  const fresh = useConnectionStore((state) => state.telemetryFresh);
  const hostFresh = useConnectionStore((state) => state.hostTelemetryFresh);
  const telemetry = useQuery(telemetryOptions(wants('memory', 'processor', 'uptime'), undefined, undefined, fresh));
  const host = useQuery<HostTelemetry>({
    queryKey: hostTelemetryQueryKey,
    queryFn: ({ signal }) => readJson('/api/system/host-telemetry', signal, 'Unable to read host devices'),
    enabled: wants('disk'),
    ...readingSchedule(hostFresh),
  });
  const sensors = useQuery(sensorOptions(wants('temperature')));

  const missing = (name: Read, pending: boolean): Reading => ({
    label: names[name],
    detail: pending ? 'Reading…' : 'Could not be read. Enter opens the Monitor.',
  });
  const read: Record<Read, () => Reading> = {
    disk: () => {
      const disk = host.data?.available && !host.isError ? host.data.filesystems.find(({ mount }) => mount === '/') : undefined;
      if (!disk || !known(disk.sizeBytes) || disk.sizeBytes <= 0) return missing('disk', host.isPending);
      return {
        label: `${formatBytes(disk.availableBytes)} free`,
        detail: `System disk, ${formatBytes(disk.sizeBytes)} in total`,
        meter: share(disk.usedBytes, disk.usedBytes + disk.availableBytes),
      };
    },
    memory: () => {
      const memory = telemetry.isError ? undefined : telemetry.data?.memory;
      if (memory?.scope !== 'host-proc' || !known(memory.totalBytes) || !known(memory.availableBytes) || memory.totalBytes <= 0)
        return missing('memory', telemetry.isPending);
      return {
        label: `${formatBytes(memory.availableBytes)} free`,
        detail: `Memory, ${formatBytes(memory.totalBytes)} in total`,
        meter: share(memory.totalBytes - memory.availableBytes, memory.totalBytes),
      };
    },
    processor: () => {
      const cpu = telemetry.isError ? null : hostCpuPercent(telemetry.data?.cpu);
      if (cpu === null) return missing('processor', telemetry.isPending);
      const threads = telemetry.data?.cpu.perCorePercent.length;
      return { label: `${Math.round(cpu)}% busy`, detail: threads ? `Processor, ${threads} threads` : 'Processor', meter: cpu };
    },
    temperature: () => {
      const readable = sensors.data?.available ? sensors.data.temperatures.filter((one) => one.status === 'available' && known(one.celsius)) : [];
      const processor = readable.filter((one) => /coretemp|k10temp|zenpower|cpu|package id|tctl|tdie/i.test(`${one.chip} ${one.label}`));
      const hottest = (processor.length ? processor : readable).reduce<(typeof readable)[number] | undefined>(
        (best, one) => (best && (best.celsius ?? 0) >= (one.celsius ?? 0) ? best : one),
        undefined,
      );
      if (sensors.isError || !hottest || !known(hottest.celsius)) return missing('temperature', sensors.isPending);
      const limit = temperatureLimit(hottest);
      return {
        label: `${Math.round(hottest.celsius)} °C`,
        detail: processor.length ? 'Processor temperature' : `${hottest.label}, the warmest sensor`,
        meter: limit ? share(hottest.celsius, limit) : undefined,
      };
    },
    address: () =>
      userSettings.internalIp
        ? { label: userSettings.internalIp, detail: 'Address of this server. Enter copies it.', copy: userSettings.internalIp }
        : missing('address', false),
    uptime: () => {
      const seconds = telemetry.isError ? null : telemetry.data?.cpu.uptimeSeconds;
      if (!known(seconds) || telemetry.data?.cpu.scope !== 'host-proc') return missing('uptime', telemetry.isPending);
      return { label: formatUptime(seconds), detail: 'Since this server was started' };
    },
  };
  return Object.fromEntries(wanted.filter((one) => one !== 'updates').map((one) => [one, read[one as Read]()]));
}
