import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useMutation, useQueries, useQueryClient, type Query } from '@tanstack/react-query';
import toast from 'react-hot-toast';
import { OrbisLogo } from '@/components/orbis-logo/orbis-logo';
import { RecoveryProgressBar } from '@/components/recovery-progress/recovery-progress';
import { useCoast } from '@/components/recovery-progress/restore-flight';
import { useAppContext } from '@/context/app-context';
import { clusterRequest, useCluster, type ClusterServer } from '@/desktop/cluster';
import { pairedIconUrl, pairedServers } from '@/desktop/cluster-data';
import type { OrbisRelease } from '@/desktop/orbis-release';
import { formatOrbisVersion, orbisName } from '@/desktop/orbis-version';
import { serverAppsQuery, type ServerApps } from '@/desktop/paired-apps';
import { appsPace, isUpdatingOrbis, serverState, statusPace, updateStatusQuery, useRefreshAfterPower } from '@/desktop/server-state';
import { usePowerOrders } from '@/desktop/server-power';
import { useWindowVisible } from '@/desktop/window-visibility';
import { usePairedAppTask } from '@/modules/app/containers/app-actions/paired-app-actions';
import { AppUpdateReview } from '@/modules/app/components/app-update-review/app-update-review';
import { useThemed } from '@/modules/themes/theme-box';
import { AppUpdateLine, versionsOf } from './app-update-line';
import { UpdateDownloadButton } from './update-download-button';
import { type Elsewhere, UpdateQuestion, waitsToo } from './update-question';
import { type UpdateWay, updateWay } from './update-way';

type InstalledApp = ServerApps['installed'][number];
type Plan = { planId: string; targetTag: string };
type PairedRelease = { build: { version: string } | null; release: OrbisRelease | null | undefined };

const serverPath = (id: string) => `/servers/${encodeURIComponent(id)}`;
const read = <T,>(id: string, resource: string) => clusterRequest<T>(`${serverPath(id)}/read/${resource}`);
export const command = <T,>(id: string, action: string, payload?: object) =>
  clusterRequest<T>(`${serverPath(id)}/command`, 'POST', { action, payload });
export const uncheckedRelease = 'Couldn’t check for updates';
const releaseKey = 'paired-release';
export const pairedReleaseQuery = (server: ClusterServer) => ({
  queryKey: [releaseKey, server.id, server.pairing],
  queryFn: async (): Promise<PairedRelease> => {
    const [build, release] = await Promise.all([
      read<PairedRelease['build']>(server.id, 'build'),
      read<OrbisRelease | null>(server.id, 'release').catch(() => undefined),
    ]);
    return { build, release };
  },
  staleTime: 30_000,
  refetchOnWindowFocus: false,
  retry: false,
});
export const updatable = ({ app, metadata }: InstalledApp) =>
  (app.status === 'running' || app.status === 'stopped') &&
  Number(app.version) < Number(metadata.latestVersion) &&
  app.ignoredVersion !== metadata.latestVersion;

/** The updates that wait on the servers this one may manage: every one among equal servers, and the others of a main server. */
export function usePairedUpdates() {
  const cluster = useCluster();
  const visible = useWindowVisible();
  const queryClient = useQueryClient();
  const servers = cluster.data?.role === 'admin' ? pairedServers(cluster.data) : [];
  const orders = usePowerOrders();
  useRefreshAfterPower(orders);
  const inventories = useQueries({
    queries: servers.map((server) => ({
      ...serverAppsQuery(server),
      enabled: visible,
      refetchInterval: ({ state }: Query<ServerApps>) =>
        state.data?.installed.some((item) => item.app.status === 'updating' || updatable(item))
          ? 5000
          : appsPace(state.data?.offline, undefined, orders[server.id]),
      retry: false,
    })),
  });
  const statuses = useQueries({
    queries: servers.map((server) => ({
      ...updateStatusQuery(server),
      enabled: visible,
      refetchInterval: statusPace,
    })),
  });
  const releases = useQueries({
    queries: servers.map((server, index) => ({
      ...pairedReleaseQuery(server),
      enabled: visible && !inventories[index]?.data?.offline,
      refetchInterval: ({ state }: Query<PairedRelease>) => (state.status === 'error' || state.data?.release === undefined ? 30_000 : false),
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
      order: orders[server.id],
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
        !['queued', 'running', 'recovering', 'interrupted'].includes(job?.state ?? ''),
    );
    const ready = Boolean(fit && waiting?.imageManifestUrl && status?.currentTag === version);
    const problem =
      state.kind !== 'online'
        ? undefined
        : job && !['complete', 'queued', 'running', 'recovering'].includes(job.state)
          ? `The last update did not finish. ${job.message || job.state}`
          : waiting && !ready && !found?.isFetching
            ? status?.reason || 'This server can’t update itself right now'
            : release === undefined && found?.data
              ? uncheckedRelease
              : undefined;
    return {
      server,
      state,
      version,
      release: release ?? undefined,
      waiting,
      fit,
      ready,
      job,
      way: updateWay(state.kind === 'updating' ? job : undefined, state.label === 'Connecting'),
      problem,
      connection: status && (status.available ? 'System connected' : status.reason || 'System service disconnected.'),
    };
  });
  return { servers, apps, orbis };
}
export type PairedUpdates = ReturnType<typeof usePairedUpdates>;

/** Asks other servers to update one app each. */
export function useUpdatePairedApps() {
  const queryClient = useQueryClient();
  return useMutation({
    meta: { invalidates: (key: readonly unknown[]) => key[0] === 'cluster-server' && key[2] === 'apps' },
    mutationFn: async (copies: { server: ClusterServer; item: InstalledApp }[]) => {
      const answers = await Promise.allSettled(
        copies.map(async ({ server, item: { app, info } }) => {
          const answer = await command<{ accepted: boolean; message?: string }>(server.id, 'app', {
            name: info.name,
            command: { action: 'update', urn: info.urn, installation: { id: app.id, createdAt: app.createdAt } },
          });
          if (!answer.accepted) throw new Error(answer.message);
        }),
      );
      refuse(answers, copies);
    },
    onError: (error) => void toast.error(error.message, { duration: 8000 }),
    onSettled: () => queryClient.invalidateQueries({ queryKey: ['tasks'] }),
  });
}

const nameOf = (asked?: { server: ClusterServer; item?: InstalledApp }) =>
  asked?.item ? `${asked.item.info.name} on ${asked.server.name}` : asked?.server.name;

/** Names every server that said no. */
export function refuse(answers: PromiseSettledResult<unknown>[], asked: { server: ClusterServer; item?: InstalledApp }[]) {
  const refused = answers.flatMap((answer, index) =>
    answer.status === 'rejected' ? [`${nameOf(asked[index])}: ${answer.reason instanceof Error ? answer.reason.message : 'No answer.'}`] : [],
  );
  if (refused.length) throw new Error(refused.join('\n'));
}

type RowProps = PairedUpdates['apps'][number] & {
  /** Other paired servers with the same update. */
  others?: PairedUpdates['apps'];
  /** This server has it as well, so its own review decides. */
  here?: string;
};

export function PairedAppUpdateRow({ server, item, single, others = [], here }: RowProps) {
  const { user } = useAppContext();
  const anchor = useRef<HTMLButtonElement>(null);
  const [asked, setAsked] = useState<InstalledApp>();
  const { app, info, metadata } = item;
  const task = usePairedAppTask(server, info.urn);
  const [appId = '', storeId = ''] = info.urn.split(':');
  const update = useUpdatePairedApps();
  const busy = Boolean(task) || update.isPending || app.status === 'updating';
  const close = () => setAsked(undefined);
  const alone = () => asked && update.mutate([{ server, item: asked }]);
  const paired = () => asked && update.mutate([{ server, item: asked }, ...others]);
  const names = [...(here ? [here] : []), ...others.map((other) => other.server.name)];
  return (
    <AppUpdateLine
      urn={info.urn}
      name={info.name}
      logoUrl={pairedIconUrl(server, info.urn)}
      versions={versionsOf(item, updatable(item))}
      status={busy ? 'Updating' : undefined}
      appPath={`/apps/servers/${encodeURIComponent(server.id)}/${encodeURIComponent(storeId)}/${encodeURIComponent(appId)}`}
      source={info.source}
      nextVersion={metadata.latestDockerVersion}
    >
      {(present) => (
        <>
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
                if (!busy) setAsked(item);
              }}
            />
          ) : null}
          {here ? (
            <AppUpdateReview
              anchor={anchor}
              open={Boolean(asked)}
              onClose={close}
              urn={info.urn}
              appName={info.name}
              busy={busy}
              elsewhere={{ names, run: paired }}
              only={{ name: server.name, run: alone }}
              reviewPath={`/apps/${encodeURIComponent(storeId)}/${encodeURIComponent(appId)}/update`}
              returnPath="/updates?section=apps"
            />
          ) : (
            <UpdateQuestion
              open={Boolean(asked)}
              anchor={anchor}
              title={names.length ? `Update ${info.name}` : `Update ${info.name} on ${server.name}`}
              text={names.length ? waitsToo(names) : undefined}
              name={server.name}
              elsewhere={
                names.length
                  ? {
                      names,
                      run: () => {
                        close();
                        paired();
                      },
                    }
                  : undefined
              }
              confirmLabel="Update"
              onClose={close}
              onConfirm={() => {
                close();
                alone();
              }}
            />
          )}
        </>
      )}
    </AppUpdateLine>
  );
}

/** Starts Orbis updates on other servers, and `after` once all of them agreed. */
export function useUpdatePairedOrbis() {
  const queryClient = useQueryClient();
  return useMutation({
    meta: { invalidates: false },
    mutationFn: async ({ chosen, after }: { chosen: PairedUpdates['orbis']; after?: () => void }) => {
      const answers = await Promise.allSettled(
        chosen.map(async ({ server, waiting }) => {
          const { planId } = await command<Plan>(server.id, 'plan-orbis', { tag: waiting?.tag });
          await command(server.id, 'apply-orbis', { planId });
        }),
      );
      await queryClient.invalidateQueries({
        predicate: ({ queryKey }) => queryKey[0] === releaseKey || (queryKey[0] === 'cluster-server' && queryKey[2] === 'update-status'),
      });
      refuse(answers, chosen);
      after?.();
    },
    onError: (error) => void toast.error(error.message, { duration: 8000 }),
  });
}

function ThemedWay({ way }: { way: UpdateWay }) {
  return <RecoveryProgressBar label="Updating Orbis" percentage={Math.floor(useCoast(way.at, true, way.to) * 100)} />;
}

/** Orbis on another server, in the place where this page shows its own. */
export function PairedOrbisCard({
  entry,
  elsewhere,
  pending,
  onUpdate,
  onRetry,
  children,
}: {
  entry: PairedUpdates['orbis'][number];
  elsewhere?: Elsewhere;
  pending: boolean;
  onUpdate: () => void;
  onRetry: () => void;
  children?: ReactNode;
}) {
  const { user } = useAppContext();
  const anchor = useRef<HTMLButtonElement>(null);
  const [asked, setAsked] = useState(false);
  const { server, state, version, waiting, ready, job, way, problem } = entry;
  const themed = useThemed();
  const updating = state.kind === 'updating';
  const close = () => setAsked(false);
  return (
    <section part="card" className="desktop-updates-card desktop-updates-card-orbis" aria-labelledby="paired-orbis-title">
      <div className="desktop-updates-product">
        <div className="desktop-updates-card-head desktop-updates-product-head">
          <h2 part="card.title" id="paired-orbis-title">
            Orbis
          </h2>
          {version ? (
            <>
              <p>
                Installed <strong>{orbisName(version)}</strong>
              </p>
              <p className="desktop-build-number">{formatOrbisVersion(version)}</p>
            </>
          ) : null}
        </div>
        <div className="desktop-updates-product-content">
          <div className="desktop-update-summary">
            <div aria-live="polite">
              {updating ? null : state.kind !== 'online' ? (
                <p>{state.kind === 'offline' ? state.label : `${state.label}…`}</p>
              ) : waiting ? (
                <p>
                  Update available <strong>{orbisName(waiting.tag)}</strong>
                </p>
              ) : version && !problem ? (
                <p>Up to date</p>
              ) : null}
            </div>
            {state.kind === 'offline' ? (
              <button part="button" type="button" className="desktop-update-action secondary" onClick={onRetry}>
                Retry
              </button>
            ) : user.operator && (ready || updating) ? (
              <UpdateDownloadButton
                ref={anchor}
                busy={updating || pending}
                aria-label={updating ? `${server.name}: Updating Orbis` : `Update Orbis on ${server.name}`}
                aria-disabled={updating || pending || undefined}
                aria-haspopup="dialog"
                aria-expanded={asked}
                onClick={() => {
                  if (!updating && !pending) setAsked(true);
                }}
              />
            ) : null}
          </div>
        </div>
        <div className="desktop-updates-artwork" data-brand="orbis" aria-hidden="true">
          <OrbisLogo size={80} plain />
        </div>
      </div>
      {updating ? (
        <section part="notice" className="desktop-update-job is-busy" aria-label="Orbis update status" aria-live="polite">
          <strong part="notice.title">Installing Orbis</strong>
          <span part="notice.text">{job?.message || `${server.name} comes back by itself.`}</span>
          {themed && way ? <ThemedWay way={way} /> : null}
        </section>
      ) : null}
      {problem ? (
        <p part="notice" data-level="error" className="desktop-update-note" role="alert">
          {problem}
        </p>
      ) : null}
      {children}
      <UpdateQuestion
        open={asked && ready}
        anchor={anchor}
        title={elsewhere ? 'Update Orbis' : `Update Orbis on ${server.name}?`}
        text={elsewhere ? `${waitsToo(elsewhere.names)} Apps keep running.` : 'Apps keep running.'}
        name={server.name}
        elsewhere={
          elsewhere && {
            ...elsewhere,
            run: () => {
              close();
              elsewhere.run();
            },
          }
        }
        confirmLabel="Update"
        onClose={close}
        onConfirm={() => {
          close();
          onUpdate();
        }}
      />
    </section>
  );
}
