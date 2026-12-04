import { duringCoreUpdateRequest } from './core-update-request';
import { useMutation, useQueries, useQueryClient, type Query } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { Link, useLocation } from 'react-router';
import { Button } from '@/components/ui/Button';
import { Dialog, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/Dialog';
import { ActionConfirmationChoices } from '@/components/ui/Dialog/ActionConfirmationChoices';
import { AnchoredDialogContent } from '@/components/ui/Dialog/AnchoredDialogContent';
import { confirmationPointer, type ConfirmationPoint } from '@/components/ui/Dialog/anchor-position';
import { OrbisReleaseNotes } from '@/modules/updates/pages/orbis-release-notes';
import type { OrbisRelease } from './orbis-release';
import { formatOrbisVersion } from './orbis-version';
import { useAppContext } from '@/context/app-context';
import { clusterRequest, useCluster, type ClusterServer } from './cluster';
import { useWindowVisible } from './window-visibility';
import { rememberAcceptedCoreUpdate } from './host-update-watch';
import { appMutationInvalidation } from './app-event-cache';
import './cluster-updates.css';

type AppUpdates = {
  installed: {
    app: { version: number; ignoredVersion: number | null; status?: string };
    info: { urn: string; name: string };
    metadata: { latestVersion: number };
  }[];
};
type Release = OrbisRelease;
type Status = {
  available: boolean;
  enrolled?: boolean;
  currentTag?: string;
  imageMatches?: boolean;
  coreState?: string;
  coreHealth?: string;
  reason?: string;
  job?: { state: string; targetTag: string; message?: string };
};
type Inventory = { build: { version: string }; release: Release | null; releaseFailed: boolean; status: Status | null };
type Plan = { planId: string; targetTag: string; currentTag: string; snapshotBytes: number; appsMustBeStopped: boolean };
type Outcome = { server: string; message: string; failed: boolean };
const serverPath = (id: string) => `/servers/${encodeURIComponent(id)}`;
const read = <T,>(id: string, resource: string) => clusterRequest<T>(`${serverPath(id)}/read/${resource}`);
const command = <T,>(id: string, action: string, payload?: object) => clusterRequest<T>(`${serverPath(id)}/command`, 'POST', { action, payload });
const updateKey = ['cluster-updates'] as const;
const isUpdating = ({ app }: AppUpdates['installed'][number]) => app.status === 'updating';
const canUpdate = ({ app, metadata }: AppUpdates['installed'][number]) =>
  (app.status === undefined || app.status === 'running' || app.status === 'stopped') &&
  Number(app.version) < Number(metadata.latestVersion) &&
  app.ignoredVersion !== metadata.latestVersion;

export function ClusterUpdates({ local = false }: { local?: boolean }) {
  const entry = useLocation().key;
  const lastEntry = useRef(entry);
  const cluster = useCluster();
  const visible = useWindowVisible();
  const { user } = useAppContext();
  const queryClient = useQueryClient();
  const servers = (cluster.data?.servers ?? []).filter((server) => (local ? server.local : cluster.merged || server.id === cluster.selectedId));
  const appInventories = useQueries({
    queries: servers.map((server) => ({
      queryKey: ['cluster-server', server.id, 'apps'],
      queryFn: () => read<AppUpdates>(server.id, 'apps'),
      enabled: visible,
      refetchOnMount: 'always',
      refetchOnWindowFocus: false,
      refetchInterval: (query: Query<AppUpdates>) => (query.state.data?.installed.some((item) => isUpdating(item) || canUpdate(item)) ? 5000 : false),
      refetchIntervalInBackground: false,
      retry: false,
    })),
  });
  const inventories = useQueries({
    queries: servers.map((server) => ({
      queryKey: [...updateKey, server.id],
      queryFn: async (): Promise<Inventory> => {
        const [build, releaseResult, status] = await Promise.all([
          read<Inventory['build']>(server.id, 'build'),
          read<Release | null>(server.id, 'release').then(
            (value) => ({ value, failed: false }),
            () => ({ value: null, failed: true }),
          ),
          read<Status>(server.id, 'update-status').catch(() => null),
        ]);
        return { build, release: releaseResult.value, releaseFailed: releaseResult.failed, status };
      },
      enabled: visible,
      refetchOnMount: 'always',
      refetchOnWindowFocus: false,
      refetchInterval: (query: Query<Inventory>) => (['running', 'recovering'].includes(query.state.data?.status?.job?.state ?? '') ? 4000 : false),
      refetchIntervalInBackground: false,
      retry: false,
    })),
  });
  useEffect(() => {
    if (lastEntry.current === entry) return;
    lastEntry.current = entry;
    void queryClient.refetchQueries({
      type: 'active',
      predicate: ({ queryKey }) => queryKey[0] === updateKey[0] || (queryKey[0] === 'cluster-server' && queryKey[2] === 'apps'),
    });
  }, [entry, queryClient]);
  const [confirmApps, setConfirmApps] = useState(false);
  const appUpdateAnchor = useRef<HTMLButtonElement>(null);
  const [confirmAppsPoint, setConfirmAppsPoint] = useState<ConfirmationPoint>();
  const [outcomes, setOutcomes] = useState<Outcome[]>([]);
  const appSections = servers.flatMap((server, index) => {
    const query = appInventories[index];
    if (!query?.data) return [];
    const apps = query.data.installed.filter((item) => isUpdating(item) || canUpdate(item));
    const available = query.isError ? 0 : apps.filter(canUpdate).length;
    const updating = query.isError ? 0 : apps.filter(isUpdating).length;
    return [{ server, apps, available, updating, stale: query.isError }];
  });
  const ready = servers.flatMap((server, index) => {
    const inventory = inventories[index];
    if (!inventory?.data || inventory.isError) return [];
    const data = inventory.data;
    const job = data.status?.job;
    const canPlan = Boolean(
      data.release?.imageManifestUrl &&
        data.release.tag !== data.build.version &&
        data.status?.available &&
        data.status.enrolled &&
        data.status.imageMatches &&
        data.status.coreState === 'running' &&
        data.status.coreHealth === 'healthy' &&
        data.status.currentTag === data.build.version &&
        !['running', 'recovering', 'interrupted'].includes(job?.state ?? ''),
    );
    return [{ server, data, canPlan }];
  });
  const appCount = appSections.reduce((total, entry) => total + entry.available, 0);
  const updatingCount = appSections.reduce((total, entry) => total + entry.updating, 0);
  const pending = inventories.some((query) => query.isPending) || appInventories.some((query) => query.isPending);
  const ordered = <T extends { server: ClusterServer }>(items: T[]) =>
    [...items].sort((left, right) => Number(left.server.local) - Number(right.server.local));
  const runApps = useMutation({
    meta: { invalidates: false },
    mutationFn: async () => {
      setConfirmApps(false);
      setOutcomes([]);
      const selected = ordered(appSections.filter((item) => item.available));
      const serverIds = new Set(selected.map(({ server }) => server.id));
      const localInvalidations = selected
        .filter(({ server }) => server.local)
        .flatMap(({ apps }) => apps.filter(canUpdate).map(({ info }) => appMutationInvalidation(info.urn, true)));
      for (const entry of selected) {
        try {
          const result = await command<{ queued: number; failed: number }>(entry.server.id, 'update-apps');
          setOutcomes((current) => [
            ...current,
            {
              server: entry.server.name,
              message: `${result.queued} app update${result.queued === 1 ? '' : 's'} queued.${result.failed ? ` ${result.failed} could not be queued.` : ''} Track completion on this server.`,
              failed: result.failed > 0,
            },
          ]);
        } catch (error) {
          setOutcomes((current) => [
            ...current,
            { server: entry.server.name, message: error instanceof Error ? error.message : 'Update request failed.', failed: true },
          ]);
        }
      }
      await queryClient.invalidateQueries({
        predicate: ({ queryKey }) =>
          queryKey[0] === 'cluster-server'
            ? serverIds.has(String(queryKey[1])) && queryKey[2] === 'apps'
            : localInvalidations.some((affects) => affects(queryKey)),
      });
    },
  });
  const runOrbis = useMutation({
    mutationFn: async () => {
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
      await queryClient.invalidateQueries({ queryKey: updateKey });
    },
    retry: false,
  });
  const busy = runApps.isPending || runOrbis.isPending;
  const operator = user.operator && cluster.data?.role !== 'member';
  return (
    <div className="cluster-updates">
      <header className="cluster-updates-heading">
        <div>
          <h2>{local ? 'Updates' : cluster.merged ? cluster.data?.name : cluster.selectedServer?.name}</h2>
        </div>
        <Link to="/settings?tab=cluster">Manage cluster</Link>
      </header>
      {pending ? <output>Checking servers…</output> : null}
      {servers.map((server, index) =>
        inventories[index]?.isError ? (
          <p className="workspace-message" role="alert" key={server.id}>
            {server.name} is unavailable.{' '}
            <button type="button" onClick={() => void inventories[index]?.refetch()}>
              Retry
            </button>
          </p>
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
            <h3 id="cluster-app-update-heading">App updates</h3>
            <p>
              {appCount} available{updatingCount ? ` · ${updatingCount} updating` : ''} ·{' '}
              <span className="cluster-update-count">
                {appSections.length} {appSections.length === 1 ? 'server' : 'servers'}
              </span>
            </p>
          </div>
          <Button
            ref={appUpdateAnchor}
            aria-haspopup="dialog"
            disabled={!operator || busy || !appCount}
            onClick={(event) => {
              setConfirmAppsPoint(confirmationPointer(event, appUpdateAnchor.current));
              setConfirmApps(true);
            }}
          >
            {runApps.isPending ? 'Queuing updates…' : 'Update all apps'}
          </Button>
        </header>
        {servers.map((server, index) =>
          appInventories[index]?.isError ? (
            <p className="workspace-message" role="alert" key={server.id}>
              App update status is unavailable for {server.name}.{' '}
              <button type="button" onClick={() => void appInventories[index]?.refetch()}>
                Retry
              </button>
            </p>
          ) : null,
        )}
        {!appCount && !updatingCount && appSections.length && !pending && !appInventories.some((query) => query.isError) ? (
          <p>No app updates available.</p>
        ) : null}
        {appSections
          .filter(({ apps }) => apps.length > 0)
          .map(({ server, apps, stale }) => (
            <div className="cluster-update-server" key={server.id}>
              <h4>{server.name}</h4>
              <ul>
                {apps.map((item) => (
                  <li key={item.info.urn}>
                    {item.info.name}
                    {isUpdating(item) ? <small className="cluster-app-update-state">{stale ? 'Updating (last reported)' : 'Updating'}</small> : null}
                  </li>
                ))}
              </ul>
            </div>
          ))}
      </section>
      <section className="cluster-update-section" aria-labelledby="cluster-orbis-update-heading">
        <header>
          <div>
            <h3 id="cluster-orbis-update-heading">Orbis updates</h3>
          </div>
          <Button disabled={!operator || busy || !ready.some((entry) => entry.canPlan)} onClick={() => runOrbis.mutate()}>
            {runOrbis.isPending ? 'Updating…' : 'Update all Orbis'}
          </Button>
        </header>
        {ready.map(({ server, data, canPlan }) => (
          <div className="cluster-update-server" key={server.id}>
            <h4>
              {server.name}
              {server.role === 'admin' ? ' · Admin' : ''}
            </h4>
            <p>
              Installed {formatOrbisVersion(data.build.version)}
              {data.release && data.release.tag !== data.build.version ? ` · Available ${formatOrbisVersion(data.release.tag)}` : ''}
            </p>
            {data.status?.job ? (
              <output>
                {data.status.job.state === 'complete' ? 'Last update' : 'Update'} · {data.status.job.state}
                {data.status.job.message && data.status.job.state !== 'complete' ? ` · ${data.status.job.message}` : ''}
              </output>
            ) : null}
            {canPlan ? null : (
              <p>
                {data.status?.reason ||
                  (data.release?.tag === data.build.version
                    ? 'Up to date.'
                    : 'Host service enrollment and a healthy matching installation are required.')}
              </p>
            )}
            {data.release ? (
              <>
                <OrbisReleaseNotes
                  key={`${server.id}:${data.build.version}:${data.release.tag}`}
                  latest={data.release}
                  installed={data.build.version}
                />
                <a href={data.release.url} target="_blank" rel="noopener noreferrer">
                  View release on GitHub
                </a>
              </>
            ) : (
              <p>{data.releaseFailed ? 'Release check unavailable. App updates can still be queued.' : 'No published release found.'}</p>
            )}
          </div>
        ))}
      </section>
      <Dialog modal={false} open={confirmApps} onOpenChange={setConfirmApps}>
        <AnchoredDialogContent action anchor={appUpdateAnchor} point={confirmAppsPoint} size="sm">
          <DialogHeader>
            <DialogTitle>Update all apps?</DialogTitle>
          </DialogHeader>
          <div className="modal-body">
            {appCount ? (
              <DialogDescription>
                Queue available app updates on{' '}
                {appSections
                  .filter((entry) => entry.available)
                  .map((entry) => entry.server.name)
                  .join(', ')}
                . Running apps may restart. Unreachable servers will be skipped.
              </DialogDescription>
            ) : (
              <DialogDescription>No app updates are available now.</DialogDescription>
            )}
          </div>
          <ActionConfirmationChoices
            cancelLabel="Cancel"
            confirmLabel="Update all apps"
            onCancel={() => setConfirmApps(false)}
            onConfirm={() => {
              if (operator && appCount && !busy) runApps.mutate();
            }}
            disabled={!operator || !appCount || busy}
          />
        </AnchoredDialogContent>
      </Dialog>
    </div>
  );
}
