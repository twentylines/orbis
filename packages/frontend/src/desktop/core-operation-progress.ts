import { isUpdateIssue, type UpdateIssue } from '@runtipi/common/schemas/update-issues';
import { dashboardFetch } from '@/lib/dashboard-session-transport';
import { advanceCoreUpdate, validCoreUpdate, validComponent, type ComponentProgress, type CoreUpdateWatch } from './core-update-state';
import { readDownloadProgress, type DownloadProgress } from './download-progress';

export type CoreOperationProgress = {
  version: 1;
  job: {
    id: string;
    state: 'queued' | 'running' | 'recovering' | 'complete' | 'failed' | 'interrupted';
    targetTag: string;
    phase: (typeof phases)[number] | null;
    download?: DownloadProgress;
    component?: ComponentProgress;
    issue?: UpdateIssue;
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
    Object.keys(job).some((key) => !['id', 'state', 'targetTag', 'phase', 'download', 'component', 'issue'].includes(key)) ||
    (job.issue !== undefined && (typeof job.issue !== 'string' || (job.state !== 'failed' && job.state !== 'interrupted'))) ||
    typeof job.id !== 'string' ||
    typeof job.targetTag !== 'string' ||
    job.targetTag.length > 128 ||
    !validCoreUpdate(job.id, job.targetTag) ||
    typeof job.state !== 'string' ||
    !['queued', 'running', 'recovering', 'complete', 'failed', 'interrupted'].includes(job.state) ||
    !(job.phase === null || phases.some((phase) => phase === job.phase))
  )
    throw invalid();
  const component = job.component;
  if (
    component !== undefined &&
    (job.state !== 'running' || (job.phase !== 'updating-host' && job.phase !== 'updating-sentinel') || !validComponent(component))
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
      ...(isUpdateIssue(job.issue) ? { issue: job.issue } : {}),
      ...(component ? { component } : {}),
      ...(download ? { download } : {}),
    },
  };
}

export async function readCoreOperationProgress(signal?: AbortSignal): Promise<CoreOperationProgress> {
  const response = await dashboardFetch('/api/system/core-update-progress', {
    headers: { 'X-Orbis-Progress': 'components', 'X-Orbis-Diagnostics': '1' },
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
  // Both status feeds must advance the same job through the same phases.
  if (!job.phase && job.state === 'running') return current;
  return advanceCoreUpdate(current, { type: 'status', status: { available: true, job } });
}

// Navigation stays on the current origin. Only the responder serving this
// exact job can take over the open tab, including on a proxied installation.
export async function maintenancePageReady(id: string, targetTag: string, signal: AbortSignal, url?: string) {
  try {
    const response = await fetch(url ?? window.location.href, {
      method: 'HEAD',
      headers: { Accept: 'text/html' },
      credentials: 'same-origin',
      cache: 'no-store',
      redirect: 'error',
      signal: AbortSignal.any([signal, AbortSignal.timeout(2000)]),
    });
    return (
      response.ok &&
      response.headers.get('x-orbis-update') === '1' &&
      response.headers.get('x-orbis-update-job') === id &&
      response.headers.get('x-orbis-update-target') === targetTag
    );
  } catch {
    return false;
  }
}
