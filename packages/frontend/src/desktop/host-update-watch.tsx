import { dashboardFetch } from '@/lib/dashboard-session-transport';
import { createContext, useContext, useEffect, useMemo, useRef, useState, type PropsWithChildren } from 'react';
import { useIsMutating, useQuery, useQueryClient } from '@tanstack/react-query';
import { useAppContext } from '@/context/app-context';
import { useWindowVisible } from './window-visibility';
import { coreUpdateRequestPending, forgetAcceptedCoreUpdate, publishAcceptedCoreUpdate, useAcceptedCoreUpdate } from './core-update-request';
import { observeCoreOperationProgress, readCoreOperationProgress } from './core-operation-progress';
import {
  armStartedOperation,
  readOperationContinuity,
  rememberCoreOperation,
  operationContinuityStorage,
} from '@/components/recovery-progress/operation-continuity';
import { useOperationDeparture } from '@/components/recovery-progress/use-operation-departure';
import { hostPackageInventoryOptions } from './host-package-inventory';
import { installedOrbisBuildOptions } from './orbis-release';
import {
  advanceCoreUpdate,
  coreJobIsActive,
  coreWatchIsActive,
  validCoreUpdate,
  type CoreUpdateStatus,
  type CoreUpdateWatch,
  type CoreUpdateOperation,
} from './core-update-state';

export type PackageUpdateJob = {
  id: string;
  kind?: 'refresh' | 'setup' | 'smart-tools';
  state: 'queued' | 'running' | 'complete' | 'failed' | 'interrupted';
  operationCount?: number;
  startedAt?: number;
  createdAt: number;
  message?: string;
  rebootRequired?: boolean;
};
type PackageUpdateStatus = { available: boolean; job: PackageUpdateJob | null };
export type ServerRestartStatus = {
  available: boolean;
  reason?: string;
  rebootRequired?: boolean;
  job: { id: string; state: 'restarting' | 'complete' | 'failed'; createdAt: number; finishedAt?: number; message: string } | null;
};
export const serverRestartQueryKey = ['orbis-host-restart'] as const;
let updatePending = false;
export const coreUpdateIsPending = () => updatePending || coreUpdateRequestPending();

export function rememberAcceptedCoreUpdate(id: string, targetTag: string, operation: CoreUpdateOperation = 'update') {
  if (!validCoreUpdate(id, targetTag)) return;
  const storage = operationContinuityStorage();
  if (storage) armStartedOperation(id, operation, storage, Date.now(), targetTag);
  updatePending = true;
  publishAcceptedCoreUpdate({ id, targetTag, operation });
}

async function readHost<T>(path: string, signal: AbortSignal): Promise<T> {
  const response = await dashboardFetch(`/api/host-updates/${path}`, {
    credentials: 'same-origin',
    cache: 'no-store',
    redirect: 'error',
    signal: AbortSignal.any([signal, AbortSignal.timeout(12_000)]),
  });
  if (!response.ok) throw new Error('Host update status is unavailable');
  return response.json();
}
const refreshStorageKey = 'orbis-core-refreshed-jobs-v1';
const refreshedInThisPage = new Set<string>();
function readRefreshedJobs() {
  const ids = new Set(refreshedInThisPage);
  try {
    const raw = sessionStorage.getItem(refreshStorageKey);
    const saved: unknown = raw && raw.length < 2048 ? JSON.parse(raw) : null;
    if (Array.isArray(saved)) for (const id of saved.slice(-16)) if (typeof id === 'string' && /^[a-f0-9-]{36}$/i.test(id)) ids.add(id);
  } catch {
    /* A blocked session cache still has the in-page guard. */
  }
  return ids;
}
function recordRefresh(id: string) {
  refreshedInThisPage.add(id);
  const saved = [...readRefreshedJobs(), id];
  try {
    sessionStorage.setItem(refreshStorageKey, JSON.stringify([...new Set(saved)].slice(-16)));
  } catch {
    /* The in-page guard is already recorded. */
  }
}

type HostUpdateContextValue = {
  watch: CoreUpdateWatch | null;
  departing: boolean;
  core: CoreUpdateStatus | undefined;
  packageJob: PackageUpdateJob | null;
  restart: ServerRestartStatus | undefined;
  restartError: boolean;
  unavailable: boolean;
};
const HostUpdateContext = createContext<HostUpdateContextValue>({
  watch: null,
  departing: false,
  core: undefined,
  packageJob: null,
  restart: undefined,
  restartError: false,
  unavailable: false,
});

export function HostUpdateProvider({ children, suspended = false }: PropsWithChildren<{ suspended?: boolean }>) {
  const { user } = useAppContext();
  const queryClient = useQueryClient();
  const visible = useWindowVisible();
  const accepted = useAcceptedCoreUpdate();
  const watchRef = useRef<CoreUpdateWatch | null>(null);
  const [watch, setWatch] = useState<CoreUpdateWatch | null>(null);
  const enabled = !suspended && visible && user.operator === true;
  const active = coreWatchIsActive(watch);
  const operationJob = useMemo(
    () =>
      watch && !watch.refreshIssued
        ? {
            id: watch.id,
            operation: watch.operation ?? 'update',
            status:
              watch.phase === 'ready'
                ? 'succeeded'
                : watch.phase === 'returned'
                  ? 'returned'
                  : watch.phase === 'failed'
                    ? 'recovery-required'
                    : 'running',
            needsRecovery: watch.phase === 'failed',
          }
        : null,
    [watch],
  );
  const continuity = useOperationDeparture(operationJob, operationJob?.status === 'returned', (id) => {
    recordRefresh(id);
    forgetAcceptedCoreUpdate(id);
  });
  const core = useQuery({
    queryKey: ['orbis-host-update-status'],
    queryFn: ({ signal }) => readHost<CoreUpdateStatus>('status', signal),
    enabled,
    staleTime: 3000,
    retry: false,
    refetchInterval: (query) => (active || coreJobIsActive(query.state.data?.job) ? 1500 : 30_000),
    refetchIntervalInBackground: false,
  });
  const independent = useQuery({
    queryKey: ['orbis-core-operation-progress'],
    queryFn: ({ signal }) => readCoreOperationProgress(signal),
    enabled: enabled && (active || accepted !== null),
    retry: false,
    refetchInterval: 1000,
  });
  const checkingReturn = Boolean(
    watch && (core.data?.job?.state === 'rolled-back' || (core.data?.job?.state === 'failed' && core.data.job.phase === 'aborted')),
  );
  // Warm the same read-only inventory the Updates page observes, without starting a package refresh.
  const warmInventory = enabled && !active && core.data?.available && !coreJobIsActive(core.data.job);
  useEffect(() => {
    if (warmInventory) void queryClient.prefetchQuery(hostPackageInventoryOptions());
  }, [queryClient, warmInventory]);
  const packages = useQuery({
    queryKey: ['orbis-host-package-job'],
    queryFn: ({ signal }) => readHost<PackageUpdateStatus>('packages/job', signal),
    enabled,
    staleTime: 1500,
    retry: false,
    refetchInterval: (query) => (['queued', 'running'].includes(query.state.data?.job?.state ?? '') ? 1500 : 30_000),
    refetchIntervalInBackground: false,
  });
  const restart = useQuery({
    queryKey: serverRestartQueryKey,
    queryFn: async ({ signal }) => {
      const status = await readHost<ServerRestartStatus>('restart', signal);
      const previous = queryClient.getQueryData<ServerRestartStatus>(serverRestartQueryKey)?.job;
      return !status.available && previous?.state === 'restarting' ? { ...status, job: previous } : status;
    },
    enabled,
    staleTime: 3000,
    retry: false,
    refetchInterval: (query) => (query.state.data?.job?.state === 'restarting' ? 2000 : 30_000),
    refetchIntervalInBackground: false,
  });
  const build = useQuery({
    ...installedOrbisBuildOptions(),
    enabled: enabled && (active || checkingReturn),
    staleTime: 0,
    retry: false,
    refetchInterval: active || checkingReturn ? 1500 : false,
    refetchIntervalInBackground: false,
  });
  useEffect(() => {
    if (suspended || user.operator !== true) return;
    let next = watchRef.current;
    if (accepted) next = advanceCoreUpdate(next, { type: 'accepted', ...accepted });
    if (!core.isError && core.data)
      next = advanceCoreUpdate(next, {
        type: 'status',
        status: core.data,
        buildTag: !build.isFetching && build.dataUpdatedAt >= core.dataUpdatedAt ? build.data?.version : undefined,
      });
    const publicJob = independent.data?.job;
    const freshProgress =
      !independent.isError &&
      independent.data &&
      publicJob &&
      Date.now() - independent.dataUpdatedAt < 4000 &&
      (!next || (next.id === publicJob.id && next.targetTag === publicJob.targetTag));
    if (freshProgress && (core.isError || !core.data?.available || independent.dataUpdatedAt >= core.dataUpdatedAt))
      next = observeCoreOperationProgress(next, independent.data);
    else if (core.isError || core.data?.available === false) next = advanceCoreUpdate(next, { type: 'unavailable' });
    updatePending = coreWatchIsActive(next);
    watchRef.current = next;
    setWatch(next);
    if (next) {
      const storage = operationContinuityStorage();
      if (storage) {
        const marker = readOperationContinuity(storage);
        if (!marker && coreJobIsActive(core.data?.job)) armStartedOperation(next.id, next.operation ?? 'update', storage, Date.now(), next.targetTag);
        rememberCoreOperation(next, storage);
      }
    }
    if (next?.phase === 'failed') forgetAcceptedCoreUpdate(next.id);
  }, [
    accepted,
    core.data,
    core.dataUpdatedAt,
    core.isError,
    build.data?.version,
    build.dataUpdatedAt,
    build.isFetching,
    independent.data,
    independent.dataUpdatedAt,
    independent.isError,
    suspended,
    user.operator,
  ]);
  return (
    <HostUpdateContext.Provider
      value={{
        watch: accepted && enabled ? advanceCoreUpdate(watch, { type: 'accepted', ...accepted }) : watch,
        departing: continuity.departing,
        core: core.data,
        packageJob: packages.data?.job ?? null,
        restart: restart.data,
        restartError: restart.isError,
        unavailable: core.isError,
      }}
    >
      {children}
    </HostUpdateContext.Provider>
  );
}

export const useHostUpdateWatch = () => useContext(HostUpdateContext);

export function useCoreUpdateBusy() {
  const { watch } = useHostUpdateWatch();
  const starting = useIsMutating({
    mutationKey: ['orbis-compatibility', 'update'],
    predicate: (mutation) => mutation.options.mutationKey?.[4] === 'apply',
  });
  return starting > 0 || coreWatchIsActive(watch);
}
