import { leaveForGood } from '@/lib/departure';
import { UpdateStages } from './update-stages';
import { UpdateBackupProgress } from './update-backup-progress';
import { dashboardFetch } from '@/lib/dashboard-session-transport';
import {
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type FormEvent,
  type ReactNode,
} from 'react';
import { ErrorBoundary } from 'react-error-boundary';
import { createLazy } from '@/lib/lazy-component';
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/Dialog/Dialog';
import { Input } from '@/components/ui/Input';
import { Button } from '@/components/ui/Button';
import { useLocation, useRevalidator } from 'react-router';
import { useUnreadableAddress } from '@/modules/settings/helpers/network-change';
import { useWindowVisible, WindowVisibilityContext } from '@/desktop/window-visibility';
import { orbisUpdateHeading } from '@/desktop/orbis-version';
import { type CoreOperationProgress, observeCoreOperationProgress, readCoreOperationProgress } from '@/desktop/core-operation-progress';
import {
  forgetSubmittedCoreUpdate,
  readSubmittedCoreUpdate,
  submissionHadItsChance,
  useInterruptedSubmission,
  useAcceptedCoreUpdate,
  useCoreUpdatePreparation,
} from '@/desktop/core-update-request';
import { readRestoreJob, readRestoreProgress, restoreStatusRequest } from './restore-status-api';
import type { RestoreJob } from '@/modules/system-backups/contracts';
import {
  advanceCoreUpdate,
  coreJobIsActive,
  coreUpdateTitle,
  coreUpdateUnfinished,
  preparingUpdateDetail,
  resumeCoreUpdate,
  validCoreUpdate,
  type CoreUpdateStatus,
  type CoreUpdateWatch,
} from '@/desktop/core-update-state';
import { hostRequest } from '@/desktop/core-update-api';
import { OperationStartupContext } from '@/components/startup/operation-startup';
import { StartupBoundary } from '@/components/startup/startup-boundary';
import { StartupSurface } from '@/components/startup/startup-surface';
import {
  beginResetStartup,
  completeResetStartup,
  readResetStartupPhase,
  releaseResetSky,
  remainingResetSky,
  resetStartupPhaseServerSnapshot,
  subscribeResetStartup,
} from '@/components/startup/reset-startup';
import { ResetAuthorization } from '@/components/startup/reset-presentation';
import { RecoveryScene } from './recovery-scene';
import { UpdateDownloadProgress } from './update-download-progress';
import {
  armStartedOperation,
  clearOperationContinuity,
  clearMatchingRestoreContinuity,
  readOperationContinuity,
  operationBootMarker,
  rememberCoreOperation,
  operationContinuityStorage,
  type MaintenanceOperation,
} from './operation-continuity';
import { useOperationDeparture } from './use-operation-departure';
import { holdFirstScreen, tellFirstScreen } from '@/modules/themes/first-screen/first-screen';
import { useThemed } from '@/modules/themes/theme-box';
import { rememberArrival, useSessionCover, type CoverState } from '@/modules/themes/session/session-cover';
import { restorePresentation } from './restore-presentation';
import { useRestoreFlies } from './restore-hold';
import {
  confirmResetSnapshot,
  clientStatusHintEvent,
  ResetGenerationTracker,
  hasAcceptedReset,
  loadOperationStatus,
  operationAllowsDeparture,
  operationBootIsReady,
  controllerIsReady,
  operationIsWaiting,
  readOperationStatus,
  operationShowsContent,
  operationUsesSpace,
  resetSceneVisible,
  rollbackCanContinue,
  type OperationSnapshot,
} from './operation-status';
const systemResetWizard = createLazy(
  () => import('@/modules/system-reset/system-reset'),
  (module) => module.SystemResetWizard,
);
const SystemResetWizard = systemResetWizard.Component;
import { workspaceStillOwned } from '@/lib/workspace-account';
import { hasAcceptedResetReceipt, openResetOnboarding } from '@/modules/system-reset/reset-completion';

const stageCopy = {
  preparing: 'Preparing',
  downloading: 'Downloading Orbis',
  applying: 'Installing Orbis',
  restarting: 'Restarting',
  starting: 'Starting Orbis',
  verifying: 'Verifying release',
  restoring: 'Restoring your server',
  recovering: 'Recovering the previous state',
  resetting: 'Resetting preferences',
} as const;
/** Orbis is away for a moment during every update, and only a longer silence is worth a way out. */
const updatePatience = 120_000;
const outagePatience = 20_000;
/** Records of an operation that is over can be missing or late, so a server that is ready and has nothing to do gets this long. */
const unknownPatience = 10_000;
const leavingPatience = 15_000;
/** The server answers a page without a session forty times a minute, for all its tabs together. */
const publicPace = 4000;
function useOverdue(waiting: boolean, patience: number) {
  const [overdue, setOverdue] = useState(false);
  useEffect(() => {
    if (!waiting) return;
    const timer = window.setTimeout(() => setOverdue(true), patience);
    return () => {
      window.clearTimeout(timer);
      setOverdue(false);
    };
  }, [waiting, patience]);
  return overdue;
}
class OperationSessionUnavailable extends Error {}
async function readCoreStatus(signal: AbortSignal) {
  const options: RequestInit = {
    credentials: 'same-origin',
    cache: 'no-store',
    redirect: 'error',
    signal: AbortSignal.any([signal, AbortSignal.timeout(3500)]),
  };
  const [statusResponse, buildResponse] = await Promise.all([
    dashboardFetch('/api/host-updates/status', options),
    dashboardFetch('/api/system/build', options),
  ]);
  if ([statusResponse.status, buildResponse.status].some((status) => status === 401 || status === 403)) throw new OperationSessionUnavailable();
  if (!statusResponse.ok || !buildResponse.ok) throw new Error('Operation status is unavailable.');
  const status: CoreUpdateStatus = await statusResponse.json();
  const build: { version?: string } = await buildResponse.json();
  if (!status || typeof status.available !== 'boolean' || (status.job && !validCoreUpdate(status.job.id, status.job.targetTag)))
    throw new Error('Operation status is unavailable.');
  return { status, buildTag: typeof build?.version === 'string' ? build.version : undefined };
}
function sameOperationSnapshot(a: OperationSnapshot | null, b: OperationSnapshot | null) {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.state === b.state &&
    a.operation === b.operation &&
    a.stage === b.stage &&
    a.progress === b.progress &&
    a.supported === b.supported &&
    a.unavailable === b.unavailable &&
    a.resetGeneration === b.resetGeneration &&
    a.resetLabel === b.resetLabel
  );
}
export function OperationBoundary({ children }: { children: ReactNode }) {
  const { pathname } = useLocation();
  const revalidator = useRevalidator();
  const revalidate = useRef(revalidator.revalidate);
  revalidate.current = revalidator.revalidate;
  useEffect(() => {
    const recover = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.key !== 'F8' || event.repeat || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
      event.preventDefault();
      window.location.assign('/recovery/');
    };
    window.addEventListener('keydown', recover);
    return () => window.removeEventListener('keydown', recover);
  }, []);
  const released = useRef(false);
  const visible = useWindowVisible();
  // Memory Lane follows a restore it shows, with everything of this page still behind it.
  const flying = useRestoreFlies();
  const resetPhase = useSyncExternalStore(subscribeResetStartup, readResetStartupPhase, resetStartupPhaseServerSnapshot);
  const [snapshot, setSnapshot] = useState<OperationSnapshot | null>(null);
  const [job, setJob] = useState<RestoreJob | null>(null);
  const [failure, setFailure] = useState<CoreOperationProgress['job']>(null);
  const [core, setCore] = useState<CoreUpdateWatch | null>(null);
  const preparation = useCoreUpdatePreparation();
  const accepted = useAcceptedCoreUpdate();
  const [reloaded, setReloaded] = useState(() => readSubmittedCoreUpdate());
  const lostReply = useInterruptedSubmission();
  const resumedSubmission = lostReply ?? reloaded;
  useLayoutEffect(() => {
    if (!core || !resumedSubmission || core.id !== resumedSubmission.id || core.targetTag !== resumedSubmission.targetTag) return;
    forgetSubmittedCoreUpdate(core.id);
    setReloaded(null);
  }, [core, resumedSubmission]);
  const coreRef = useRef<CoreUpdateWatch | null>(null);
  const operation = useRef<MaintenanceOperation | null>(null);
  const initialMarker = useRef(
    (() => {
      const storage = operationContinuityStorage();
      return storage
        ? operationBootMarker(readOperationContinuity(storage), document.documentElement.getAttribute('data-orbis-operation-boot'))
        : null;
    })(),
  );
  const [continuityMounted, setContinuityMounted] = useState(false);
  // Both the dashboard and the maintenance responder reload into a new document.
  // Keep one loader mounted across that document's checks and workspace startup.
  const [arriving, setArriving] = useState(false);
  const [verifiedArrival, setVerifiedArrival] = useState(false);
  useLayoutEffect(() => {
    const marker = initialMarker.current;
    const returning = marker?.phase === 'booting' && marker.operation !== 'restore';
    if (!returning && (marker || !document.documentElement.dataset.orbisUpdateArrival)) return;
    setArriving(true);
    // If startup stalls, restore the normal reconnect and recovery controls.
    const timer = window.setTimeout(() => setArriving(false), 8000);
    return () => window.clearTimeout(timer);
  }, []);
  useLayoutEffect(() => {
    const marker = initialMarker.current;
    if (marker) setContinuityMounted(true);
    const resumed = resumeCoreUpdate(marker);
    if (!resumed || !marker || (marker.operation !== 'update' && marker.operation !== 'downgrade')) return;
    // A same-tab receipt supplies presentation only. Fresh Host/build status
    // still has to certify completion before the workspace can return.
    operation.current = marker.operation;
    startedId.current = marker.jobId;
    coreRef.current = { ...resumed, progressUnavailable: true };
    setCore(coreRef.current);
    setSnapshot({ state: 'checking', operation: marker.operation, supported: true, unavailable: true });
  }, []);
  const [attempt, setAttempt] = useState(0);
  // The dashboard went quiet without saying why. What was open waits behind the scene.
  const [held, setHeld] = useState(false);
  const [replaced, setReplaced] = useState(false);
  const [notStarted, setNotStarted] = useState(false);
  const [usableAfterFailure, setUsableAfterFailure] = useState(false);
  const [unsure, setUnsure] = useState(false);
  const [signInRequired, setSignInRequired] = useState(false);
  const [actionBusy, setActionBusy] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const observed = useRef(Boolean(initialMarker.current));
  const unknownSince = useRef<number | null>(null);
  const unfinishedSince = useRef<number | null>(null);
  const wasIdle = useRef(false);
  const holding = useRef(false);
  const observedReset = useRef(hasAcceptedReset() || hasAcceptedResetReceipt());
  const resetGenerations = useRef(new ResetGenerationTracker());
  const resetAuthorization = useRef(new ResetAuthorization());
  const [resetRecovery, setResetRecovery] = useState(false);
  useEffect(() => {
    if (resetRecovery) systemResetWizard.preload();
  }, [resetRecovery]);
  const [reviewReset, setReviewReset] = useState(false);
  const startedId = useRef<string | null>(null);
  useLayoutEffect(() => {
    if (!accepted || coreRef.current?.id === accepted.id) return;
    const watch = advanceCoreUpdate(null, { type: 'accepted', ...accepted });
    if (!watch) return;
    const kind = accepted.operation ?? 'update';
    observed.current = true;
    startedId.current = watch.id;
    operation.current = kind;
    coreRef.current = watch;
    setCore(watch);
    setSnapshot({ state: kind === 'downgrade' ? 'downgrading' : 'updating', operation: kind, supported: true });
    setAttempt((previous) => previous + 1);
  }, [accepted]);
  const stopFollowing = useCallback(() => {
    initialMarker.current = null;
    operation.current = null;
    startedId.current = null;
    observed.current = false;
    coreRef.current = null;
    unknownSince.current = null;
    unfinishedSince.current = null;
    setUnsure(false);
    setCore(null);
    setJob(null);
  }, []);
  // Nothing is left to follow. A page from before the operation loads again, once: without its marker the next one has nothing to wait for.
  const openOrbis = useCallback(
    (authority: OperationSnapshot) => {
      const storage = operationContinuityStorage();
      if (storage) clearOperationContinuity(storage);
      if (initialMarker.current?.phase !== 'booting' && !(storage && readOperationContinuity(storage))) {
        leaveForGood();
        window.location.replace('/');
        return;
      }
      stopFollowing();
      setSnapshot(authority);
      void revalidate.current();
    },
    [stopFollowing],
  );
  const openAnyway = async () => {
    const newest = await loadOperationStatus(true);
    if (operationAllowsDeparture(newest)) openOrbis(newest);
    else setAttempt((previous) => previous + 1);
  };
  const act = async (work: () => Promise<unknown>) => {
    setActionBusy(true);
    setActionError(null);
    try {
      await work();
      setAttempt((previous) => previous + 1);
    } catch (error) {
      setActionError(error instanceof Error ? error.message : 'Orbis did not answer. Try again.');
    } finally {
      setActionBusy(false);
    }
  };
  const updateWithoutBackup = ({ id, targetTag }: { id: string; targetTag: string }) =>
    act(async () => (await import('@/desktop/host-update-watch')).submitCoreUpdate(id, targetTag, true));
  const cancelBackup = (jobId: string) => act(() => hostRequest('cancel', { jobId }));
  const followingUpdate = Boolean(preparation || accepted || core || resumedSubmission);
  const activeKind =
    snapshot?.operation ??
    (snapshot?.state === 'restoring'
      ? 'restore'
      : snapshot?.state === 'updating'
        ? 'update'
        : snapshot?.state === 'downgrading'
          ? 'downgrade'
          : operation.current);
  const operationJob = useMemo(
    () =>
      activeKind === 'restore' && job
        ? { id: job.id, operation: 'restore' as const, status: job.status, needsRecovery: false }
        : core && (activeKind === 'update' || activeKind === 'downgrade')
          ? {
              id: core.id,
              operation: core.operation ?? 'update',
              status:
                core.phase === 'ready'
                  ? 'succeeded'
                  : core.phase === 'returned'
                    ? 'returned'
                    : core.phase === 'failed'
                      ? 'recovery-required'
                      : 'running',
              needsRecovery: core.phase === 'failed',
            }
          : null,
    [job, core, activeKind],
  );
  const bootReady = operationBootIsReady(initialMarker.current, operationJob, snapshot);
  const continuity = useOperationDeparture(
    operationJob?.status === 'rolled-back' ? null : operationJob,
    bootReady || !snapshot || snapshot.state !== 'idle' || Boolean(snapshot.unavailable),
    () => {
      if (core) rememberArrival(core.phase === 'returned' ? { reason: 'update-undone', problem: core.message } : { reason: 'update' });
    },
  );
  useEffect(() => {
    if (!visible || replaced || flying) return;
    let current = true;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const check = async (): Promise<number | undefined> => {
      const storage = operationContinuityStorage();
      const marker = storage ? readOperationContinuity(storage) : null;
      let progress: Promise<void> | undefined;
      let hostConfirmed = false;
      let progressConfirmed = false;
      let recoveringCore = false;
      let host: Promise<{ data: Awaited<ReturnType<typeof readCoreStatus>> } | { error: unknown }> | undefined;

      const observeCore = (kind: 'update' | 'downgrade', submitted?: NonNullable<typeof resumedSubmission>) => {
        host ??= readCoreStatus(controller.signal).then(
          (data) => ({ data }),
          (error: unknown) => ({ error }),
        );
        const follow = (watch: CoreUpdateWatch) => {
          if (submitted) {
            operation.current = kind;
            observed.current = true;
            setSnapshot({ state: kind === 'downgrade' ? 'downgrading' : 'updating', operation: kind, supported: true });
          }
          if (storage) {
            if (readOperationContinuity(storage)?.jobId !== watch.id) armStartedOperation(watch.id, kind, storage, Date.now(), watch.targetTag);
            rememberCoreOperation(watch, storage);
          }
          startedId.current = watch.id;
          coreRef.current = watch;
          setCore(watch);
        };
        const reviewed = submitted
          ? advanceCoreUpdate(null, { type: 'accepted', id: submitted.id, targetTag: submitted.targetTag, operation: kind })
          : null;
        if (reviewed) {
          // A submission is not acceptance. Either feed can establish the exact
          // job, even while shared status still reports idle or is unreachable.
          void host.then((result) => {
            if (!current || progressConfirmed || !('data' in result)) return;
            const { status, buildTag } = result.data;
            if (!status.available || status.job?.id !== reviewed.id || status.job.targetTag !== reviewed.targetTag) return;
            hostConfirmed = true;
            const watch = advanceCoreUpdate(reviewed, { type: 'status', status, buildTag });
            if (watch) follow({ ...watch, operation: kind });
          });
        }
        progress ??= readCoreOperationProgress(controller.signal)
          .then(async (observedProgress) => {
            const job = observedProgress.job;
            if (!current || !job) return;
            if (job.state === 'interrupted' || job.state === 'failed') setFailure(job);
            // An outcome is only final once the dashboard itself confirms it.
            // Let that same poll resolve before showing anything.
            if (!['running', 'recovering', 'interrupted'].includes(job.state)) {
              const result = await host;
              const status = result && 'data' in result ? result.data.status : null;
              if (status?.available && status.job?.id === job.id && status.job.targetTag === job.targetTag) return;
            }
            if (!current || hostConfirmed || (operation.current && operation.current !== kind)) return;
            const previous = reviewed ?? coreRef.current ?? resumeCoreUpdate(marker);
            if (previous && (previous.id !== job.id || previous.targetTag !== job.targetTag)) return;
            const seed =
              !previous && recoveringCore && job.state === 'interrupted'
                ? advanceCoreUpdate(null, { type: 'accepted', id: job.id, targetTag: job.targetTag, operation: kind })
                : previous;
            const observedWatch = observeCoreOperationProgress(seed, observedProgress);
            if (!observedWatch) return;
            progressConfirmed = true;
            follow({ ...observedWatch, operation: kind });
          })
          .catch(() => undefined);
        return host;
      };
      const known = operation.current ?? marker?.operation;
      let shared: OperationSnapshot | undefined;
      if (resumedSubmission && !coreRef.current) {
        const result = await observeCore(resumedSubmission.operation, resumedSubmission);
        await progress;
        if (!current) return;
        if (!coreRef.current) {
          const refused = 'error' in result && result.error instanceof OperationSessionUnavailable;
          shared = await loadOperationStatus(true);
          const reported = 'data' in result && result.data.status.available;
          let over =
            !refused &&
            !(reported && coreJobIsActive(result.data.status.job)) &&
            submissionHadItsChance(resumedSubmission) &&
            operationAllowsDeparture(shared) &&
            (await controllerIsReady(controller.signal));
          if (over) {
            shared = await loadOperationStatus(true);
            over = operationAllowsDeparture(shared);
          }
          if (!current) return;
          if (over && !reported) {
            forgetSubmittedCoreUpdate(resumedSubmission.id);
            setReloaded(null);
            openOrbis(shared);
            return leavingPatience;
          }
          setNotStarted(over);
          setSignInRequired(refused);
          if (refused) setSnapshot(shared);
        }
        if (shared?.state !== 'resetting') return 1000;
      }
      if (known === 'update' || known === 'downgrade') observeCore(known);
      shared ??= await loadOperationStatus(attempt > 0);
      if (!current) return;
      const unexplained = ({ state, operation: reported }: OperationSnapshot) =>
        wasIdle.current && state === 'checking' && !reported && !marker && !observedReset.current && !coreRef.current;
      // A single missed background poll is not worth interrupting anyone.
      if (unexplained(shared) && !holding.current) {
        shared = await loadOperationStatus(true);
        if (!current) return;
      }
      if (unexplained(shared)) {
        const found = await readCoreOperationProgress(controller.signal).catch(() => null);
        if (!current) return;
        const watch = found && observeCoreOperationProgress(null, found);
        holding.current = !watch;
        setHeld(!watch);
        if (watch) {
          const storage = operationContinuityStorage();
          if (storage) armStartedOperation(watch.id, 'update', storage, Date.now(), watch.targetTag);
          observed.current = true;
          operation.current = 'update';
          startedId.current = watch.id;
          coreRef.current = watch;
          setCore(watch);
          setSnapshot({ state: 'updating', operation: 'update', supported: true });
        }
        return 1500;
      }
      if (shared.state === 'resetting' || hasAcceptedReset() || hasAcceptedResetReceipt() || resetGenerations.current.observe(shared)) {
        observedReset.current = true;
        beginResetStartup('accepted');
      }
      let next = await confirmResetSnapshot(shared, observedReset.current);
      if (!current) return;
      if (holding.current && !observedReset.current && next.state === 'idle') {
        const owned = await workspaceStillOwned(controller.signal).catch(() => null);
        if (!current) return;
        if (owned === null) return 1500;
        if (!owned) {
          setReplaced(true);
          return;
        }
        void revalidate.current();
      }
      wasIdle.current = operationAllowsDeparture(shared);
      holding.current = false;
      setHeld(false);
      if (next.state === 'resetting') observedReset.current = true;
      if (observedReset.current) {
        const prompt = resetAuthorization.current.observe(next);
        if (prompt !== undefined) {
          setResetRecovery(prompt);
          setReviewReset(false);
        }
      }
      if (observedReset.current && next.state === 'idle' && next.supported && !next.unavailable) {
        releaseResetSky();
        const remaining = remainingResetSky();
        if (remaining > 0 && document.querySelector('.reset-sky')) {
          // Recheck authority after the fade instead of navigating on a stale report.
          return remaining;
        }
        if (openResetOnboarding(next)) return;
      }
      if (!observedReset.current && readResetStartupPhase() === 'accepted' && operationAllowsDeparture(next)) completeResetStartup();
      if (next.state !== 'idle') observed.current = true;
      const kind =
        next.operation ??
        (next.state === 'restoring'
          ? 'restore'
          : next.state === 'updating'
            ? 'update'
            : next.state === 'downgrading'
              ? 'downgrade'
              : (operation.current ?? marker?.operation));
      recoveringCore = next.state === 'recovery' && (next.operation === 'update' || next.operation === 'downgrade');
      if (kind && operation.current && kind !== operation.current) {
        startedId.current = null;
        coreRef.current = null;
        setCore(null);
        setJob(null);
      }
      if (kind) operation.current = kind;
      if (next.state !== 'idle') setSnapshot((previous) => (sameOperationSnapshot(previous, next) ? previous : next));
      const authority = next;
      let nothingToFollow = false;
      let unknown = false;
      let cannotTell = false;
      let failed = false;
      let hidden = false;
      if (observed.current && kind === 'restore') {
        let record = await readRestoreJob();
        hidden = record === undefined;
        const id = startedId.current ?? [marker, initialMarker.current].find((known) => known?.operation === 'restore')?.jobId;
        if (hidden && id) record = await readRestoreProgress(id);
        if (!current) return;
        if (record && [marker, initialMarker.current].some((known) => known?.operation === 'restore' && known.jobId === record.id))
          startedId.current = record.id;
        if (record?.status === 'running' && storage && armStartedOperation(record.id, 'restore', storage)) startedId.current = record.id;
        const ended = record?.status === 'succeeded' || record?.status === 'rolled-back';
        const own = ended && record?.id === startedId.current;
        nothingToFollow = record === null || (ended && !own);
        unknown = own && record?.status === 'succeeded';
        cannotTell = record === undefined;
        if (record?.status === 'running' && operationAllowsDeparture(next))
          next = { state: 'restoring', operation: 'restore', supported: true, progress: record.percent ?? undefined };
        else if (next.state === 'idle' && (!own || !operationAllowsDeparture(next))) next = { state: 'checking', supported: true, unavailable: true };
        if (record !== undefined || next.state !== authority.state) setJob(record ?? null);
      } else if (observed.current && (kind === 'update' || kind === 'downgrade')) {
        try {
          const result = await observeCore(kind);
          if ('error' in result) throw result.error;
          const { status, buildTag } = result.data;
          if (!current) return;
          if (!status.available) throw new Error('Host status is unavailable.');
          hostConfirmed = true;
          setSignInRequired(false);
          let watch = coreRef.current ?? resumeCoreUpdate(marker);
          if (watch && marker?.jobId === watch.id && marker.operation === kind) startedId.current = watch.id;
          if (status.job && coreJobIsActive(status.job) && watch?.id !== status.job.id) watch = null;
          if (
            !watch &&
            status.job &&
            validCoreUpdate(status.job.id, status.job.targetTag) &&
            ((marker?.operation === kind && marker.jobId === status.job.id) || (recoveringCore && status.job.state === 'interrupted'))
          ) {
            watch = advanceCoreUpdate(null, { type: 'accepted', id: status.job.id, targetTag: status.job.targetTag, operation: kind });
            startedId.current = status.job.id;
          }
          watch = advanceCoreUpdate(watch, { type: 'status', status, buildTag });
          if (watch) watch = { ...watch, operation: kind };
          const unfinished = watch && coreUpdateUnfinished(watch, status, buildTag);
          unfinishedSince.current = unfinished ? (unfinishedSince.current ?? performance.now()) : null;
          if (
            watch &&
            unfinished &&
            performance.now() - (unfinishedSince.current ?? Number.POSITIVE_INFINITY) >= (unfinished.settled ? unknownPatience : updatePatience)
          )
            watch = { ...watch, phase: 'failed', message: unfinished.message };
          failed = watch?.phase === 'failed';
          unknown = !failed && (!status.job || (!coreJobIsActive(status.job) && status.job.id !== startedId.current));
          if (status.job && coreJobIsActive(status.job) && watch) {
            startedId.current = status.job.id;
            if (storage && (!marker || marker.jobId !== watch.id)) armStartedOperation(watch.id, kind, storage, Date.now(), watch.targetTag);
          }
          if (watch && storage) rememberCoreOperation(watch, storage);
          if (next.state === 'idle' && watch && ['ready', 'returned'].includes(watch.phase)) {
            next = await loadOperationStatus(true);
            if (!current) return;
            if (operationAllowsDeparture(next) && !(await controllerIsReady(controller.signal))) {
              next = { state: 'checking', supported: true, unavailable: true };
            }
            if (!current) return;
          }
          if (
            next.state === 'idle' &&
            (!operationAllowsDeparture(next) || !watch || watch.id !== startedId.current || !['ready', 'returned'].includes(watch.phase))
          )
            next = watch?.phase === 'failed' ? { state: 'recovery', supported: true } : { state: 'checking', supported: true, unavailable: true };
          coreRef.current = watch;
          setCore(watch);
        } catch (error) {
          if (current) {
            if (!(error instanceof OperationSessionUnavailable)) await progress;
            if (!current) return;
            const previous = coreRef.current ?? resumeCoreUpdate(marker);
            const watch = progressConfirmed ? previous : advanceCoreUpdate(previous, { type: 'unavailable' });
            coreRef.current = watch;
            setCore(watch);
            let needsSignIn =
              error instanceof OperationSessionUnavailable && operationAllowsDeparture(next) && (await controllerIsReady(controller.signal));
            if (needsSignIn) {
              next = await loadOperationStatus(true);
              needsSignIn = operationAllowsDeparture(next);
            }
            if (!current) return;
            setSignInRequired(needsSignIn);
            failed = watch?.phase === 'failed';
            cannotTell = !needsSignIn && !failed && !(progressConfirmed && !watch?.progressUnavailable);
            if (next.state === 'idle' && !needsSignIn) next = { state: 'checking', supported: true, unavailable: true };
          }
        }
      }
      if (!current) return;
      const ready =
        (nothingToFollow || unknown || cannotTell || failed) && operationAllowsDeparture(authority) && (await controllerIsReady(controller.signal));
      if (!current) return;
      unknownSince.current = ready && unknown ? (unknownSince.current ?? performance.now()) : null;
      if (ready && (nothingToFollow || performance.now() - (unknownSince.current ?? Number.POSITIVE_INFINITY) >= unknownPatience)) {
        const newest = await loadOperationStatus(true);
        if (!current) return;
        if (!operationAllowsDeparture(newest)) return 500;
        openOrbis(newest);
        return observed.current ? leavingPatience : 3000;
      }
      setUsableAfterFailure(ready && failed);
      setUnsure(ready && cannotTell);
      setSnapshot((previous) => (sameOperationSnapshot(previous, next) ? previous : next));
      return next.state === 'idle'
        ? 3000
        : next.state === 'resetting' && next.stage !== 'recovering'
          ? 500
          : kind === 'update' || kind === 'downgrade'
            ? 1000
            : hidden
              ? publicPace
              : 1500;
    };
    const run = async () => {
      const delay = await check().catch(() => 1500);
      if (current && delay !== undefined) timer = setTimeout(run, delay);
    };
    void run();
    return () => {
      current = false;
      controller.abort();
      clearTimeout(timer);
    };
  }, [visible, attempt, resumedSubmission, replaced, flying, openOrbis]);
  useEffect(() => {
    const refresh = () => {
      if (document.visibilityState !== 'hidden') setAttempt((previous) => previous + 1);
    };
    for (const event of [clientStatusHintEvent, 'focus', 'online', 'pageshow']) window.addEventListener(event, refresh);
    return () => {
      for (const event of [clientStatusHintEvent, 'focus', 'online', 'pageshow']) window.removeEventListener(event, refresh);
    };
  }, []);
  // Leave only once the old workspace is gone, so its unsaved work cannot hold the page.
  useEffect(() => {
    if (!replaced) return;
    leaveForGood();
    window.location.replace('/');
  }, [replaced]);
  const authRoute = pathname === '/login' || pathname === '/reset-password';
  useEffect(() => {
    if (!signInRequired || !snapshot || !operationAllowsDeparture(snapshot) || authRoute) return;
    const storage = operationContinuityStorage();
    if (storage) clearOperationContinuity(storage);
    leaveForGood();
    window.location.replace('/login');
  }, [signInRequired, snapshot, authRoute]);
  useEffect(() => {
    if (snapshot?.state !== 'idle') {
      released.current = false;
      return;
    }
    if (job?.status === 'rolled-back') return;
    if (observed.current && !released.current) {
      released.current = true;
      void revalidator.revalidate();
    }
  }, [snapshot?.state, job?.status, revalidator]);
  useEffect(() => {
    // Retire only this verified post-reload watch. A later outage must not
    // send the dashboard back to the previous update's progress screen.
    const arrived = core ?? job;
    if (!bootReady || !arrived || arrived.id !== startedId.current || core !== coreRef.current) return;
    const storage = operationContinuityStorage();
    const marker = storage && readOperationContinuity(storage);
    if (storage && marker?.jobId === arrived.id && marker.operation === operation.current) {
      clearOperationContinuity(storage);
      setVerifiedArrival(core?.phase === 'ready' && !readOperationContinuity(storage));
    }
    stopFollowing();
  }, [bootReady, core, job, stopFollowing]);
  const requestAction = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!job || actionBusy) return;
    const form = event.currentTarget;
    const values = new FormData(form);
    const password = values.get('password');
    const code = values.get('totpCode');
    if (!job.canCancel) return;
    if (typeof password !== 'string' || !password || password.length > 1024 || (code && (typeof code !== 'string' || !/^\d{6}$/.test(code)))) {
      setActionError('Enter your current account password and authentication code if enabled.');
      return;
    }
    setActionBusy(true);
    setActionError(null);
    form.reset();
    try {
      await restoreStatusRequest(`/restores/${job.id}/cancel`, 'POST', { password, ...(code ? { totpCode: code } : {}) });
      setConfirming(false);
      setAttempt((value) => value + 1);
    } catch (error) {
      setActionError(error instanceof Error ? error.message : 'The request could not be confirmed. Check status before retrying.');
    } finally {
      setActionBusy(false);
    }
  };
  const continueRollback = async () => {
    if (!job || job.status !== 'rolled-back' || job.id !== startedId.current || actionBusy) return;
    setActionBusy(true);
    setActionError(null);
    try {
      const known = (await readRestoreJob()) ?? (await readRestoreProgress(job.id));
      if (known?.id !== job.id || known.status !== 'rolled-back') throw new Error('The restore result could not be confirmed. Check again.');
      const fresh = await readOperationStatus();
      if (!rollbackCanContinue(known, startedId.current, fresh)) throw new Error('The server is still checking the restore. Try again.');
      const storage = operationContinuityStorage();
      if (storage) clearMatchingRestoreContinuity(job.id, storage);
      stopFollowing();
      setSnapshot(fresh);
      setAttempt((value) => value + 1);
      void revalidator.revalidate();
    } catch (error) {
      setActionError(error instanceof Error ? error.message : 'The restore result could not be confirmed. Check again.');
    } finally {
      setActionBusy(false);
    }
  };
  const matchingTerminal = Boolean(
    operationJob &&
      operationJob.id === startedId.current &&
      !operationJob.needsRecovery &&
      ['succeeded', 'rolled-back', 'returned'].includes(operationJob.status),
  );
  const showChildren =
    !replaced &&
    (flying ||
      (signInRequired && authRoute && snapshot && operationAllowsDeparture(snapshot)) ||
      (!signInRequired && operationShowsContent(snapshot, authRoute, matchingTerminal && !bootReady, continuity.departing)));
  const server = (held ? null : snapshot) ?? { state: 'checking' as const, supported: true };
  const waiting = operationIsWaiting(server);
  // Match the shipped startup tree until the same-tab receipt has mounted on the client.
  const pendingPreparation = core ? null : (preparation ?? (resumedSubmission && { ...resumedSubmission, submitted: true }));
  const checkingArrival =
    arriving &&
    !signInRequired &&
    !pendingPreparation &&
    (!snapshot || snapshot.state === 'checking' || snapshot.state === 'idle') &&
    (!activeKind || activeKind === initialMarker.current?.operation) &&
    (!core || (core.id === initialMarker.current?.jobId && core.phase !== 'failed' && core.outcome !== 'interrupted'));
  // Keep the prerendered loader mounted when the first status check clears.
  // Only the route content waits for permission to enter the workspace.
  const pendingScene =
    !snapshot && !checkingArrival
      ? operationUsesSpace(snapshot, Boolean(operation.current ?? (continuityMounted && initialMarker.current?.operation)))
        ? 'setup'
        : 'workspace'
      : undefined;
  useEffect(() => {
    if (arriving && (showChildren || !checkingArrival)) setArriving(false);
  }, [arriving, showChildren, checkingArrival]);
  const refused = core
    ? undefined
    : (lostReply?.rejected ?? (notStarted && resumedSubmission ? 'Orbis never received it. Check Updates and try again.' : undefined));
  const checkingSubmission = !core && resumedSubmission && !refused;
  const kind = pendingPreparation?.operation ?? (pendingPreparation ? 'update' : (activeKind ?? 'restore'));
  const restoration = kind === 'restore' && job && server.state === 'idle' && matchingTerminal ? restorePresentation(job, false) : undefined;
  const cached = core?.phase === 'downloading' && core.download?.alreadyCached;
  const corePhase = cached ? 'preparing' : core?.outcome === 'interrupted' || core?.outcome === 'no-backup' ? core.outcome : core?.phase;
  const coreStage = corePhase ? coreUpdateTitle(corePhase, core?.operation) : undefined;
  const reconnecting = core ? core.phase !== 'failed' && core.progressUnavailable === true : waiting;
  const unreadable = useUnreadableAddress();
  /** Orbis is away because of a restore this page knows. */
  const replacing = reconnecting && !core && !pendingPreparation && activeKind === 'restore';
  const newAddress = held && !core && !pendingPreparation ? unreadable : null;
  const overdue = useOverdue(reconnecting || Boolean(checkingSubmission), followingUpdate ? updatePatience : outagePatience);
  const doubtful = useOverdue(unsure, outagePatience);
  const download =
    (!cached && core?.phase === 'downloading') || (core?.phase === 'updating' && core.download?.phase === 'extracting') ? core.download : undefined;
  const automaticReturn = core?.phase === 'recovering' || core?.phase === 'returned';
  const hostRecovery = server.state === 'recovery' && !automaticReturn && !job;
  const interrupted = kind !== 'restore' && core?.phase === 'failed';
  const noBackup = interrupted && core?.outcome === 'no-backup';
  const backingUp = core?.phase === 'backing-up' && !reconnecting;
  const recoveryLink = (
    <Button asChild>
      <a href="/recovery/">Open Sentinel</a>
    </Button>
  );
  const backToUpdates = resumedSubmission ? (
    <Button
      variant={lostReply?.noBackup ? 'outline' : undefined}
      onClick={() => {
        forgetSubmittedCoreUpdate(resumedSubmission.id);
        setReloaded(null);
        setNotStarted(false);
      }}
    >
      Back to Updates
    </Button>
  ) : undefined;
  const terminalHelp = (
    <p className="recovery-terminal">
      On the server, run <code>orbis</code> to recover and start Orbis.
    </p>
  );
  const report = interrupted && core && failure?.id === core.id && failure.targetTag === core.targetTag ? failure : null;
  const recoveryStatus = kind === 'restore' ? 'Orbis couldn’t finish the operation.' : interrupted ? coreStage : 'Checking recovery';
  const stageStatus =
    server.stage === 'verifying' && kind !== 'restore' ? coreUpdateTitle('checking', kind) : server.stage && stageCopy[server.stage];
  const status =
    restoration?.status ??
    (server.state === 'recovery' && !automaticReturn
      ? recoveryStatus
      : kind !== 'restore' && core
        ? coreStage
        : (stageStatus ?? (server.state === 'restoring' ? 'Restoring your server' : 'Checking system operation')));
  let progressStatus = download || backingUp ? undefined : status;
  let progressDetail =
    actionError ??
    (interrupted ? core?.message || 'Open Sentinel to see what happened.' : undefined) ??
    (core?.phase === 'recovering' ? 'Orbis will reopen automatically.' : undefined) ??
    (core && core.outcome !== 'interrupted' && ['failed', 'returned', 'updating', 'preparing', 'backing-up'].includes(core.phase)
      ? core.message || undefined
      : undefined) ??
    (job && job.status !== 'succeeded' ? job.message : undefined) ??
    (hostRecovery && kind === 'restore' ? 'Open Sentinel to check what happened and recover Orbis.' : undefined);
  if (refused) {
    progressStatus = kind === 'downgrade' ? 'Downgrade couldn’t start' : 'Update couldn’t start';
    progressDetail = refused;
  } else if (pendingPreparation) {
    const suspending = pendingPreparation.submitted && kind === 'update' && preparation;
    progressStatus = suspending ? 'Suspending Orbis' : coreUpdateTitle('preparing', pendingPreparation.operation);
    progressDetail = checkingSubmission
      ? 'Checking update status.'
      : pendingPreparation.submitted && !suspending
        ? 'Waiting to start.'
        : preparingUpdateDetail;
  } else if (reconnecting) {
    progressStatus = core && !download ? coreStage : undefined;
    progressDetail = core
      ? undefined
      : replacing
        ? 'Restarting Orbis.'
        : held
          ? 'Orbis will continue where you left off.'
          : 'Orbis will reload automatically.';
  }
  if (overdue) progressDetail = 'This is taking longer than usual.';
  if (doubtful) {
    progressStatus = `Orbis cannot see whether the ${kind} is still running.`;
    progressDetail = 'If it is, changes you make now can be lost.';
  }
  if (newAddress) {
    progressDetail = `This page cannot reach ${newAddress} yet. Open it yourself.`;
    if (newAddress.startsWith('https:')) progressDetail += ' If your browser warns about the certificate, accept it there.';
  }
  const title =
    restoration?.title ??
    (kind !== 'restore' && core
      ? orbisUpdateHeading(core.phase === 'returned' ? core.returnedTag : core.targetTag)
      : server.state === 'recovery'
        ? 'Orbis recovery'
        : kind === 'update'
          ? 'Updating Orbis'
          : kind === 'downgrade'
            ? 'Downgrading Orbis'
            : server.state === 'checking' && !operation.current
              ? 'Checking server'
              : 'Restoring');
  const resetting =
    resetPhase === 'accepted' || (resetPhase === 'handoff' && observedReset.current) || resetSceneVisible(snapshot, observedReset.current);
  const sceneOpen = !flying && (Boolean(pendingPreparation) || held || (!showChildren && !checkingArrival && snapshot !== null));
  const undone = core?.phase === 'recovering' || core?.phase === 'returned';
  // Whenever somebody has to read or decide something, the screen of Orbis stands alone.
  const cover: CoverState | null =
    sceneOpen &&
    !resetting &&
    !refused &&
    !interrupted &&
    !doubtful &&
    !hostRecovery &&
    kind !== 'restore' &&
    (core || pendingPreparation || ['updating', 'downgrading'].includes(server.state))
      ? {
          template: 'shutdown',
          reason: undone ? 'update-undone' : 'update',
          target: 'orbis',
          step: progressStatus ?? coreStage ?? title,
          progress: download?.totalBytes ? (download.currentBytes / download.totalBytes) * 100 : core?.percent,
          problem: (undone && core?.message) || (overdue ? 'This is taking longer than usual.' : undefined),
        }
      : null;
  const outage: CoverState | null =
    sceneOpen && reconnecting && !resetting && !core && !pendingPreparation && !activeKind && !job && !newAddress
      ? {
          template: 'shutdown',
          reason: 'reconnect',
          target: 'orbis',
          step: 'Reconnecting to Orbis',
          problem: overdue ? 'Orbis does not answer yet. This page opens it as soon as it does.' : undefined,
        }
      : null;
  useSessionCover(cover);
  useSessionCover(outage, { played: true });
  const covering = cover ?? outage;
  const covered = covering !== null;
  const coverStep = covering?.problem ?? covering?.step;
  const themed = useThemed();
  const resetReview = reviewReset ? (
    <ErrorBoundary fallback={<p role="alert">Reset review could not be loaded. Reload the page or open Sentinel.</p>}>
      <Suspense fallback={null}>
        <SystemResetWizard open recovery onClose={() => setReviewReset(false)} />
      </Suspense>
    </ErrorBoundary>
  ) : null;
  const onlyWaits = sceneOpen && waiting && !core && !overdue && !newAddress && !resetting && !refused;
  const holds = covered || onlyWaits;
  useLayoutEffect(() => (holds ? holdFirstScreen() : undefined), [holds]);
  useLayoutEffect(() => {
    if (coverStep) tellFirstScreen(coverStep);
  }, [coverStep]);
  if (resetting)
    return themed ? (
      <>
        <RecoveryScene
          open={!reviewReset}
          active={!resetRecovery}
          title={resetRecovery ? 'Reset paused' : 'Resetting Orbis'}
          status={resetRecovery ? undefined : (snapshot?.resetLabel ?? stageCopy.resetting)}
          detail={resetRecovery ? 'Confirm your original account choice to continue.' : undefined}
          progress={snapshot?.state === 'resetting' ? snapshot.progress : undefined}
          actions={
            resetRecovery ? (
              <>
                <Button onPointerEnter={systemResetWizard.preload} onFocus={systemResetWizard.preload} onClick={() => setReviewReset(true)}>
                  Review reset
                </Button>
                {recoveryLink}
              </>
            ) : undefined
          }
        />
        {resetReview}
      </>
    ) : (
      <>
        {resetRecovery ? (
          <div className="reset-interrupted">
            <h1>Reset paused</h1>
            <p>Confirm your original account choice to continue.</p>
            <div>
              <button
                type="button"
                onPointerEnter={systemResetWizard.preload}
                onFocus={systemResetWizard.preload}
                onClick={() => setReviewReset(true)}
              >
                Review reset
              </button>
              <a href="/recovery/">Open Sentinel</a>
            </div>
            {resetReview}
          </div>
        ) : (
          <StartupSurface
            overlay
            initial
            setupSpace
            resetLabel={snapshot?.resetLabel}
            progress={snapshot?.state === 'resetting' ? snapshot.progress : undefined}
          />
        )}
      </>
    );
  return (
    <>
      {showChildren || checkingArrival || pendingScene ? (
        <OperationStartupContext.Provider value={observed.current ? operation.current : null}>
          <StartupBoundary pendingScene={pendingScene} verifiedArrival={Boolean(verifiedArrival && showChildren)}>
            <WindowVisibilityContext.Provider value={!held || flying}>{showChildren ? children : null}</WindowVisibilityContext.Provider>
          </StartupBoundary>
        </OperationStartupContext.Provider>
      ) : null}
      <RecoveryScene
        open={sceneOpen}
        title={
          pendingPreparation
            ? orbisUpdateHeading(pendingPreparation.targetTag)
            : replacing
              ? 'Restoring'
              : reconnecting && !core && !doubtful
                ? 'Reconnecting to Orbis'
                : title
        }
        status={progressStatus}
        variant={reconnecting && !core && !pendingPreparation && !replacing ? 'restart' : kind}
        detail={progressDetail}
        progress={
          !waiting && kind === 'restore'
            ? (restoration?.progress ?? (job?.status === 'running' ? restorePresentation(job, false).progress : server.progress))
            : undefined
        }
        stages={
          kind !== 'restore' && !interrupted && !refused ? (
            <UpdateStages phase={pendingPreparation ? 'preparing' : (core?.phase ?? server.stage ?? 'preparing')} />
          ) : null
        }
        progressContent={
          noBackup ? undefined : interrupted && core ? (
            <dl part="facts" className="recovery-report">
              <dt part="facts.name">Last step</dt>
              <dd part="facts.value">{report?.phase ? report.phase.replaceAll('-', ' ') : 'Not recorded'}</dd>
              <dt part="facts.name">Stop code</dt>
              <dd part="facts.value">
                {[report?.phase, report?.state ?? core.outcome ?? core.phase].filter(Boolean).join('-').replaceAll('-', '_').toUpperCase()}
              </dd>
              <dt part="facts.name">Update ID</dt>
              <dd part="facts.value">{core.id}</dd>
            </dl>
          ) : download ? (
            <UpdateDownloadProgress value={download} />
          ) : backingUp ? (
            <UpdateBackupProgress percentage={core.percent} />
          ) : undefined
        }
        active={
          !refused &&
          !interrupted &&
          (Boolean(pendingPreparation) ||
            reconnecting ||
            (core ? !['failed', 'returned'].includes(core.phase) : ['restoring', 'updating', 'downgrading'].includes(server.state)))
        }
        departing={continuity.departing}
        indicator={
          server.stage === 'restarting' || (core && ['starting', 'checking', 'ready', 'returned'].includes(core.phase)) ? 'restart' : 'progress'
        }
        actions={
          newAddress ? (
            <Button asChild>
              <a href={newAddress} target="_blank" rel="noreferrer">
                Open new address
              </a>
            </Button>
          ) : refused && resumedSubmission && lostReply?.noBackup ? (
            <>
              <Button intent="primary" onClick={() => void updateWithoutBackup(resumedSubmission)}>
                Update without backup
              </Button>
              {backToUpdates}
            </>
          ) : refused ? (
            backToUpdates
          ) : noBackup && core ? (
            <>
              <Button intent="primary" disabled={actionBusy} onClick={() => void updateWithoutBackup(core)}>
                Update without backup
              </Button>
              <Button variant="outline" disabled={!usableAfterFailure} onClick={() => void openAnyway()}>
                Back to Updates
              </Button>
            </>
          ) : backingUp ? (
            <Button variant="outline" disabled={actionBusy} onClick={() => void cancelBackup(core.id)}>
              Cancel
            </Button>
          ) : interrupted || hostRecovery || overdue || doubtful ? (
            <>
              {recoveryLink}
              {(interrupted && usableAfterFailure) || doubtful ? (
                <Button variant="outline" onClick={() => void openAnyway()}>
                  {interrupted ? 'Continue' : 'Continue anyway'}
                </Button>
              ) : null}
              {overdue || doubtful ? null : terminalHelp}
            </>
          ) : kind === 'restore' && job ? (
            <>
              {job.canCancel && !reconnecting ? (
                <Button
                  variant="outline"
                  onClick={() => {
                    setActionError(null);
                    setConfirming(true);
                  }}
                >
                  Stop restore
                </Button>
              ) : null}
              {matchingTerminal && !continuity.departing && job.status === 'rolled-back' ? (
                <Button disabled={actionBusy} onClick={() => void continueRollback()}>
                  Continue
                </Button>
              ) : null}
            </>
          ) : undefined
        }
      />
      <Dialog
        open={confirming}
        onOpenChange={(open) => {
          if (!open && !actionBusy) setConfirming(false);
        }}
      >
        <DialogContent
          size="sm"
          className="operation-auth-dialog"
          closeDisabled={actionBusy}
          onEscapeKeyDown={(event) => {
            if (actionBusy) event.preventDefault();
          }}
        >
          <DialogHeader>
            <DialogTitle>Stop restore</DialogTitle>
          </DialogHeader>
          <form onSubmit={requestAction}>
            <p>Confirm with your current account password.</p>
            <Input
              label="Current account password"
              name="password"
              type="password"
              autoComplete="current-password"
              required
              maxLength={1024}
              disabled={actionBusy}
            />
            <Input
              label="Authentication code if enabled"
              name="totpCode"
              inputMode="numeric"
              autoComplete="one-time-code"
              pattern="[0-9]{6}"
              maxLength={6}
              disabled={actionBusy}
            />
            {actionError ? <p role="alert">{actionError}</p> : null}
            <footer>
              <Button type="button" variant="outline" disabled={actionBusy} onClick={() => setConfirming(false)}>
                Back
              </Button>
              <Button type="submit" disabled={actionBusy}>
                Stop
              </Button>
            </footer>
          </form>
        </DialogContent>
      </Dialog>
    </>
  );
}
