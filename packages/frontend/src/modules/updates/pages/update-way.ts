import type { UpdateStatus } from '@/desktop/server-state';

/** How far an update is, and how far it may go on by itself until there is news. Both from 0 to 1. */
export type UpdateWay = { at: number; to: number };

const legs: Record<string, [number, number]> = {
  preparing: [0, 0.08],
  'backing-up': [0, 0.08],
  downloading: [0.08, 0.6],
  stopping: [0.6, 0.64],
  snapshotting: [0.64, 0.74],
  installing: [0.74, 0.86],
  starting: [0.86, 0.94],
  verifying: [0.94, 0.98],
};
/** Orbis downloads for most of the time, and unpacks what it has at the end of it. */
const UNPACKING = 0.52;

/** `away` while the server is quiet, because Orbis restarts at the end of every update. */
export function updateWay(job: UpdateStatus['job'], away: boolean): UpdateWay | undefined {
  if (job?.state !== 'queued' && job?.state !== 'running') return undefined;
  let [at, to] = legs[job.phase ?? 'preparing'] ?? [0, 0.08];
  const { download, backupPercent } = job;
  if (job.phase === 'backing-up' && typeof backupPercent === 'number') at = (to * backupPercent) / 100;
  if (job.phase === 'downloading' && download) {
    const { phase, currentBytes, totalBytes, layersComplete, layersTotal } = download;
    if (phase === 'complete') at = to;
    else if (phase === 'extracting') at = UNPACKING + (to - UNPACKING) * (layersComplete / Math.max(1, layersTotal));
    else if (totalBytes) at += (UNPACKING - at) * (currentBytes / totalBytes);
    if (totalBytes || phase !== 'downloading') to = at;
  }
  return { at, to: away ? 0.98 : to };
}
