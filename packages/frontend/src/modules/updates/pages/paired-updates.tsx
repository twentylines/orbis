import { useEffect, useRef, useState } from 'react';
import { useMutation, useQueries, useQueryClient, type Query } from '@tanstack/react-query';
import { IconServer } from '@tabler/icons-react';
import { motion, useIsPresent } from 'framer-motion';
import { Link } from 'react-router';
import toast from 'react-hot-toast';
import { AppLogo } from '@/components/app-logo/app-logo';
import { ActionConfirmationChoices } from '@/components/ui/Dialog/ActionConfirmationChoices';
import { AnchoredDialogContent } from '@/components/ui/Dialog/AnchoredDialogContent';
import { Dialog, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/Dialog/Dialog';
import { useAppContext } from '@/context/app-context';
import { clusterRequest, useCluster, type ClusterServer } from '@/desktop/cluster';
import { pairedIconUrl, pairedServers } from '@/desktop/cluster-data';
import { useReducedMotion } from '@/desktop/motion-preferences';
import type { OrbisRelease } from '@/desktop/orbis-release';
import { formatOrbisVersion, orbisName } from '@/desktop/orbis-version';
import { serverAppsQuery, type ServerApps } from '@/desktop/paired-apps';
import { isUpdatingOrbis, serverState, updateStatusQuery, type UpdateStatus } from '@/desktop/server-state';
import { useWindowVisible } from '@/desktop/window-visibility';
import { AppLifecycleDialog } from '@/modules/app/components/dialogs/app-lifecycle-dialog';
import { usePairedAppTask } from '@/modules/app/containers/app-actions/paired-app-actions';
import { UpdateDownloadButton } from './update-download-button';

type InstalledApp = ServerApps['installed'][number];
type Plan = { planId: string; targetTag: string };
type PairedRelease = { build: { version: string } | null; release: OrbisRelease | null | undefined };

const serverPath = (id: string) => `/servers/${encodeURIComponent(id)}`;
const read = <T,>(id: string, resource: string) => clusterRequest<T>(`${serverPath(id)}/read/${resource}`);
export const command = <T,>(id: string, action: string, payload?: object) =>
  clusterRequest<T>(`${serverPath(id)}/command`, 'POST', { action, payload });
const releaseKey = 'paired-release';
const updatable = ({ app, metadata }: InstalledApp) =>
  (app.status === 'running' || app.status === 'stopped') &&
  Number(app.version) < Number(metadata.latestVersion) &&
  app.ignoredVersion !== metadata.latestVersion;

/** The updates that wait on the servers this one may manage: every one among equal servers, and the others of a main server. */
export function usePairedUpdates() {
  const cluster = useCluster();
  const visible = useWindowVisible();
  const queryClient = useQueryClient();
  const servers = cluster.data?.role === 'admin' ? pairedServers(cluster.data) : [];
  const inventories = useQueries({
    queries: servers.map((server) => ({
      ...serverAppsQuery(server),
      enabled: visible,
      refetchInterval: ({ state }: Query<ServerApps>) =>
        state.data?.installed.some((item) => item.app.status === 'updating' || updatable(item)) ? 5000 : 30_000,
      retry: false,
    })),
  });
  const statuses = useQueries({
    queries: servers.map((server) => ({
      ...updateStatusQuery(server),
      enabled: visible,
      refetchInterval: ({ state }: Query<UpdateStatus>) => (isUpdatingOrbis(state.data) ? 4000 : 30_000),
    })),
  });
  const releases = useQueries({
    queries: servers.map((server, index) => ({
      queryKey: [releaseKey, server.id, server.pairing],
      queryFn: async () => {
        const [build, release] = await Promise.all([
          read<PairedRelease['build']>(server.id, 'build'),
          read<OrbisRelease | null>(server.id, 'release').catch(() => undefined),
        ]);
        return { build, release };
      },
      enabled: visible && !inventories[index]?.data?.offline,
      refetchInterval: ({ state }: Query<PairedRelease>) => (state.status === 'error' || state.data?.release === undefined ? 30_000 : false),
      staleTime: 30_000,
      refetchOnWindowFocus: false,
      retry: false,
    })),
  });
  const updating = servers
    .filter((_, index) => isUpdatingOrbis(statuses[index]?.data))
    .map(({ id }) => id)
    .join();
  const wasUpdating = useRef(updating);
  useEffect(() => {
    if (wasUpdating.current === updating) return;
    wasUpdating.current = updating;
    void queryClient.invalidateQueries({ queryKey: [releaseKey] });
  }, [updating, queryClient]);

  const apps = servers.flatMap((server, index) => {
    const { data, isError } = inventories[index] ?? {};
    // A server that is away cannot be asked to update anything.
    if (!data || data.offline || isError || cluster.isError) return [];
    return data.installed
      .filter((item) => item.app.status === 'updating' || updatable(item))
      .map((item) => ({ server, item, single: Boolean(data.actions?.includes('update')) }));
  });
  const orbis = servers.map((server, index) => {
    const reading = statuses[index];
    const status = reading?.data;
    const found = releases[index];
    const state = serverState({
      pending: reading?.isPending || found?.isPending,
      failed: reading?.isError || found?.isError,
      offline: inventories[index]?.data?.offline,
      update: status,
      updateReadAt: reading?.dataUpdatedAt,
    });
    const version = found?.data?.build?.version;
    const release = found?.data?.release;
    const waiting = release && version && release.tag !== version ? release : undefined;
    const job = status?.job;
    const fit = Boolean(
      state.kind === 'online' &&
        !cluster.isError &&
        status?.available &&
        status.enrolled &&
        status.imageMatches &&
        status.coreState === 'running' &&
        status.coreHealth === 'healthy' &&
        !['running', 'recovering', 'interrupted'].includes(job?.state ?? ''),
    );
    const ready = Boolean(fit && waiting?.imageManifestUrl && status?.currentTag === version);
    const problem =
      state.kind !== 'online'
        ? undefined
        : job && !['complete', 'running', 'recovering'].includes(job.state)
          ? `The last update did not finish. ${job.message || job.state}`
          : waiting && !ready && !found?.isFetching
            ? status?.reason || 'This server cannot update itself right now. Open its own Updates page to see why.'
            : release === undefined && found?.data
              ? 'Its release check failed.'
              : undefined;
    return { server, state, version, waiting, fit, ready, job, problem };
  });
  return {
    servers,
    apps,
    orbis,
    appsAvailable: apps.filter(({ item }) => updatable(item)).length,
    orbisAvailable: orbis.filter(({ ready }) => ready).length,
    refetch: () => Promise.all([...inventories, ...statuses, ...releases].map((query) => query.refetch())),
  };
}
export type PairedUpdates = ReturnType<typeof usePairedUpdates>;

export function PairedAppUpdateRow({ server, item, single }: PairedUpdates['apps'][number]) {
  const reduced = useReducedMotion();
  const present = useIsPresent();
  const { user } = useAppContext();
  const queryClient = useQueryClient();
  const anchor = useRef<HTMLButtonElement>(null);
  const [asked, setAsked] = useState<{ id: number; createdAt: number }>();
  const { app, info, metadata } = item;
  const task = usePairedAppTask(server, info.urn);
  const [appId = '', storeId = ''] = info.urn.split(':');
  const update = useMutation({
    meta: { invalidates: (key: readonly unknown[]) => key[0] === 'cluster-server' && key[1] === server.id },
    mutationFn: async (installation: { id: number; createdAt: number }) => {
      const answer = await command<{ accepted: boolean; message?: string }>(server.id, 'app', {
        name: info.name,
        command: { action: 'update', urn: info.urn, installation },
      });
      if (!answer.accepted) throw new Error(answer.message);
    },
    onError: (error) => void toast.error(error.message),
    onSettled: () => queryClient.invalidateQueries({ queryKey: ['tasks'] }),
  });
  const busy = Boolean(task) || update.isPending || app.status === 'updating';
  return (
    <motion.li
      part="list.item"
      {...(busy ? { 'data-status': 'busy' } : undefined)}
      className="desktop-update-app"
      inert={!present}
      exit={{ opacity: 0, height: 0, paddingBlock: 0, minHeight: 0 }}
      transition={{ duration: reduced ? 0 : 0.25 }}
    >
      <Link
        className="desktop-update-app-info"
        to={`/apps/servers/${encodeURIComponent(server.id)}/${encodeURIComponent(storeId)}/${encodeURIComponent(appId)}`}
      >
        <AppLogo part="list.item.icon" urn={info.urn} url={pairedIconUrl(server, info.urn)} size={42} alt="" />
        <span>
          <strong part="list.item.label">{info.name}</strong>
          <small part="list.item.detail">
            Version {app.version}
            {updatable(item) ? ` to ${metadata.latestVersion}` : ''} · {server.name}
          </small>
          {busy ? (
            <output part="status" data-status="busy" className="desktop-update-app-progress">
              Updating
            </output>
          ) : null}
        </span>
      </Link>
      {user.operator && (single || busy) ? (
        <UpdateDownloadButton
          ref={anchor}
          busy={busy}
          available={present}
          aria-label={busy ? `${info.name} on ${server.name}: Updating` : `Update ${info.name} on ${server.name}`}
          aria-disabled={busy || undefined}
          aria-haspopup="dialog"
          aria-expanded={Boolean(asked)}
          onClick={() => {
            if (!busy) setAsked({ id: app.id, createdAt: app.createdAt });
          }}
        />
      ) : null}
      <AppLifecycleDialog
        action="update"
        run={() => asked && update.mutate(asked)}
        anchor={anchor}
        info={{ urn: info.urn, name: `${info.name} on ${server.name}` }}
        isOpen={Boolean(asked)}
        onClose={() => setAsked(undefined)}
      />
    </motion.li>
  );
}

async function startOrbisUpdate({ server, waiting }: PairedUpdates['orbis'][number]) {
  const { planId } = await command<Plan>(server.id, 'plan-orbis', { tag: waiting?.tag });
  await command(server.id, 'apply-orbis', { planId });
}

export const names = (servers: ClusterServer[]) => new Intl.ListFormat('en').format(servers.map(({ name }) => name));

/** Orbis on the other servers. `updateHere` starts the usual update of this one, after the others. */
export function PairedOrbisUpdates({ updates, updateHere }: { updates: PairedUpdates; updateHere?: () => void }) {
  const { user } = useAppContext();
  const queryClient = useQueryClient();
  const anchor = useRef<HTMLButtonElement>(null);
  const [asked, setAsked] = useState<string[]>();
  const waiting = updates.orbis.filter(({ ready }) => ready);
  const chosen = waiting.filter(({ server }) => asked?.includes(server.id));
  const run = useMutation({
    meta: { invalidates: false },
    mutationFn: async ({ chosen, all }: { chosen: PairedUpdates['orbis']; all: boolean }) => {
      const answers = await Promise.allSettled(chosen.map(startOrbisUpdate));
      const refused = answers.flatMap((answer, index) =>
        answer.status === 'rejected'
          ? [`${chosen[index]?.server.name}: ${answer.reason instanceof Error ? answer.reason.message : 'No answer.'}`]
          : [],
      );
      await queryClient.invalidateQueries({
        predicate: ({ queryKey }) => queryKey[0] === releaseKey || (queryKey[0] === 'cluster-server' && queryKey[2] === 'update-status'),
      });
      if (refused.length) throw new Error(refused.join('\n'));
      if (all) updateHere?.();
    },
    onError: (error) => void toast.error(error.message, { duration: 8000 }),
  });
  if (!updates.servers.length) return null;
  const ask = (button: HTMLButtonElement, servers: string[]) => {
    anchor.current = button;
    setAsked(servers);
  };
  const everything = waiting.length + (updateHere ? 1 : 0) > 1;
  const all = chosen.length > 1 || (chosen.length === waiting.length && everything && asked?.includes('all') === true);
  return (
    <section part="card" className="desktop-updates-card desktop-updates-servers" aria-labelledby="paired-orbis-title">
      <div className="desktop-updates-card-head">
        <h2 part="card.title" id="paired-orbis-title">
          Orbis on your other servers
        </h2>
        {user.operator && everything ? (
          <button
            part="button"
            type="button"
            className="desktop-update-action"
            aria-haspopup="dialog"
            disabled={run.isPending}
            onClick={(event) => ask(event.currentTarget, ['all', ...waiting.map(({ server }) => server.id)])}
          >
            Update all servers
          </button>
        ) : null}
      </div>
      <ul part="list" className="desktop-updates-app-list">
        {updates.orbis.map(({ server, state, version, waiting, ready, job, problem }) => {
          const updating = state.kind === 'updating';
          return (
            <li part="list.item" className="desktop-update-app" key={server.id} {...(updating ? { 'data-status': 'busy' } : undefined)}>
              <span className="desktop-update-app-info">
                <span className="desktop-update-server" part="list.item.icon">
                  <IconServer size={22} stroke={1.6} aria-hidden="true" />
                </span>
                <span>
                  <strong part="list.item.label">{server.name}</strong>
                  <small part="list.item.detail">
                    {updating
                      ? job?.message || 'Updating Orbis'
                      : state.kind !== 'online'
                        ? state.label
                        : waiting && version
                          ? `${formatOrbisVersion(version)} to ${formatOrbisVersion(waiting.tag)}`
                          : version
                            ? `${orbisName(version)} · Up to date`
                            : 'Checking'}
                  </small>
                  {problem ? <small className="desktop-update-problem">{problem}</small> : null}
                </span>
              </span>
              {user.operator && (ready || updating) ? (
                <UpdateDownloadButton
                  busy={updating || run.isPending}
                  aria-label={updating ? `${server.name}: Updating Orbis` : `Update Orbis on ${server.name}`}
                  aria-disabled={updating || run.isPending || undefined}
                  aria-haspopup="dialog"
                  aria-expanded={asked?.includes(server.id) ?? false}
                  onClick={(event) => {
                    if (!updating && !run.isPending) ask(event.currentTarget, [server.id]);
                  }}
                />
              ) : null}
            </li>
          );
        })}
      </ul>
      <Dialog modal={false} open={asked !== undefined && chosen.length > 0} onOpenChange={(open) => !open && setAsked(undefined)}>
        <AnchoredDialogContent action anchor={anchor} size="sm">
          <DialogHeader>
            <DialogTitle>{all ? 'Update all servers?' : `Update Orbis on ${names(chosen.map(({ server }) => server))}?`}</DialogTitle>
          </DialogHeader>
          <DialogDescription>
            {all && updateHere ? `${names(chosen.map(({ server }) => server))} first, then this server. Apps keep running.` : 'Apps keep running.'}
          </DialogDescription>
          <ActionConfirmationChoices
            cancelLabel="Cancel"
            confirmLabel="Update"
            onCancel={() => setAsked(undefined)}
            onConfirm={() => {
              setAsked(undefined);
              run.mutate({ chosen, all });
            }}
          />
        </AnchoredDialogContent>
      </Dialog>
    </section>
  );
}
