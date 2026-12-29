import { Suspense } from 'react';
import { Link, useLocation } from 'react-router';
import { useQueries } from '@tanstack/react-query';
import { IconBrandDocker } from '@tabler/icons-react';
import type { DockerApp, DockerApps } from '@runtipi/common/schemas';
import { Button } from '@/components/ui/Button';
import { WrapWords } from '@/components/wrap-words/wrap-words';
import { createLazy } from '@/lib/lazy-component';
import { AppTile } from '@/modules/app/components/app-tile/app-tile';
import { useStorePreview } from '@/modules/app/pages/store-preview-context';
import { appsReturnPath } from '@/modules/app/pages/store-preview-navigation';
import type { AppStatus } from '@/types/app.types';
import type { LibraryFilters } from './app-library';
import { clusterRequest, useCluster, type ClusterServer } from './cluster';
import { dockerCardId, dockerStatus, selectDockerApps } from './docker-inventory';
import { useOpensInTab, type ClusterApp, type ClusterServerApps } from './paired-apps';
import { usePlatformAccess } from './platform-access-context';
import { useWindowVisible } from './window-visibility';
import '@/styles/app-grid.css';
import './paired-library.css';

const appClientConnection = createLazy(
  () => import('@/modules/app/components/app-client-connection/app-client-connection'),
  (module) => module.AppClientConnection,
);
const AppClientConnection = appClientConnection.Component;

/** An app of a paired server, between the own ones. It is opened and managed in the same way. */
export function PairedAppTile({ app, paired, place }: { app: ClusterApp; paired: ClusterServerApps['paired']; place?: string }) {
  const opensInTab = useOpensInTab()(app);
  const { key, entry, path, logoUrl, stale } = app;
  const { info } = entry;
  const access = usePlatformAccess();
  const preview = useStorePreview();
  const location = useLocation();
  const tcpEndpoints = paired.tcpEndpoints.get(key);
  const udpEndpoints = paired.udpEndpoints.get(key);
  const connects = access.restricted && !stale && entry.app.status === 'running' && Boolean(info.no_gui || tcpEndpoints || udpEndpoints);
  return (
    <div className="app-link p-2 paired-app-tile">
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
          selected={preview?.split === true && preview.selectedUrn === key}
          docker={app.docker}
          status={(stale ? 'missing' : entry.app.status) as AppStatus}
          updateAvailable={app.updateAvailable}
          opensInTab={opensInTab}
          target={key}
          place={place}
          placeId={place ? app.server.id : undefined}
          away={app.away}
        />
      </Link>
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
  const tile = (
    <div className="card card-sm card-link app-tile">
      <div className="card-body d-flex gap-3 align-items-start app-tile-body">
        <span className="paired-docker-icon">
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
  if (stale || !dashboard) return <div className="app-link p-2">{tile}</div>;
  return (
    <a
      className="app-link p-2"
      href={`${dashboard}/apps#${dockerCardId(app.id)}`}
      target="_blank"
      rel="noopener noreferrer"
      aria-label={`${app.name}, Docker app, opens the dashboard of ${server.name}`}
    >
      {tile}
    </a>
  );
}

/** The Docker apps of paired servers. A server without any takes no space. */
export function PairedDockerApps({ lists, filters }: { lists: ClusterServerApps[]; filters: LibraryFilters }) {
  const visible = useWindowVisible();
  const admin = useCluster().data?.role === 'admin';
  const readings = useQueries({
    queries: lists.map(({ server }) => ({
      queryKey: ['cluster-server', server.id, 'docker-apps', server.pairing],
      queryFn: () => clusterRequest<DockerApps>(`/servers/${encodeURIComponent(server.id)}/read/docker-apps`),
      enabled: visible && admin,
      refetchInterval: 30_000,
      refetchIntervalInBackground: false,
      staleTime: 29_000,
      retry: false,
    })),
  });
  return lists.map((list, index) => {
    const { server, stale, dashboard } = list;
    const reading = readings[index];
    const apps = selectDockerApps(
      (reading?.data?.apps ?? []).filter(({ containers }) => Array.isArray(containers)),
      filters,
    );
    // When nothing answers, the message about the server itself is enough.
    const failed = Boolean(reading?.isError) && !stale;
    if (!apps.length && !failed) return null;
    const title = `Docker apps on ${server.name}`;
    return (
      <section className="paired-docker-apps orbis-managed-apps" aria-label={title} key={server.id}>
        <h2>{title}</h2>
        {failed ? (
          <div part="notice" data-level="error" className="workspace-message" role="alert">
            <p>{reading?.error?.message}</p>
            <Button onClick={() => void reading?.refetch()}>Retry</Button>
          </div>
        ) : null}
        {apps.length ? (
          <div className="row row-cards desktop-installed-grid">
            {apps.map(({ entry }) => (
              <DockerTile key={entry.id} app={entry} server={server} stale={stale || failed} dashboard={dashboard} />
            ))}
          </div>
        ) : null}
      </section>
    );
  });
}
