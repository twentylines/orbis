import { lt, valid } from 'semver';
import { formatOrbisVersion } from './orbis-version';
import { readDownloadProgress, type DownloadProgress } from './download-progress';

export type ComponentProgress = { completed: number; total: number };
export function validComponent(value: unknown): value is ComponentProgress {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).sort().join() !== 'completed,total') return false;
  const { completed, total } = value as ComponentProgress;
  return Number.isInteger(completed) && Number.isInteger(total) && total > 0 && total <= 64 && completed >= 0 && completed <= total;
}

export type CoreUpdateOperation = 'update' | 'downgrade';

export type CoreUpdateJob = {
  id: string;
  state: string;
  targetTag: string;
  startedAt?: number;
  finishedAt?: number;
  message?: string;
  phase?: string | null;
  download?: DownloadProgress;
  component?: ComponentProgress;
  backupPolicy?: 'none' | 'automatic';
};
export type CoreUpdateStatus = {
  available: boolean;
  capabilities?: string[];
  publisherSignatureRequiredFrom?: string;
  enrolled?: boolean;
  currentTag?: string | null;
  coreState?: string;
  coreHealth?: string;
  imageMatches?: boolean;
  reason?: string;
  job?: CoreUpdateJob | null;
};
export type CoreUpdateWatch = {
  id: string;
  targetTag: string;
  phase:
    | 'preparing'
    | 'downloading'
    | 'updating-sentinel'
    | 'updating-host'
    | 'updating'
    | 'offline'
    | 'starting'
    | 'checking'
    | 'recovering'
    | 'failed'
    | 'ready'
    | 'returned';
  returnedTag?: string;
  outcome?: 'rolled-back' | 'aborted' | 'interrupted';
  message: string;
  refreshIssued: boolean;
  download?: DownloadProgress;
  component?: ComponentProgress;
  operation?: CoreUpdateOperation;
  progressUnavailable?: true;
};
export type CoreUpdateEvent =
  | { type: 'accepted'; id: string; targetTag: string; operation?: CoreUpdateOperation }
  | { type: 'unavailable' }
  | { type: 'status'; status: CoreUpdateStatus; buildTag?: string };

const jobId = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const releaseTag = /^v\d+\.\d+\.\d+(?:[-.][0-9A-Za-z.-]+)?$/;
export function corePublisherSignatureRequiredFrom(host: CoreUpdateStatus | undefined): string | undefined {
  const tag = host?.available === true ? host.publisherSignatureRequiredFrom : undefined;
  return typeof tag === 'string' && tag.length <= 64 && releaseTag.test(tag) && valid(tag) ? tag : undefined;
}

export const coreJobIsActive = (job?: CoreUpdateJob | null) => ['queued', 'running', 'recovering'].includes(job?.state ?? '');
export const coreHostCanPlan = (host: CoreUpdateStatus | undefined, installed: string | undefined) =>
  Boolean(
    installed &&
      host?.available &&
      host.enrolled &&
      host.imageMatches &&
      host.coreState === 'running' &&
      host.coreHealth === 'healthy' &&
      host.currentTag === installed &&
      !coreJobIsActive(host.job) &&
      host.job?.state !== 'interrupted',
  );
export const coreWatchIsActive = (watch: CoreUpdateWatch | null) => Boolean(watch && !watch.refreshIssued && watch.phase !== 'failed');
export const validCoreUpdate = (id: string, targetTag: string) => jobId.test(id) && releaseTag.test(targetTag);
export function coreUpdateTitle(phase: CoreUpdateWatch['phase'] | 'interrupted', operation: CoreUpdateOperation = 'update') {
  const titles = {
    preparing: operation === 'downgrade' ? 'Preparing downgrade' : 'Preparing update',
    downloading: 'Downloading Orbis',
    'updating-sentinel': 'Updating Sentinel',
    'updating-host': 'Updating Orbis Host',
    updating: operation === 'downgrade' ? 'Downgrading Orbis' : 'Installing Orbis',
    offline: 'Restarting Orbis',
    starting: 'Starting Orbis',
    checking: operation === 'downgrade' ? 'Finishing the downgrade' : 'Finishing the update',
    recovering: 'Recovering Orbis',
    failed: operation === 'downgrade' ? 'Downgrade failed' : 'Update failed',
    interrupted: operation === 'downgrade' ? 'Downgrade interrupted' : 'Update interrupted',
    ready: 'Orbis is ready',
    returned: 'Orbis is ready',
  };
  return titles[phase];
}

export const preparingUpdateDetail = 'Checking the release and available storage.';
const restartingMessage = 'Orbis will reopen automatically.';
const recoveryRequiredMessage = 'Installation interrupted.';

export function coreUpdatePhaseMessage(phase?: string | null): string | undefined {
  const messages: Record<string, string> = {
    preparing: preparingUpdateDetail,
    downloading: 'Downloading Orbis…',
    pulled: 'Download complete.',
    stopping: 'Your apps will keep running.',
    stopped: 'Orbis is paused.',
    'handoff-ready': '',
    'recovery-required': recoveryRequiredMessage,
    snapshotting: 'Backing up Orbis.',
    'snapshot-ready': 'Backup verified.',
    'updating-sentinel': 'You can still use Orbis.',
    'updating-host': 'Orbis will restart shortly.',
    installing: '',
    staged: 'Starting Orbis…',
    restarting: restartingMessage,
    starting: restartingMessage,
    verifying: 'Checking the installed version.',
  };
  return phase && Object.hasOwn(messages, phase) ? messages[phase] : undefined;
}

// During handoff the Host and the responder can deliver out-of-order samples.
// Only gate ordinary forward progress. Recovery and terminal results always win.
const forwardPhases = ['preparing', 'downloading', 'updating-sentinel', 'updating-host', 'updating', 'offline', 'starting', 'checking'];
export function advanceCoreUpdate(watch: CoreUpdateWatch | null, event: CoreUpdateEvent): CoreUpdateWatch | null {
  const next = applyObservation(watch, event);
  if (watch && next && event.type === 'status' && event.status.job?.id === watch.id && event.status.job.targetTag === watch.targetTag) {
    const incoming = forwardPhases.indexOf(next.phase);
    if (
      next.phase === watch.phase &&
      watch.component &&
      (!next.component || next.component.total !== watch.component.total || next.component.completed < watch.component.completed)
    ) {
      return { ...next, component: watch.component };
    }
    if (incoming >= 0 && incoming < forwardPhases.indexOf(watch.phase) && !next.progressUnavailable)
      return watch.progressUnavailable ? { ...watch, progressUnavailable: undefined } : watch;
  }
  return next;
}

function applyObservation(watch: CoreUpdateWatch | null, event: CoreUpdateEvent): CoreUpdateWatch | null {
  if (event.type === 'accepted') {
    if (!validCoreUpdate(event.id, event.targetTag)) return watch;
    if (watch?.id === event.id) return watch;
    return {
      id: event.id,
      targetTag: event.targetTag,
      phase: 'preparing',
      message: preparingUpdateDetail,
      refreshIssued: false,
      ...(event.operation === 'downgrade' ? { operation: event.operation } : {}),
    };
  }
  if (event.type === 'unavailable') {
    if (!watch || !coreWatchIsActive(watch) || watch.progressUnavailable) return watch;
    return { ...watch, progressUnavailable: true, phase: ['ready', 'returned'].includes(watch.phase) ? 'checking' : watch.phase };
  }
  const { status, buildTag } = event;
  const job = status.job;
  let next = watch;
  if ((!next || next.phase === 'failed' || next.refreshIssued) && job && coreJobIsActive(job) && validCoreUpdate(job.id, job.targetTag)) {
    // A completed job alone never arms a refresh when opening or revisiting Orbis.
    if (next?.id !== job.id)
      next = advanceCoreUpdate(null, {
        type: 'accepted',
        id: job.id,
        targetTag: job.targetTag,
        operation:
          status.currentTag && valid(status.currentTag) && valid(job.targetTag) && lt(job.targetTag, status.currentTag) ? 'downgrade' : 'update',
      });
  }
  if (!next || next.refreshIssued) return next;
  if (!status.available) return advanceCoreUpdate(next, { type: 'unavailable' });
  if (job?.id !== next.id)
    return next.phase === 'ready' || next.phase === 'returned' ? { ...next, phase: 'checking', message: 'Checking update status.' } : next;
  if (job.targetTag !== next.targetTag) return { ...next, phase: 'checking', message: 'Checking the version.' };
  next = {
    ...next,
    returnedTag: undefined,
    outcome: undefined,
    component: undefined,
    download: readDownloadProgress(job.download),
    progressUnavailable: undefined,
  };
  if (job.phase === 'recovery-required' || job.state === 'interrupted')
    return { ...next, phase: 'failed', outcome: 'interrupted', message: recoveryRequiredMessage };
  if (['failed', 'rolled-back'].includes(job.state)) {
    const outcome = job.state === 'rolled-back' ? 'rolled-back' : job.state === 'failed' && job.phase === 'aborted' ? 'aborted' : undefined;
    const currentTag = typeof status.currentTag === 'string' ? status.currentTag : '';
    const healthyCurrent =
      status.enrolled === true &&
      status.imageMatches === true &&
      status.coreState === 'running' &&
      status.coreHealth === 'healthy' &&
      releaseTag.test(currentTag) &&
      Boolean(valid(currentTag)) &&
      currentTag === buildTag;
    if (outcome && healthyCurrent) {
      const action = next.operation === 'downgrade' ? 'downgrade' : 'update';
      return {
        ...next,
        phase: 'returned',
        returnedTag: currentTag,
        outcome,
        message:
          outcome === 'rolled-back'
            ? `The ${action} did not complete. Orbis ${formatOrbisVersion(currentTag)} was restored.`
            : `The ${action} stopped before restart. Orbis ${formatOrbisVersion(currentTag)} is still running.`,
      };
    }
    return { ...next, phase: 'failed', message: job.message || '' };
  }
  if (job.state === 'recovering' || job.phase === 'recovering')
    return { ...next, phase: 'recovering', message: 'Checking the installation and recovering Orbis.' };
  if (job.state !== 'complete' && job.phase === 'restarting') return { ...next, phase: 'offline', message: restartingMessage };
  if (job.state !== 'complete' && job.phase === 'starting')
    return { ...next, phase: 'starting', message: coreUpdatePhaseMessage('starting') ?? next.message };
  if (job.state !== 'complete' && job.phase === 'verifying')
    return { ...next, phase: 'checking', message: coreUpdatePhaseMessage('verifying') ?? next.message };
  if (job.state === 'queued' || job.phase === 'preparing')
    return { ...next, phase: 'preparing', message: coreUpdatePhaseMessage('preparing') ?? next.message };
  if (job.state !== 'complete' && (job.phase === 'updating-sentinel' || job.phase === 'updating-host'))
    return {
      ...next,
      component: validComponent(job.component) ? job.component : undefined,
      phase: job.phase,
      message: coreUpdatePhaseMessage(job.phase) ?? next.message,
    };
  if (
    job.state === 'running' &&
    ['pulled', 'stopping', 'stopped', 'snapshotting', 'snapshot-ready', 'handoff-ready', 'installing'].includes(job.phase ?? '')
  ) {
    // Control services are deliberately offline during the protected cutover.
    // Their health cannot describe which step this matching active job is doing.
    return { ...next, phase: 'updating', message: coreUpdatePhaseMessage(job.phase) ?? next.message };
  }
  if (job.state === 'complete') {
    const healthyTarget =
      status.enrolled === true &&
      status.imageMatches === true &&
      status.coreState === 'running' &&
      status.coreHealth === 'healthy' &&
      status.currentTag === next.targetTag &&
      buildTag === next.targetTag;
    return {
      ...next,
      phase: healthyTarget ? 'ready' : 'checking',
      message: healthyTarget ? 'Reopening Orbis…' : 'Checking the server.',
    };
  }
  if (!job.phase && (status.coreState !== 'running' || status.coreHealth !== 'healthy')) return { ...next, progressUnavailable: true };
  return {
    ...next,
    phase: job.phase === 'downloading' ? 'downloading' : 'updating',
    message: job.phase === 'downloading' ? `Downloading ${next.targetTag}…` : job.message || 'Your apps will keep running.',
  };
}

export function resumeCoreUpdate(
  marker: {
    jobId: string;
    operation: string;
    targetTag?: string;
    corePhase?: CoreUpdateWatch['phase'];
  } | null,
): CoreUpdateWatch | null {
  if (!marker?.targetTag || !['update', 'downgrade'].includes(marker.operation)) return null;
  const watch = advanceCoreUpdate(null, {
    type: 'accepted',
    id: marker.jobId,
    targetTag: marker.targetTag,
    operation: marker.operation as CoreUpdateOperation,
  });
  return watch
    ? { ...watch, phase: ['ready', 'returned', 'failed'].includes(marker.corePhase ?? '') ? 'checking' : (marker.corePhase ?? watch.phase) }
    : null;
}

export function claimCoreRefresh(watch: CoreUpdateWatch | null, alreadyRefreshed: ReadonlySet<string>) {
  if (!watch || !['ready', 'returned'].includes(watch.phase) || watch.refreshIssued) return { watch, refresh: false };
  return { watch: { ...watch, refreshIssued: true }, refresh: !alreadyRefreshed.has(watch.id) };
}
