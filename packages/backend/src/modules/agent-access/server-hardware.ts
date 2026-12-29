import { isRecord } from '@/common/values';
import { parseMemoryHardware } from '../system/host-hardware';
import { readHostSocket } from '../system/host-socket';
import type { AgentApi } from './agent-api';

const name = (value: unknown) => (typeof value === 'string' && value.length <= 256 && value.trim() ? value.trim() : undefined);
const bytes = (value: unknown) => (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined);
const rows = (value: unknown) => (Array.isArray(value) ? value.filter(isRecord) : []);

export function hardwareOf(value: unknown) {
  const data = isRecord(value) ? value : {};
  const graphics = Array.isArray(data.graphics) ? data.graphics.map(name).filter(Boolean).slice(0, 8) : [];
  const drives = rows(data.drives)
    .slice(0, 32)
    .map((drive) => ({ name: name(drive.name), kind: name(drive.kind), sizeBytes: bytes(drive.sizeBytes) }));
  const memory = parseMemoryHardware(data.memory);
  return { model: name(data.model), processor: name(data.processor), graphics, drives, ...(memory && { memory }) };
}

export const hardware = () =>
  readHostSocket(process.env.ORBIS_HOST_SOCKET, '/v1/hardware', hardwareOf, () => hardwareOf(null)).catch(() => hardwareOf(null));

export async function homeUsage(api: AgentApi) {
  const [core, host] = await Promise.all(['/system/telemetry', '/system/host-telemetry'].map((route) => api.get(route).catch(() => null)));
  const data = isRecord(core) ? core : {};
  const cpu = isRecord(data.cpu) ? data.cpu : {};
  const memory = isRecord(data.memory) && data.memory.scope !== 'containers' ? data.memory : {};
  const total = bytes(memory.totalBytes);
  const free = bytes(memory.availableBytes);
  const disks = rows(data.filesystems);
  const root = (disk: Record<string, unknown>) => disk.mount === '/';
  const current = isRecord(host) && host.available && !host.stale ? rows(host.filesystems).find(root) : undefined;
  const disk = current ?? disks.find(root) ?? disks[0];
  const used = bytes(disk?.usedBytes);
  const size = bytes(disk?.sizeBytes);
  return {
    cpuLoad: cpu.scope === 'host-proc' ? cpu.totalPercent : undefined,
    memoryBytes: total,
    percentUsedMemory: total && free !== undefined && free <= total ? ((total - free) * 100) / total : undefined,
    percentUsed: size && used !== undefined && used <= size ? (used * 100) / size : undefined,
  };
}
