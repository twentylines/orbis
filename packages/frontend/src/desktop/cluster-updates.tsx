import { duringCoreUpdateRequest } from './core-update-request';
import { useMutation, useQueries, useQueryClient, type Query } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { useLocation } from 'react-router';
import { IconServer } from '@tabler/icons-react';
import { AppLogo } from '@/components/app-logo/app-logo';
import { Button } from '@/components/ui/Button';
import { Dialog, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/Dialog/Dialog';
import { ActionConfirmationChoices } from '@/components/ui/Dialog/ActionConfirmationChoices';
import { AnchoredDialogContent } from '@/components/ui/Dialog/AnchoredDialogContent';
import { confirmationPointer, type ConfirmationPoint } from '@/components/ui/Dialog/anchor-position';
import { OrbisReleaseNotes } from '@/modules/updates/pages/orbis-release-notes';
import type { OrbisRelease } from './orbis-release';
import { formatOrbisVersion } from './orbis-version';
import { useAppContext } from '@/context/app-context';
import { clusterRequest, useCluster, type ClusterServer } from './cluster';
import { isUpdatingOrbis, ServerHeading, updateStatusQuery, serverState, type UpdateStatus } from './server-state';
import { serverAppsQuery, type ServerApps } from './paired-apps';
import { useWindowVisible } from './window-visibility';
import { updateAppsOn, type Outcome } from './cluster-app-updates';
import { mayLeavePages } from './open-pages';
import { rememberAcceptedCoreUpdate } from './host-update-watch';
import { appMutationInvalidation } from './app-event-cache';
import './cluster-updates.css';

type Release = OrbisRelease;
type Inventory = { build: { version: string }; release: Release | null; releaseFailed: boolean };
type Plan = { planId: string; targetTag: string; currentTag: string; snapshotBytes: number; appsMustBeStopped: boolean };
const serverPath = (id: string) => `/servers/${encodeURIComponent(id)}`;
const read = <T,>(id: string, resource: string) => clusterRequest<T>(`${serverPath(id)}/read/${resource}`);
const command = <T,>(id: string, action: string, payload?: object) => clusterRequest<T>(`${serverPath(id)}/command`, 'POST', { action, payload });
const updateKey = ['cluster-updates'] as const;
const isUpdating = ({ app }: ServerApps['installed'][number]) => app.status === 'updating';
const canUpdate = ({ app, metadata }: ServerApps['installed'][number]) =>
  (app.status === undefined || app.status === 'running' || app.status === 'stopped') &&
  Number(app.version) < Number(metadata.latestVersion) &&
  app.ignoredVersion !== metadata.latestVersion;

export function ClusterUpdates() {
  const entry = useLocation().key;
  const lastEntry = useRef(entry);
  const cluster = useCluster();
  const visible = useWindowVisible();
  const { user } = useAppContext();
  const queryClient = useQueryClient();
  const servers = (cluster.data?.servers ?? []).filter((server) => cluster.merged || server.id === cluster.selectedId);
  const appInventories = useQueries({
    queries: servers.map((server) => ({
      ...serverAppsQuery(server),
      enabled: visible,
      refetchOnMount: 'always',
      refetchOnWindowFocus: false,
      refetchInterval: (query: Query<ServerApps>) =>
        query.state.data?.installed.some((item) => isUpdating(item) || canUpdate(item)) ? 5000 : 30_000,
      refetchIntervalInBackground: false,
      retry: false,
    })),
  });
  const statuses = useQueries({
    queries: servers.map((server) => ({
      ...updateStatusQuery(server),
      staleTime: 35_000,
      enabled: visible,
      refetchOnMount: 'always' as const,
      refetchInterval: (query: Query<UpdateStatus>) => (isUpdatingOrbis(query.state.data) ? 4000 : 30_000),
    })),
  });
  const updatingServers = servers
    .filter((_, index) => isUpdatingOrbis(statuses[index]?.data))
    .map(({ id }) => id)
    .join();
  const inventories = useQueries({
    queries: servers.map((server) => ({
      queryKey: [...updateKey, server.id, server.pairing],
      queryFn: async (): Promise<Inventory> => {
        const [build, releaseResult] = await Promise.all([
          read<Inventory['build']>(server.id, 'build'),
          read<Release | null>(server.id, 'release').then(
            (value) => ({ value, failed: false }),
            () => ({ value: null, failed: true }),
          ),
        ]);
        return { build, release: releaseResult.value, releaseFailed: releaseResult.failed };
      },
      enabled: visible,
      refetchOnMount: 'always',
      refetchOnWindowFocus: false,
      retry: false,
    })),
  });
  const lastUpdating = useRef(updatingServers);
  useEffect(() => {
    if (lastUpdating.current === updatingServers) return;
    lastUpdating.current = updatingServers;
    void queryClient.invalidateQueries({ queryKey: updateKey });
  }, [updatingServers, queryClient]);
  useEffect(() => {
    if (lastEntry.current === entry) return;
    lastEntry.current = entry;
    void queryClient.refetchQueries({
      type: 'active',
      predicate: ({ queryKey }) =>
        queryKey[0] === updateKey[0] || (queryKey[0] === 'cluster-server' && ['apps', 'update-status'].includes(String(queryKey[2]))),
    });
  }, [entry, queryClient]);
  const states = servers.map((_, index) =>
    serverState({
      pending: appInventories[index]?.isPending || statuses[index]?.isPending,
      failed: appInventories[index]?.isError || statuses[index]?.isError,
      offline: appInventories[index]?.data?.offline,
      update: statuses[index]?.data,
      updateReadAt: statuses[index]?.dataUpdatedAt,
    }),
  );
  const [confirmApps, setConfirmApps] = useState<string>();
  const appUpdateAnchor = useRef<HTMLButtonElement>(null);
  const [confirmAppsPoint, setConfirmAppsPoint] = useState<ConfirmationPoint>();
  const [outcomes, setOutcomes] = useState<Outcome[]>([]);
  const appSections = servers.flatMap((server, index) => {
    const query = appInventories[index];
    if (!query?.data) return [];
    const apps = query.data.installed.filter((item) => isUpdating(item) || canUpdate(item));
    // A server that is away cannot be asked to update anything.
    const stale = cluster.isError || query.isError || Boolean(query.data.offline) || states[index]?.kind === 'offline';
    return [{ server, apps, available: stale ? 0 : apps.filter(canUpdate).length, updating: stale ? 0 : apps.filter(isUpdating).length, stale }];
  });
  const ready = servers.flatMap((server, index) => {
    const inventory = inventories[index];
    if (!inventory?.data || inventory.isError) return [];
    const data = inventory.data;
    const reading = statuses[index];
    const status = reading?.data;
    const offline = states[index]?.kind === 'offline';
    const checking = reading?.isPending || reading?.isStale || inventory.isFetching;
    const canPlan = Boolean(
      states[index]?.kind === 'online' &&
        !cluster.isError &&
        !checking &&
        data.release?.imageManifestUrl &&
        data.release.tag !== data.build.version &&
        status?.available &&
        status.enrolled &&
        status.imageMatches &&
        status.coreState === 'running' &&
        status.coreHealth === 'healthy' &&
        status.currentTag === data.build.version &&
        !['running', 'recovering', 'interrupted'].includes(status.job?.state ?? ''),
    );
    return [{ server, data, status, offline, checking, canPlan }];
  });
  const appCount = appSections.reduce((total, entry) => total + entry.available, 0);
  const updatingCount = appSections.reduce((total, entry) => total + entry.updating, 0);
  // The question names these servers, so it is asked again when they are no longer the same.
  const reviewed = appSections
    .filter((entry) => entry.available)
    .map(({ server }) => server.pairing ?? server.id)
    .join();
  useEffect(() => {
    if (confirmApps !== undefined && confirmApps !== reviewed) setConfirmApps(undefined);
  }, [confirmApps, reviewed]);
  const pending = inventories.some((query) => query.isPending) || appInventories.some((query) => query.isPending);
  const ordered = <T extends { server: ClusterServer }>(items: T[]) =>
    [...items].sort((left, right) => Number(left.server.local) - Number(right.server.local));
  const runApps = useMutation({
    meta: { invalidates: false },
    mutationFn: async () => {
      setConfirmApps(undefined);
      setOutcomes([]);
      const selected = appSections.filter((item) => item.available);
      const serverIds = new Set(selected.map(({ server }) => server.id));
      const localInvalidations = selected
        .filter(({ server }) => server.local)
        .flatMap(({ apps }) => apps.filter(canUpdate).map(({ info }) => appMutationInvalidation(info.urn, true)));
      await updateAppsOn(
        selected.map(({ server }) => server),
        setOutcomes,
      );
      await queryClient.invalidateQueries({
        predicate: ({ queryKey }) =>
          queryKey[0] === 'tasks' ||
          (queryKey[0] === 'cluster-server'
            ? serverIds.has(String(queryKey[1])) && queryKey[2] === 'apps'
            : localInvalidations.some((affects) => affects(queryKey))),
      });
    },
  });
  const runOrbis = useMutation({
    mutationFn: async () => {
      if (ready.some((item) => item.canPlan && item.server.local) && !(await mayLeavePages())) return;
      setOutcomes([]);
      let failed = false;
      for (const entry of ordered(ready.filter((item) => item.canPlan))) {
        if (entry.server.local && failed) {
          setOutcomes((current) => [
            ...current,
            { server: entry.server.name, message: 'Admin update skipped so you can resolve member failures first.', failed: true },
          ]);
          continue;
        }
        try {
          const start = async (submitted?: (planId: string) => void) => {
            const plan = await command<Plan>(entry.server.id, 'plan-orbis', { tag: entry.data.release?.tag });
            if (plan.targetTag === entry.data.release?.tag) submitted?.(plan.planId);
            const accepted = await command<{ jobId: string }>(entry.server.id, 'apply-orbis', { planId: plan.planId });
            if (entry.server.local) rememberAcceptedCoreUpdate(accepted.jobId, plan.targetTag);
          };
          if (entry.server.local) await duringCoreUpdateRequest(start, entry.data.release ? { targetTag: entry.data.release.tag } : undefined);
          else await start();
          setOutcomes((current) => [
            ...current,
            { server: entry.server.name, message: 'Orbis update started. Follow its status below.', failed: false },
          ]);
        } catch (error) {
          failed = true;
          setOutcomes((current) => [
            ...current,
            {
              server: entry.server.name,
              message: `${error instanceof Error ? error.message : 'No acknowledgement.'} Check the update status before retrying.`,
              failed: true,
            },
          ]);
        }
      }
      await queryClient.invalidateQueries({
        predicate: ({ queryKey }) => queryKey[0] === updateKey[0] || (queryKey[0] === 'cluster-server' && queryKey[2] === 'update-status'),
      });
    },
    retry: false,
  });
  const busy = runApps.isPending || runOrbis.isPending;
  const operator = user.operator && cluster.data?.role !== 'member';
  const rows = appSections.flatMap(({ server, apps, stale }) => apps.map((item) => ({ server, item, stale })));
  // Paired servers usually wait for the same release, so its notes are shown once.
  const notes = new Map(
    ready.flatMap(({ data: { release, build } }) =>
      release && release.tag !== build.version ? [[`${build.version}:${release.tag}`, { release, installed: build.version }] as const] : [],
    ),
  );
  return (
    <div className="cluster-updates">
      {servers.map((server, index) =>
        states[index] && (servers.length === 1 || states[index].kind === 'offline') ? (
          <ServerHeading key={server.id} name={server.name} state={states[index]} />
        ) : null,
      )}
      {outcomes.length ? (
        <ul className="cluster-update-outcomes" aria-live="polite">
          {outcomes.map((result) => (
            <li key={result.server} data-failed={result.failed}>
              <strong>{result.server}</strong>
              <span>{result.message}</span>
            </li>
          ))}
        </ul>
      ) : null}
      <section className="cluster-update-section" aria-labelledby="cluster-app-update-heading" data-dialog-focus-fallback tabIndex={-1}>
        <header>
          <div>
            <h2 id="cluster-app-update-heading">Apps</h2>
            <p>
              {pending
                ? 'Checking for updates…'
                : appCount || updatingCount
                  ? [appCount ? `${appCount} available` : '', updatingCount ? `${updatingCount} updating` : ''].filter(Boolean).join(' · ')
                  : appInventories.some((query) => query.isError || query.data?.offline)
                    ? 'No updates known for the servers that answer'
                    : 'Up to date'}
            </p>
          </div>
          {appCount || runApps.isPending ? (
            <Button
              ref={appUpdateAnchor}
              aria-haspopup="dialog"
              disabled={!operator || busy || !appCount}
              onClick={(event) => {
                setConfirmAppsPoint(confirmationPointer(event, appUpdateAnchor.current));
                setConfirmApps(reviewed);
              }}
            >
              {runApps.isPending ? 'Queuing updates…' : 'Update all apps'}
            </Button>
          ) : null}
        </header>
        {servers.map((server, index) =>
          appInventories[index]?.isError ? (
            <p className="cluster-update-problem" role="alert" key={server.id}>
              {server.name}: {appInventories[index].error?.message}{' '}
              <button type="button" onClick={() => void appInventories[index]?.refetch()}>
                Retry
              </button>
            </p>
          ) : null,
        )}
        {rows.length ? (
          <ul className="cluster-update-rows">
            {rows.map(({ server, item, stale }) => (
              <li key={`${server.id}/${item.info.urn}`}>
                <AppLogo
                  urn={item.info.urn}
                  url={
                    server.local ? undefined : `/api/cluster/servers/${encodeURIComponent(server.id)}/icon?urn=${encodeURIComponent(item.info.urn)}`
                  }
                  size={40}
                  alt=""
                />
                <span>
                  <strong>{item.info.name}</strong>
                  {servers.length > 1 ? <small>{server.name}</small> : null}
                </span>
                <small>{stale ? 'Offline' : isUpdating(item) ? 'Updating' : 'Update available'}</small>
              </li>
            ))}
          </ul>
        ) : null}
      </section>
      <section className="cluster-update-section" aria-labelledby="cluster-orbis-update-heading">
        <header>
          <div>
            <h2 id="cluster-orbis-update-heading">Orbis</h2>
          </div>
          {ready.some((entry) => entry.canPlan) || runOrbis.isPending ? (
            <Button disabled={!operator || busy || !ready.some((entry) => entry.canPlan)} onClick={() => runOrbis.mutate()}>
              {runOrbis.isPending ? 'Updating…' : servers.length > 1 ? 'Update all servers' : 'Update Orbis'}
            </Button>
          ) : null}
        </header>
        <ul className="cluster-update-rows">
          {ready.map(({ server, data, status, offline, checking, canPlan }) => {
            const waiting = data.release && data.release.tag !== data.build.version ? data.release : null;
            const job = status?.job;
            const updating = !offline && isUpdatingOrbis(status);
            const failed = job && !['complete', 'running', 'recovering'].includes(job.state);
            const problem = failed ? job.message || job.state : undefined;
            return (
              <li key={server.id}>
                <IconServer size={22} aria-hidden="true" />
                <span>
                  <strong>{server.name}</strong>
                  <small>Orbis {formatOrbisVersion(data.build.version)}</small>
                  {problem ? <small className="cluster-update-problem">The last update did not finish. {problem}</small> : null}
                  {waiting && !canPlan && !problem && !updating && !offline && !checking ? (
                    <small className="cluster-update-problem">
                      {status?.reason || 'This server cannot update itself right now. Open its own Updates page to see why.'}
                    </small>
                  ) : null}
                </span>
                <small>
                  {offline
                    ? 'Offline'
                    : updating
                      ? job?.message || 'Updating'
                      : waiting
                        ? `${formatOrbisVersion(waiting.tag)} available`
                        : data.releaseFailed
                          ? 'The release check failed'
                          : 'Up to date'}
                </small>
              </li>
            );
          })}
        </ul>
        {servers.map((server, index) =>
          inventories[index]?.isError ? (
            <p className="cluster-update-problem" role="alert" key={server.id}>
              {server.name} did not answer.{' '}
              <button type="button" onClick={() => void inventories[index]?.refetch()}>
                Retry
              </button>
            </p>
          ) : null,
        )}
        {[...notes].map(([key, { release, installed }]) => (
          <div className="cluster-update-notes" key={key}>
            <OrbisReleaseNotes latest={release} installed={installed} />
          </div>
        ))}
      </section>
      <Dialog
        modal={false}
        open={confirmApps !== undefined && confirmApps === reviewed}
        onOpenChange={(open) => setConfirmApps(open ? reviewed : undefined)}
      >
        <AnchoredDialogContent action anchor={appUpdateAnchor} point={confirmAppsPoint} size="sm">
          <DialogHeader>
            <DialogTitle>Update apps?</DialogTitle>
          </DialogHeader>
          <DialogDescription>
            {appCount
              ? `Apps on ${appSections
                  .filter((entry) => entry.available)
                  .map((entry) => entry.server.name)
                  .join(', ')} may restart`
              : 'No updates available'}
          </DialogDescription>
          <ActionConfirmationChoices
            cancelLabel="Cancel"
            confirmLabel="Update all apps"
            onCancel={() => setConfirmApps(undefined)}
            onConfirm={() => {
              if (operator && appCount && !busy && confirmApps === reviewed) runApps.mutate();
            }}
            disabled={!operator || !appCount || busy || confirmApps !== reviewed}
          />
        </AnchoredDialogContent>
      </Dialog>
    </div>
  );
}
