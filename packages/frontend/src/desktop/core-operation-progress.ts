import { dashboardFetch } from '@/lib/dashboard-session-transport';
import { advanceCoreUpdate, validCoreUpdate, type CoreUpdateWatch } from './core-update-state';
import { readDownloadProgress, type DownloadProgress } from './download-progress';

const states = ['running', 'interrupted', 'recovering', 'complete', 'failed', 'rolled-back'] as const;
const phases = [
  'preparing',
  'backing-up',
  'backup-failed',
  'backup-cancelled',
  'downloading',
  'stopping',
  'snapshotting',
  'installing',
  'starting',
  'verifying',
  'recovering',
  'complete',
  'aborted',
  'rolled-back',
] as const;
export type CoreOperationProgress = {
  job: {
    id: string;
    state: (typeof states)[number];
    targetTag: string;
    phase: (typeof phases)[number] | null;
    backupPercent?: number;
    download?: DownloadProgress;
  } | null;
};

const unavailable = () => new Error('Update progress is unavailable.');
const record = (value: unknown) => (value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null);

// Sentinel answers without a session. A newer one may say more than this page
// knows, so only the identity and state of a job have to be understood.
export function parseCoreOperationProgress(value: unknown): CoreOperationProgress {
  const status = record(value);
  if (status?.available !== true || !('job' in status)) throw unavailable();
  if (status.job === null) return { job: null };
  const job = record(status.job);
  const state = states.find((known) => known === job?.state);
  if (
    !job ||
    !state ||
    typeof job.id !== 'string' ||
    typeof job.targetTag !== 'string' ||
    job.targetTag.length > 128 ||
    !validCoreUpdate(job.id, job.targetTag)
  )
    throw unavailable();
  const download = readDownloadProgress(job.download);
  return {
    job: {
      id: job.id,
      state,
      targetTag: job.targetTag,
      phase: phases.find((known) => known === job.phase) ?? null,
      ...(typeof job.backupPercent === 'number' && job.backupPercent >= 0 && job.backupPercent <= 100 ? { backupPercent: job.backupPercent } : {}),
      ...(download ? { download } : {}),
    },
  };
}

export async function readCoreOperationProgress(signal?: AbortSignal): Promise<CoreOperationProgress> {
  const response = await dashboardFetch('/recovery/api/status', {
    credentials: 'same-origin',
    cache: 'no-store',
    redirect: 'error',
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(2500)]) : AbortSignal.timeout(2500),
  });
  if (!response.ok || !response.body) throw unavailable();
  const reader = response.body.getReader();
  let bytes = 0;
  let text = '';
  const decoder = new TextDecoder('utf-8', { fatal: true });
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      bytes += chunk.value.byteLength;
      if (bytes > 16 * 1024) throw unavailable();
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
export function observeCoreOperationProgress(watch: CoreUpdateWatch | null, { job }: CoreOperationProgress): CoreUpdateWatch | null {
  if (!job || (watch && (watch.id !== job.id || watch.targetTag !== job.targetTag || watch.refreshIssued))) return watch;
  if (!watch && !['running', 'recovering'].includes(job.state)) return null;
  const current = watch ?? advanceCoreUpdate(null, { type: 'accepted', id: job.id, targetTag: job.targetTag });
  if (!current) return null;
  // A progress observation may follow a health check from a faster source.
  if (current.phase === 'ready' || current.phase === 'returned') return current;
  // Both status feeds must advance the same job through the same phases.
  if (!job.phase && job.state === 'running') return current;
  // The previous version is back, but only an authenticated check may say it works.
  const restored = job.state === 'rolled-back';
  const next = advanceCoreUpdate(current, {
    type: 'status',
    status: { available: true, job: restored ? { ...job, state: 'recovering', phase: 'recovering' } : job },
  });
  return next && (restored || job.state === 'complete') ? { ...next, progressUnavailable: true } : next;
}
