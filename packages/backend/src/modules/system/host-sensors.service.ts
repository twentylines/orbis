import { Injectable } from '@nestjs/common';
import type { HostFan, HostGpu, HostSensors, HostSensorStatus, HostTemperature } from '@runtipi/common/schemas';
import { hostCount, hostName, hostRecord, hostSampledAt, cachedReading, readHostGroup } from './host-readings';

const unavailable = (reason = 'Sensor readings are unavailable. Check the Orbis host service.'): HostSensors => ({ available: false, reason });

function number(value: unknown, minimum: number, maximum: number, integer = false): number | null {
  if (value === null) return null;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < minimum || value > maximum || (integer && !Number.isSafeInteger(value)))
    throw new Error('Invalid sensor value');
  return value;
}
const text = (value: unknown) => hostName(value, 128);
/** An older host service does not know this reading. */
const known = <T>(value: unknown, read: (value: unknown) => T) => (value === null || value === undefined ? null : read(value));
function status(value: unknown): HostSensorStatus {
  if (value !== 'available' && value !== 'fault' && value !== 'disabled' && value !== 'unavailable') throw new Error('Invalid sensor state');
  return value;
}

export function parseHostSensors(value: unknown, now = Date.now()): HostSensors {
  const data = hostRecord(value);
  if (data.available === false) return unavailable(data.reason === 'Collecting sensor readings.' ? data.reason : undefined);
  if (data.available !== true || typeof data.stale !== 'boolean' || typeof data.limited !== 'boolean') throw new Error('Invalid sensor sample');
  const { sampledAt, timestamp } = hostSampledAt(data.sampledAt, now);
  const seen = new Set<string>();
  const rows = <T>(value: unknown, kind: string, parse: (value: Record<string, unknown>) => T): T[] => {
    if (!Array.isArray(value) || value.length > 32) throw new Error('Invalid sensor rows');
    return value.map((value) => {
      const row = hostRecord(value);
      if (typeof row.id !== 'string' || !new RegExp(`^${kind}:[a-f0-9]{16}$`).test(row.id) || seen.has(row.id))
        throw new Error('Invalid sensor identity');
      seen.add(row.id);
      return parse(row);
    });
  };
  const temperatures = rows<HostTemperature>(data.temperatures, 'temperature', (row) => {
    const state = status(row.status);
    const celsius = number(row.celsius, -273.15, 1000);
    if ((state === 'available') !== (celsius !== null)) throw new Error('Inconsistent temperature state');
    return {
      id: row.id as string,
      label: text(row.label),
      chip: text(row.chip),
      status: state,
      celsius,
      criticalCelsius: number(row.criticalCelsius, -273.15, 1000),
      device: known(row.device, text),
    };
  });
  const fans = rows<HostFan>(data.fans, 'fan', (row) => {
    const state = status(row.status);
    const rpm = number(row.rpm, 0, 1_000_000, true);
    if ((state === 'available') !== (rpm !== null)) throw new Error('Inconsistent fan state');
    return { id: row.id as string, label: text(row.label), chip: text(row.chip), status: state, rpm, device: known(row.device, text) };
  });
  const gpus = rows<HostGpu>(data.gpus, 'gpu', (row) => {
    const memoryUsedBytes = number(row.memoryUsedBytes, 0, Number.MAX_SAFE_INTEGER, true);
    const memoryTotalBytes = number(row.memoryTotalBytes, 1, Number.MAX_SAFE_INTEGER, true);
    if (memoryUsedBytes !== null && memoryTotalBytes !== null && memoryUsedBytes > memoryTotalBytes) throw new Error('Invalid GPU memory');
    const utilizationPercent = number(row.utilizationPercent, 0, 100);
    const reading = (value: unknown, maximum: number) => known(value, (found) => number(found, 0, maximum));
    if (row.kind != null && row.kind !== 'dedicated' && row.kind !== 'integrated') throw new Error('Invalid kind of GPU');
    return {
      id: row.id as string,
      label: text(row.label),
      vendor: row.vendor === null ? null : text(row.vendor),
      driver: row.driver === null ? null : text(row.driver),
      utilizationPercent,
      memoryUsedBytes,
      memoryTotalBytes,
      note: known(row.note, (note) => hostName(note, 256)),
      kind: row.kind ?? null,
      driverVersion: known(row.driverVersion, text),
      videoPercent: reading(row.videoPercent, 100),
      celsius: reading(row.celsius, 1000),
      watts: reading(row.watts, 10_000),
      wattsLimit: reading(row.wattsLimit, 10_000),
      clockMhz: reading(row.clockMhz, 100_000),
      fanRpm: reading(row.fanRpm, 1_000_000),
      fanPercent: reading(row.fanPercent, 100),
    };
  });
  const omitted = hostRecord(data.omitted);
  const groups = ['temperatures', 'fans', 'gpus'] as const;
  if (
    !Array.isArray(data.unavailable) ||
    data.unavailable.length > 3 ||
    new Set(data.unavailable).size !== data.unavailable.length ||
    !data.unavailable.every((group) => groups.includes(group))
  )
    throw new Error('Invalid sensor coverage');
  return {
    available: true,
    sampledAt,
    stale: data.stale || now - timestamp > 90_000,
    limited: data.limited,
    unreadable: hostCount(data.unreadable, 16384),
    temperatures,
    fans,
    gpus,
    omitted: { temperatures: hostCount(omitted.temperatures, 16384), fans: hostCount(omitted.fans, 16384), gpus: hostCount(omitted.gpus, 16384) },
    unavailable: data.unavailable,
  };
}

@Injectable()
export class HostSensorsService {
  private readonly reading = cachedReading(
    () => readHostGroup('/v1/sensors', parseHostSensors, unavailable, 'see sensors'),
    (result, startedAt) => (result.available ? startedAt + (result.stale ? 2000 : 8000) : Date.now() + 2000),
  );

  read(): Promise<HostSensors> {
    return this.reading.read((current) => {
      const { result } = current;
      if (!result.available) return result;
      const stale = result.stale || Date.now() - Date.parse(result.sampledAt) > 90_000;
      if (stale) current.expiresAt = Math.min(current.expiresAt, Date.now() + 2000);
      return { ...result, stale };
    });
  }
}
