import { lt, valid } from '@/lib/semver-lite';
import { orbisName, orbisRelease } from './orbis-version';
import { readDownloadProgress, type DownloadProgress } from './download-progress';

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
  backupPolicy?: 'none' | 'automatic';
  backupPercent?: number | null;
};
export type CoreUpdateStatus = {
  available: boolean;
  capabilities?: string[];
  restoreNotice?: {
    id: string;
    state: 'complete' | 'undone';
    moment: string;
    app: string | null;
    path: string | null;
    safetyMoment: string | null;
    at: number;
    reason: string | null;
  } | null;
  enrolled?: boolean;
  currentTag?: string | null;
  coreState?: string;
  suspended?: boolean;
  coreHealth?: string;
  imageMatches?: boolean;
  imageState?: 'matches' | 'differs' | 'missing' | 'unknown';
  reason?: string;
  problem?: string | null;
  job?: CoreUpdateJob | null;
};
export type CoreUpdateWatch = {
  id: string;
  targetTag: string;
  phase: 'preparing' | 'backing-up' | 'downloading' | 'updating' | 'starting' | 'checking' | 'recovering' | 'failed' | 'ready' | 'returned';
  returnedTag?: string;
  outcome?: 'rolled-back' | 'aborted' | 'interrupted' | 'no-backup';
  message: string;
  refreshIssued: boolean;
  download?: DownloadProgress;
  operation?: CoreUpdateOperation;
  progressUnavailable?: true;
  /** How far the backup before the update is. */
  percent?: number;
};
export type CoreUpdateEvent =
  | { type: 'accepted'; id: string; targetTag: string; operation?: CoreUpdateOperation }
  | { type: 'unavailable' }
  | { type: 'status'; status: CoreUpdateStatus; buildTag?: string };

const jobId = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const releaseTag = /^v\d+\.\d+\.\d+(?:[-.][0-9A-Za-z.-]+)?$/;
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
export function coreUpdateTitle(phase: CoreUpdateWatch['phase'] | 'interrupted' | 'no-backup', operation: CoreUpdateOperation = 'update') {
  const titles = {
    preparing: operation === 'downgrade' ? 'Preparing downgrade' : 'Preparing update',
    'backing-up': 'Backing up',
    'no-backup': 'Backup failed',
    downloading: 'Downloading Orbis',
    updating: operation === 'downgrade' ? 'Downgrading Orbis' : 'Installing Orbis',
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

export function coreUpdatePhaseMessage(phase?: string | null): string | undefined {
  const messages: Record<string, string> = {
    preparing: preparingUpdateDetail,
    'backing-up': 'Memory Lane saves your apps and settings.',
    downloading: 'Downloading Orbis…',
    stopping: 'Your apps will keep running.',
    snapshotting: 'Backing up Orbis.',
    installing: '',
    starting: 'Orbis will reopen automatically.',
    verifying: 'Checking the installed version.',
  };
  return phase && Object.hasOwn(messages, phase) ? messages[phase] : undefined;
}

// During handoff the Host and the responder can deliver out-of-order samples.
// Only gate ordinary forward progress. Recovery and terminal results always win.
const forwardPhases = ['preparing', 'backing-up', 'downloading', 'updating', 'starting', 'checking'];
export function advanceCoreUpdate(watch: CoreUpdateWatch | null, event: CoreUpdateEvent): CoreUpdateWatch | null {
  const next = applyObservation(watch, event);
  if (watch && next && event.type === 'status' && event.status.job?.id === watch.id && event.status.job.targetTag === watch.targetTag) {
    const incoming = forwardPhases.indexOf(next.phase);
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
    download: readDownloadProgress(job.download),
    progressUnavailable: undefined,
    percent: undefined,
  };
  if (job.phase === 'backup-failed') return { ...next, phase: 'failed', outcome: 'no-backup', message: job.message?.trim() ?? '' };
  if (job.state === 'interrupted') return { ...next, phase: 'failed', outcome: 'interrupted', message: job.message?.trim() ?? '' };
  if (['failed', 'rolled-back'].includes(job.state)) {
    const outcome =
      job.state === 'rolled-back'
        ? 'rolled-back'
        : job.state === 'failed' && ['aborted', 'backup-cancelled'].includes(job.phase ?? '')
          ? 'aborted'
          : undefined;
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
      if (job.phase === 'backup-cancelled')
        return { ...next, phase: 'returned', returnedTag: currentTag, outcome, message: job.message?.trim() ?? '' };
      const reason = job.message ? `${job.message.trim()} ` : '';
      return {
        ...next,
        phase: 'returned',
        returnedTag: currentTag,
        outcome,
        message:
          outcome === 'rolled-back'
            ? `${reason}The ${action} did not complete. ${orbisRelease(currentTag)} was restored.`
            : `${reason}The ${action} stopped before restart. ${orbisRelease(currentTag)} is still running.`,
      };
    }
    return { ...next, phase: 'failed', message: job.message || '' };
  }
  if (job.state === 'recovering' || job.phase === 'recovering')
    return { ...next, phase: 'recovering', message: 'Checking the installation and recovering Orbis.' };
  if (job.state !== 'complete' && job.phase === 'starting')
    return { ...next, phase: 'starting', message: coreUpdatePhaseMessage('starting') ?? next.message };
  if (job.state !== 'complete' && job.phase === 'verifying')
    return { ...next, phase: 'checking', message: coreUpdatePhaseMessage('verifying') ?? next.message };
  if (job.state === 'queued' || job.phase === 'preparing')
    return { ...next, phase: 'preparing', message: coreUpdatePhaseMessage('preparing') ?? next.message };
  if (job.phase === 'backing-up')
    return {
      ...next,
      phase: 'backing-up',
      message: coreUpdatePhaseMessage('backing-up') ?? next.message,
      ...(typeof job.backupPercent === 'number' ? { percent: job.backupPercent } : {}),
    };
  if (job.state === 'running' && ['stopping', 'snapshotting', 'installing'].includes(job.phase ?? '')) {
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
    message: job.phase === 'downloading' ? `Downloading ${orbisName(next.targetTag)}…` : job.message || 'Your apps will keep running.',
  };
}

/** The job is over, but the server does not run what it was meant to. Settled means that it will not change by waiting a little longer. */
export function coreUpdateUnfinished(watch: CoreUpdateWatch, status: CoreUpdateStatus, buildTag?: string) {
  const { job } = status;
  if (!status.available || !job || coreJobIsActive(job) || job.id !== watch.id || ['ready', 'returned', 'failed'].includes(watch.phase)) return null;
  const operation = watch.operation ?? 'update';
  if (status.coreState !== 'running' || status.coreHealth !== 'healthy' || status.imageState === 'unknown')
    return { settled: false, message: `The ${operation} finished, but the server does not report Orbis as ready.` };
  return {
    settled: true,
    message:
      buildTag && buildTag !== watch.targetTag
        ? `The ${operation} finished, but ${orbisName(buildTag)} is running instead of ${orbisName(watch.targetTag)}.`
        : `The ${operation} finished, but the Orbis that is running is not the one that was installed.`,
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
