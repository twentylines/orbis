import { pairedLink } from './app-opening';
import { Suspense, type ReactNode } from 'react';
import { Link, useLocation } from 'react-router';
import { useQueries, type UseQueryResult } from '@tanstack/react-query';
import { IconBrandDocker, IconServer } from '@tabler/icons-react';
import type { DockerApp, DockerApps } from '@runtipi/common/schemas';
import { Button } from '@/components/ui/Button';
import { WrapWords } from '@/components/wrap-words/wrap-words';
import { createLazy } from '@/lib/lazy-component';
import { AppTile } from '@/modules/app/components/app-tile/app-tile';
import { useStorePreview } from '@/modules/app/pages/store-preview-context';
import { appsReturnPath } from '@/modules/app/pages/store-preview-navigation';
import { HomeApplicationsHeading } from '@/modules/dashboard/pages/home-applications-heading';
import { HomeSystemStatus } from '@/modules/dashboard/components/home-system-status';
import type { AppStatus } from '@/types/app.types';
import { AppLibraryControls, useLibraryFilters } from './app-library-controls';
import { selectLibraryApps, type LibraryFilters } from './app-library';
import { useAppLauncher, useOpenedApps } from './app-launcher';
import { clusterRequest, useCluster, type ClusterServer, type ServerReading } from './cluster';
import { ClusterCatalogue } from './cluster-catalogue';
import { ServerRack } from './cluster-rack';
import { dockerCardId, dockerStatus } from './docker-inventory';
import { HomeAppTile } from './home-app-tile';
import { openFromLink, useClusterApps, useOpensInTab, type ClusterApp, type ClusterServerApps } from './paired-apps';
import { useDesktopDisplay } from './preferences';
import { usePlatformAccess } from './platform-access-context';
import { ServerHeading, ServerStateLabel, useServerStates } from './server-state';
import { hostCpuPercent, type Telemetry } from './telemetry';
import { useDesktopWindows } from './window-viewport';
import { useWindowVisible } from './window-visibility';
import '@/styles/app-grid.css';
import './cluster-views.css';

const appClientConnection = createLazy(
  () => import('@/modules/app/components/app-client-connection/app-client-connection'),
  (module) => module.AppClientConnection,
);
const AppClientConnection = appClientConnection.Component;

const percent = (value: number | null | undefined) => (typeof value === 'number' && Number.isFinite(value) ? `${Math.round(value)}%` : '—');
const memoryPercent = (sample?: Telemetry) => {
  const total = sample?.memory.totalBytes;
  const available = sample?.memory.availableBytes;
  return typeof total === 'number' && Number.isFinite(total) && total > 0 && typeof available === 'number' && available >= 0 && available <= total
    ? ((total - available) / total) * 100
    : null;
};

function useScopedServers() {
  const cluster = useCluster();
  const { preferences } = useDesktopDisplay();
  return {
    cluster,
    servers: cluster.merged ? (cluster.data?.servers ?? []) : cluster.selectedServer ? [cluster.selectedServer] : [],
    serverName: (server: ClusterServer) => (server.local ? preferences.serverName : server.name),
  };
}

const ClusterUnavailable = ({ retry }: { retry: () => unknown }) => (
  <p className="workspace-message" role="alert">
    The server list could not be loaded. <Button onClick={() => void retry()}>Retry</Button>
  </p>
);

function useReadings(servers: ClusterServer[]) {
  const visible = useWindowVisible();
  const queries = useQueries({
    queries: servers.map((server) => ({
      queryKey: ['cluster-server', server.id, 'telemetry'],
      queryFn: () => clusterRequest<Telemetry>(`/servers/${encodeURIComponent(server.id)}/read/telemetry`),
      enabled: visible,
      refetchInterval: 10_000,
      refetchIntervalInBackground: false,
      staleTime: 9000,
      retry: 1,
    })),
  });
  return queries.map((query): ServerReading => {
    const sample = query.isError ? undefined : query.data;
    return { cpu: hostCpuPercent(sample?.cpu), memory: memoryPercent(sample), online: query.isPending ? undefined : !!sample };
  });
}

function ServerRows({ servers, serverName }: { servers: ClusterServer[]; serverName: (server: ClusterServer) => string }) {
  const cluster = useCluster();
  const states = useServerStates(servers);
  const readings = useReadings(servers);
  return (
    <ul className="cluster-server-rows">
      {servers.map((server, index) => (
        <li key={server.id}>
          <button type="button" onClick={() => cluster.select(server.id)}>
            <IconServer size={22} aria-hidden="true" />
            <span className="cluster-server-row-copy">
              <strong>
                <WrapWords text={serverName(server)} />
              </strong>
              {states[index] ? <ServerStateLabel state={states[index]} /> : null}
            </span>
            {states[index]?.kind === 'offline' ? null : (
              <span className="cluster-server-row-readings">
                <span>
                  CPU <b>{percent(readings[index]?.cpu)}</b>
                </span>
                <span>
                  Memory <b>{percent(readings[index]?.memory)}</b>
                </span>
              </span>
            )}
          </button>
        </li>
      ))}
    </ul>
  );
}

/** All servers in Monitor. */
export function ClusterOverview() {
  const { cluster, servers, serverName } = useScopedServers();
  const readings = useReadings(servers);
  if (cluster.isError) return <ClusterUnavailable retry={cluster.refetch} />;
  if (!servers.length) return <output className="cluster-view-loading">Loading servers…</output>;
  return (
    <section className="cluster-overview" aria-label="Servers">
      <ServerRack readings={Object.fromEntries(servers.flatMap((server, index) => (readings[index] ? [[server.id, readings[index]]] : [])))} />
      <ServerRows servers={servers} serverName={serverName} />
    </section>
  );
}

const Widget = ({ id, children }: { id: 'applications' | 'activity'; children: ReactNode }) => (
  <div className={`workspace-widget workspace-widget-${id}`}>
    <div className="workspace-widget-content">
      <div className="workspace-widget-material" aria-hidden="true" />
      {children}
    </div>
  </div>
);

/** Home of a paired server, or of all servers together. It looks and works like the own Home. */
export function ClusterHome() {
  const { cluster, servers, serverName } = useScopedServers();
  const roomy = useDesktopWindows();
  const states = useServerStates(servers);
  const lists = useClusterApps(servers);
  const single = cluster.merged ? undefined : servers[0];
  const apps = lists
    .flatMap((list) => list.apps)
    .filter(({ entry }) => entry.info.available)
    .sort((left, right) => left.entry.info.name.localeCompare(right.entry.info.name));
  const away = states.filter(({ kind }) => kind === 'offline').length;
  const failed = lists.filter(({ query }) => query?.isError);
  if (cluster.isError)
    return (
      <div className="workspace" data-startup-ready="true">
        <ClusterUnavailable retry={cluster.refetch} />
      </div>
    );
  return (
    <div className="workspace" data-startup-ready="true">
      <div className="workspace-heading">
        <div className="workspace-heading-copy workspace-greeting">
          <h1>{single ? serverName(single) : cluster.data?.name}</h1>
          <p className="workspace-subline">
            {single ? states[0]?.label : away ? `${servers.length - away} of ${servers.length} servers online` : `${servers.length} servers`}
          </p>
        </div>
      </div>
      <div className="workspace-grid" data-side-status={roomy}>
        <div className="workspace-main-stack">
          <Widget id="applications">
            <section className="workspace-apps" aria-labelledby="workspace-apps-title">
              <div className="workspace-section-heading">
                <HomeApplicationsHeading
                  installed={lists.some(({ query }) => query?.isPending) ? undefined : apps.length}
                  running={apps.filter(({ entry, stale }) => !stale && entry.app.status === 'running').length}
                />
                <div className="workspace-home-app-actions">
                  <Link to="/apps">View all</Link>
                </div>
              </div>
              {failed.map(({ server, query }) => (
                <div className="workspace-message" role="alert" key={server.id}>
                  {serverName(server)}: {query?.error?.message}{' '}
                  <button type="button" onClick={() => void query?.refetch()}>
                    Retry
                  </button>
                </div>
              ))}
              {apps.length ? (
                <div className="workspace-app-region">
                  <div className="workspace-app-list">
                    {apps.map((app) => (
                      <div className="workspace-app-entry" key={`${app.server.id}/${app.entry.info.urn}`}>
                        <HomeAppTile app={app} serverName={single ? undefined : serverName(app.server)} />
                      </div>
                    ))}
                  </div>
                </div>
              ) : lists.some(({ query }) => query?.isPending) ? (
                <div className="workspace-app-skeleton">
                  <span className="visually-hidden">Loading applications</span>
                  <span className="orbis-skeleton" />
                  <span className="orbis-skeleton" />
                </div>
              ) : failed.length ? null : (
                <div className="workspace-message">
                  <p>{away ? 'Apps appear here when the server is back online.' : 'No apps installed.'}</p>
                </div>
              )}
            </section>
          </Widget>
        </div>
        <Widget id="activity">
          {single ? (
            <HomeSystemStatus />
          ) : (
            <section className="workspace-activity" aria-labelledby="cluster-servers-title">
              <div className="workspace-section-heading">
                <div>
                  <h2 id="cluster-servers-title">Servers</h2>
                </div>
              </div>
              <ServerRows servers={servers} serverName={serverName} />
            </section>
          )}
        </Widget>
      </div>
    </div>
  );
}

function ClusterAppTile({ app, paired, opensInTab }: { app: ClusterApp; paired: ClusterServerApps['paired']; opensInTab: boolean }) {
  const { key, server, entry, request, path, logoUrl, stale } = app;
  const { info } = entry;
  const access = usePlatformAccess();
  const openApp = useAppLauncher();
  const preview = useStorePreview();
  const location = useLocation();
  const tcpEndpoints = paired.tcpEndpoints.get(key);
  const udpEndpoints = paired.udpEndpoints.get(key);
  const connects = access.restricted && !stale && entry.app.status === 'running' && Boolean(info.no_gui || tcpEndpoints || udpEndpoints);
  return (
    <div className="app-link p-2 cluster-app-tile" data-opens={request ? true : undefined}>
      <Link
        ref={preview?.onCardMount}
        to={`${path}${appsReturnPath(null, location.search).slice('/apps'.length)}`}
        state={preview?.nextHistory()}
        preventScrollReset
        data-store-app={key}
        aria-controls={preview?.split ? preview.previewId : undefined}
        aria-expanded={preview?.split ? preview.selectedUrn === key : undefined}
        className="app-link"
      >
        <AppTile
          info={info}
          logoUrl={logoUrl}
          status={(stale ? 'missing' : entry.app.status) as AppStatus}
          updateAvailable={app.updateAvailable}
          opensInTab={opensInTab}
        />
      </Link>
      {request ? (
        <Button asChild className="cluster-app-open">
          <a
            href={request.launchUrl}
            target="_blank"
            rel="noopener noreferrer"
            aria-label={`Open ${info.name} on ${server.name}`}
            onClick={(event) => openFromLink(event, openApp, request)}
            onAuxClick={(event) => openFromLink(event, openApp, request)}
          >
            Open
          </a>
        </Button>
      ) : null}
      {connects ? (
        <Suspense fallback={null}>
          <AppClientConnection
            urn={info.urn}
            name={info.name}
            connection={{ tcpEndpoints, udpEndpoints, reason: paired.apps.get(key)?.reason, pending: paired.pending, failed: paired.failed }}
          />
        </Suspense>
      ) : null}
    </div>
  );
}

/** A container that Orbis did not install. It is managed in the dashboard of its own server. */
function DockerTile({ app, server, stale, dashboard }: { app: DockerApp; server: ClusterServer; stale: boolean; dashboard?: string }) {
  const access = usePlatformAccess();
  const tile = (
    <div className="card card-sm card-link app-tile">
      <div className="card-body d-flex gap-3 align-items-start app-tile-body">
        <span className="cluster-docker-icon">
          <IconBrandDocker size={30} stroke={1.5} aria-hidden="true" />
        </span>
        <div className="d-flex flex-column app-tile-copy">
          <span className="fw-bolder app-tile-name">
            <WrapWords text={app.name} />
          </span>
          <div className="text-muted app-tile-description">Docker app</div>
          {stale ? null : (
            <div className="app-tile-health">
              <span className="orbis-control-label text-muted">{dockerStatus(app)}</span>
            </div>
          )}
        </div>
      </div>
    </div>
  );
  if (!dashboard) return <div className="app-link p-2">{tile}</div>;
  return (
    <a
      className="app-link p-2"
      {...pairedLink(access.restricted ? undefined : server)}
      href={`${dashboard}/apps#${dockerCardId(app.id)}`}
      target="_blank"
      rel="noopener noreferrer"
      aria-label={`${app.name}, Docker app, opens the dashboard of ${server.name}`}
    >
      {tile}
    </a>
  );
}

function ServerAppsSection({ list, filters, docker }: { list: ClusterServerApps; filters: LibraryFilters; docker?: UseQueryResult<DockerApps> }) {
  const { server, query, inventory, apps, dashboard } = list;
  const access = usePlatformAccess();
  const opened = useOpenedApps();
  const opensInTab = useOpensInTab();
  const [state] = useServerStates([server]);
  const matching = selectLibraryApps(
    apps.map((app) => ({
      key: app.key,
      name: app.entry.info.name,
      categories: app.entry.info.categories,
      installedAt: app.entry.app.createdAt * 1000,
      searchText: server.name,
      app,
    })),
    filters,
    opened,
  );
  const dockerApps = selectLibraryApps(
    (docker?.data?.apps ?? []).map((app) => ({ key: app.id, name: app.name, searchText: server.name, app })),
    filters,
    opened,
  );
  const known = apps.length + (docker?.data?.apps.length ?? 0);
  // When nothing answers, the message about the server itself is enough.
  const dockerFailed = Boolean(docker?.isError) && !list.stale;
  return (
    <section className="cluster-server-apps orbis-managed-apps" aria-label={`Apps on ${server.name}`}>
      <ServerHeading name={server.name} state={state ?? { kind: 'checking', label: 'Checking' }}>
        {dashboard ? (
          <Button asChild>
            <a
              {...pairedLink(access.restricted ? undefined : server)}
              href={dashboard}
              target="_blank"
              rel="noopener noreferrer"
              aria-label={`Open the dashboard of ${server.name}`}
            >
              Open dashboard
            </a>
          </Button>
        ) : null}
      </ServerHeading>
      {query?.isError ? (
        <div className="workspace-message" role="alert">
          <p>{query.error.message}</p>
          <Button onClick={() => void query.refetch()}>Retry</Button>
        </div>
      ) : null}
      {dockerFailed ? (
        <div className="workspace-message" role="alert">
          <p>
            Docker apps on {server.name}: {docker?.error?.message}
          </p>
          <Button onClick={() => void docker?.refetch()}>Retry</Button>
        </div>
      ) : null}
      {matching.length || dockerApps.length ? (
        <div className="row row-cards desktop-installed-grid">
          {matching.map(({ app }) => (
            <ClusterAppTile key={app.key} app={app} paired={list.paired} opensInTab={opensInTab(app)} />
          ))}
          {dockerApps.map(({ app }) => (
            <DockerTile key={app.id} app={app} server={server} stale={list.stale || dockerFailed} dashboard={dashboard} />
          ))}
        </div>
      ) : query?.isPending || docker?.isLoading ? (
        <output className="cluster-view-loading">Loading apps…</output>
      ) : query?.isError || (dockerFailed && !known) ? null : (
        <p className="cluster-view-empty">
          {known ? 'No apps match these filters.' : inventory?.offline ? 'Apps appear here when the server is back online.' : 'No apps installed.'}
        </p>
      )}
      {inventory?.omitted ? (
        <p className="cluster-view-empty">
          {inventory.omitted} more {inventory.omitted === 1 ? 'app is' : 'apps are'} only listed on {server.name} itself.
        </p>
      ) : null}
    </section>
  );
}

/** The apps of paired servers, one section per server, below the own apps or on their own. */
export function PairedServerApps({ servers, filters }: { servers: ClusterServer[]; filters: LibraryFilters }) {
  const visible = useWindowVisible();
  const admin = useCluster().data?.role === 'admin';
  const lists = useClusterApps(servers);
  const docker = useQueries({
    queries: servers.map((server) => ({
      queryKey: ['cluster-server', server.id, 'docker-apps', server.pairing],
      queryFn: () => clusterRequest<DockerApps>(`/servers/${encodeURIComponent(server.id)}/read/docker-apps`),
      enabled: visible && admin,
      refetchInterval: 30_000,
      refetchIntervalInBackground: false,
      staleTime: 29_000,
      retry: false,
    })),
  });
  return lists.map((list, index) => <ServerAppsSection key={list.server.id} list={list} filters={filters} docker={docker[index]} />);
}

/** Apps of the chosen paired server. */
export function ClusterApps() {
  const { cluster, servers } = useScopedServers();
  const { filters, change } = useLibraryFilters();
  const categories = useClusterApps(servers).flatMap(({ apps }) => apps.flatMap(({ entry }) => entry.info.categories ?? []));
  if (cluster.isError) return <ClusterUnavailable retry={cluster.refetch} />;
  return (
    <div className="orbis-app-library">
      <AppLibraryControls filters={filters} change={change} categories={categories} />
      <PairedServerApps servers={servers} filters={filters} />
    </div>
  );
}

export function ClusterStore() {
  const { cluster, servers, serverName } = useScopedServers();
  const states = useServerStates(servers);
  if (cluster.isError) return <ClusterUnavailable retry={cluster.refetch} />;
  if (!servers.length) return <output className="cluster-view-loading">Loading servers…</output>;
  return (
    <section className="cluster-store" aria-label="Install apps on a server">
      {servers.length === 1 && servers[0] ? (
        <>
          <ServerHeading name={serverName(servers[0])} state={states[0] ?? { kind: 'checking', label: 'Checking' }} />
          <ClusterCatalogue key={servers[0].id} server={servers[0]} />
        </>
      ) : (
        <>
          <h2 className="cluster-store-title">Choose a server</h2>
          <ServerRows servers={servers} serverName={serverName} />
        </>
      )}
    </section>
  );
}
