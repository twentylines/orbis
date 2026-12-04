import { dashboardFetch } from '@/lib/dashboard-session-transport';
import { advanceCoreUpdate, coreUpdatePhaseMessage, validCoreUpdate, type CoreUpdateWatch } from './core-update-state';
import { readDownloadProgress, type DownloadProgress } from './download-progress';

export type CoreOperationProgress = {
  version: 1;
  job: {
    id: string;
    state: 'queued' | 'running' | 'recovering' | 'complete' | 'failed' | 'interrupted';
    targetTag: string;
    phase: (typeof phases)[number] | null;
    download?: DownloadProgress;
  } | null;
};
const phases = [
  'preparing',
  'downloading',
  'updating-sentinel',
  'updating-host',
  'installing',
  'restarting',
  'starting',
  'verifying',
  'recovering',
] as const;

export function parseCoreOperationProgress(value: unknown): CoreOperationProgress {
  const invalid = () => new Error('Update progress is unavailable.');
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalid();
  const item = value as Record<string, unknown>;
  if (item.version !== 1 || Object.keys(item).length !== 2 || !('job' in item)) throw invalid();
  if (item.job === null) return { version: 1, job: null };
  if (!item.job || typeof item.job !== 'object' || Array.isArray(item.job)) throw invalid();
  const job = item.job as Record<string, unknown>;
  if (
    Object.keys(job).some((key) => !['id', 'state', 'targetTag', 'phase', 'download'].includes(key)) ||
    typeof job.id !== 'string' ||
    typeof job.targetTag !== 'string' ||
    job.targetTag.length > 128 ||
    !validCoreUpdate(job.id, job.targetTag) ||
    typeof job.state !== 'string' ||
    !['queued', 'running', 'recovering', 'complete', 'failed', 'interrupted'].includes(job.state) ||
    !(job.phase === null || phases.some((phase) => phase === job.phase))
  )
    throw invalid();
  const download = job.download === undefined ? undefined : readDownloadProgress(job.download);
  if (job.download !== undefined && !download) throw invalid();
  if (
    download &&
    Object.keys(download).some(
      (key) =>
        !['schema', 'phase', 'currentBytes', 'totalBytes', 'totalKnown', 'alreadyCached', 'layersComplete', 'layersTotal', 'updatedAt'].includes(key),
    )
  )
    throw invalid();
  return {
    version: 1,
    job: {
      id: job.id,
      state: job.state as NonNullable<CoreOperationProgress['job']>['state'],
      targetTag: job.targetTag,
      phase: job.phase as NonNullable<CoreOperationProgress['job']>['phase'],
      ...(download ? { download } : {}),
    },
  };
}

export async function readCoreOperationProgress(signal?: AbortSignal): Promise<CoreOperationProgress> {
  const response = await dashboardFetch('/api/system/core-update-progress', {
    credentials: 'same-origin',
    cache: 'no-store',
    redirect: 'error',
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(2500)]) : AbortSignal.timeout(2500),
  });
  if (!response.ok) throw new Error('Update progress is unavailable.');
  if (!response.body) throw new Error('Update progress is unavailable.');
  const reader = response.body.getReader();
  let bytes = 0;
  let text = '';
  const decoder = new TextDecoder('utf-8', { fatal: true });
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      bytes += chunk.value.byteLength;
      if (bytes > 16 * 1024) throw new Error('Update progress is unavailable.');
      text += decoder.decode(chunk.value, { stream: true });
    }
    text += decoder.decode();
    return parseCoreOperationProgress(JSON.parse(text));
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

// Progress cannot certify a healthy target or authorize leaving maintenance.
export function observeCoreOperationProgress(watch: CoreUpdateWatch | null, progress: CoreOperationProgress): CoreUpdateWatch | null {
  const job = progress.job;
  if (!job || (watch && (watch.id !== job.id || watch.targetTag !== job.targetTag || watch.refreshIssued))) return watch;
  if (!watch && !['queued', 'running', 'recovering'].includes(job.state)) return null;
  const current = watch ?? advanceCoreUpdate(null, { type: 'accepted', id: job.id, targetTag: job.targetTag });
  if (!current) return null;
  // A progress observation may follow a health check from a faster source.
  if (current.phase === 'ready' || current.phase === 'returned') return current;
  const next = { ...current, download: job.download, progressUnavailable: undefined };
  if (['failed', 'interrupted'].includes(job.state)) return { ...next, phase: 'failed', message: 'The update stopped. Open Updates to review it.' };
  if (job.state === 'complete' || job.phase === 'verifying')
    return { ...next, phase: 'checking', message: 'Checking the running release and server health.' };
  if (job.phase === 'restarting') return { ...next, phase: 'offline', message: 'Orbis is restarting.' };
  if (job.phase === 'starting') return { ...next, phase: 'starting', message: 'The host is starting the Orbis controller.' };
  if (job.phase === 'downloading') return { ...next, phase: 'downloading', message: 'Downloading the update.' };
  if (job.phase === 'updating-sentinel' || job.phase === 'updating-host')
    return { ...next, phase: job.phase, message: coreUpdatePhaseMessage(job.phase) ?? next.message };
  if (job.phase === 'installing') return { ...next, phase: 'updating', message: 'Installing the update.' };
  if (job.phase === 'recovering' || job.state === 'recovering') return { ...next, phase: 'recovering', message: 'Restoring the previous version.' };
  if (job.phase === 'preparing' || job.state === 'queued') return { ...next, phase: 'preparing', message: 'The host is preparing the release.' };
  return next;
}
