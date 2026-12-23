import { Injectable } from '@nestjs/common';
import type { HostProcess, HostProcesses } from '@runtipi/common/schemas';
import { hostCount, hostName, hostRecord, hostSampledAt, cachedReading, readHostGroup } from './host-readings';

const unavailable = (reason = 'Process readings are unavailable. Check the Orbis host service.'): HostProcesses => ({ available: false, reason });

export function parseHostProcesses(value: unknown, now = Date.now()): HostProcesses {
  const data = hostRecord(value);
  if (data.available === false) return unavailable(data.reason === 'Collecting process readings.' ? data.reason : undefined);
  if (data.available !== true || typeof data.stale !== 'boolean' || typeof data.limited !== 'boolean') throw new Error('Invalid process sample');
  const { sampledAt, timestamp } = hostSampledAt(data.sampledAt, now);
  const scanned = hostCount(data.scanned, 8192);
  const readable = hostCount(data.readable, scanned);
  const unreadable = hostCount(data.unreadable, scanned);
  const compared = hostCount(data.compared, readable);
  if (readable + unreadable !== scanned) throw new Error('Invalid process coverage');
  const shared = new Map<number, HostProcess>();
  const rows = (value: unknown, metric: 'cpuPercent' | 'memoryBytes', total: number): HostProcess[] => {
    if (!Array.isArray(value) || value.length !== Math.min(20, total)) throw new Error('Invalid process ranking size');
    const seen = new Set<number>();
    const parsed = value.map((value) => {
      const row = hostRecord(value);
      const pid = hostCount(row.pid, 2 ** 31 - 1);
      const name = hostName(row.name, 64);
      const cpuPercent = row.cpuPercent;
      if (
        !pid ||
        seen.has(pid) ||
        (cpuPercent !== null && (typeof cpuPercent !== 'number' || !Number.isFinite(cpuPercent) || cpuPercent < 0 || cpuPercent > 100)) ||
        (metric === 'cpuPercent' && cpuPercent === null)
      )
        throw new Error('Invalid process row');
      seen.add(pid);
      const result: HostProcess = { pid, name, cpuPercent: cpuPercent as number | null, memoryBytes: hostCount(row.memoryBytes) };
      const prior = shared.get(pid);
      if (prior && JSON.stringify(prior) !== JSON.stringify(result)) throw new Error('Inconsistent process rankings');
      shared.set(pid, result);
      return result;
    });
    for (let index = 1; index < parsed.length; index++) {
      const prior = parsed[index - 1];
      const row = parsed[index];
      if (!prior || !row || (prior[metric] ?? -1) < (row[metric] ?? -1) || (prior[metric] === row[metric] && prior.pid > row.pid))
        throw new Error('Unordered process ranking');
    }
    return parsed;
  };
  const byCpu = rows(data.byCpu, 'cpuPercent', compared);
  const byMemory = rows(data.byMemory, 'memoryBytes', readable);
  if (shared.size > readable || [...shared.values()].filter((row) => row.cpuPercent !== null).length > compared)
    throw new Error('Inconsistent process coverage');
  return {
    available: true,
    sampledAt,
    stale: data.stale || now - timestamp > 30_000,
    scanned,
    readable,
    unreadable,
    compared,
    limited: data.limited,
    byCpu,
    byMemory,
  };
}

@Injectable()
export class HostProcessesService {
  private readonly reading = cachedReading(
    () => readHostGroup('/v1/processes', parseHostProcesses, unavailable, 'see processes'),
    (result) => Date.now() + (!result.available || (result.readable > 0 && result.compared === 0) ? 2000 : 10_000),
  );

  read(): Promise<HostProcesses> {
    return this.reading.read();
  }
}
