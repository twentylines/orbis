import { isRecord } from '@/common/values';
import { readHostSocket } from '../system/host-socket';
import type { AgentApi } from './agent-api';
import { ToolError } from './agent-input';

export async function diskUse(input: Record<string, unknown>, api: AgentApi) {
  const folder = input.folder;
  if (
    typeof folder === 'string' &&
    (!folder.startsWith('/') || folder.split('/').includes('..') || Array.from(folder).some((c) => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127))
  )
    throw new ToolError('Choose an absolute folder from disk_use. Leave folder out to scan all local disks.');
  const result = await readHostSocket(
    process.env.ORBIS_HOST_SOCKET,
    '/v1/disk-use',
    (value) => (isRecord(value) && Array.isArray(value.disks) ? value : null),
    (reason) => ({
      reason:
        reason === 'older'
          ? 'Update the Orbis Host for a folder breakdown.'
          : 'The Host could not start a scan. Try again after any current scan finishes.',
    }),
    input,
  ).catch(() => null);
  if (result && 'disks' in result && Array.isArray(result.disks) && result.disks.length) return result;
  const data = await api.get('/system/host-telemetry').catch(() => null);
  const disks =
    isRecord(data) && Array.isArray(data.filesystems)
      ? data.filesystems.filter(isRecord).map((disk) => ({ ...disk, partial: true, unaccounted: null, folders: [], categories: [] }))
      : [];
  return { partial: true, disks, reason: result?.reason ?? 'The Host scan timed out. No folder breakdown is available.' };
}

export function diskStatus(disk: Record<string, unknown>) {
  const { measuredAt, measuring, foldersMeasured, foldersTotal } = disk;
  const minutes = typeof measuredAt === 'string' ? Math.floor((Date.now() - Date.parse(measuredAt)) / 60000) : Number.NaN;
  if (minutes >= 0) {
    const age = minutes ? `${minutes} minute${minutes === 1 ? '' : 's'} ago` : 'just now';
    return `Measured ${age}${measuring === true ? ' · refreshing' : ''}`;
  }
  if (measuring !== true) return '';
  return typeof foldersMeasured === 'number' && typeof foldersTotal === 'number' && foldersTotal > 0
    ? `Still measuring, ${foldersMeasured} of ${foldersTotal} folders`
    : 'Still measuring';
}
