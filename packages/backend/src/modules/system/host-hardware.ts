import type { HostDisk, HostHardware, HostLoad, HostMemoryHardware, HostNetwork } from '@runtipi/common/schemas';
import { isRecord } from '@/common/values';

const amount = (value: unknown) =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= Number.MAX_SAFE_INTEGER ? value : null;
const count = (value: unknown) => (Number.isInteger(value) ? amount(value) : null);
const words = (value: unknown, length = 128) =>
  typeof value === 'string' && value.trim() && value.length <= length && !/\p{Cc}/u.test(value) ? value.trim() : null;

/** What stands on the modules. An odd entry only loses its own value, never the other readings of the server. */
export function parseMemoryHardware(value: unknown): HostMemoryHardware | null {
  if (!isRecord(value)) return null;
  const kind = words(value.kind, 40);
  if (!kind) return null;
  const modules = Array.isArray(value.modules) ? value.modules.filter(isRecord).slice(0, 64) : [];
  return {
    kind,
    form: words(value.form, 20),
    speed: count(value.speed),
    ratedSpeed: count(value.ratedSpeed),
    installedBytes: count(value.installedBytes),
    errorCorrection: typeof value.errorCorrection === 'boolean' ? value.errorCorrection : null,
    slots: count(value.slots),
    modules: modules.map((module) => ({
      slot: words(module.slot) ?? '',
      bank: words(module.bank) ?? '',
      sizeBytes: count(module.sizeBytes) ?? 0,
      maker: words(module.maker),
      part: words(module.part),
    })),
  };
}

export function parseHardware(value: unknown): HostHardware | undefined {
  if (!isRecord(value) || !isRecord(value.cpu)) return undefined;
  const { cpu } = value;
  return {
    cpu: {
      sockets: count(cpu.sockets),
      cores: count(cpu.cores),
      threads: count(cpu.threads),
      baseMhz: count(cpu.baseMhz),
      maxMhz: count(cpu.maxMhz),
      l1Bytes: count(cpu.l1Bytes),
      l2Bytes: count(cpu.l2Bytes),
      l3Bytes: count(cpu.l3Bytes),
      virtualization: cpu.virtualization === 'on' || cpu.virtualization === 'off' || cpu.virtualization === 'guest' ? cpu.virtualization : null,
    },
    memory: parseMemoryHardware(value.memory),
  };
}

export function parseLoad(value: unknown): HostLoad | undefined {
  if (!isRecord(value)) return undefined;
  const [one, five, fifteen] = Array.isArray(value.average) ? value.average.map(amount) : [];
  return {
    processes: count(value.processes),
    threads: count(value.threads),
    openFiles: count(value.openFiles),
    average: one != null && five != null && fifteen != null ? [one, five, fifteen] : null,
    committedBytes: count(value.committedBytes),
    commitLimitBytes: count(value.commitLimitBytes),
    cachedBytes: count(value.cachedBytes),
    kernelBytes: count(value.kernelBytes),
  };
}

export const parseAdapter = (row: Record<string, unknown>): Pick<HostNetwork, 'kind' | 'adapter' | 'addresses'> => ({
  ...(row.kind === 'Ethernet' || row.kind === 'Wi-Fi' ? { kind: row.kind } : {}),
  ...(words(row.adapter) ? { adapter: words(row.adapter) } : {}),
  ...(Array.isArray(row.addresses) ? { addresses: row.addresses.flatMap((address) => words(address, 45) ?? []).slice(0, 8) } : {}),
});

export const parseDrive = (row: Record<string, unknown>): Partial<HostDisk> => ({
  ...('responseMs' in row ? { responseMs: amount(row.responseMs) } : {}),
  ...(words(row.name) ? { name: words(row.name) } : {}),
  ...(words(row.kind) ? { kind: words(row.kind) } : {}),
  ...(count(row.sizeBytes) ? { sizeBytes: count(row.sizeBytes) } : {}),
  ...(row.system === true ? { system: true } : {}),
  ...(row.swap === true ? { swap: true } : {}),
});
