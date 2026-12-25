import { AppLogo } from '@/components/app-logo/app-logo';
import { DockerHealth } from '@/components/docker-health/docker-health';
import { Button } from '@/components/ui/Button';
import { useAppLauncher } from '@/desktop/app-launcher';
import { appDestinations } from '@/desktop/app-destinations';
import { clusterRequest, useCluster, type ClusterServer } from '@/desktop/cluster';
import { serverPath, type ClusterManagedApp } from '@/desktop/cluster-views';
import { DelayedRouteLoading } from '@/desktop/route-loading';
import { useWindowVisible } from '@/desktop/window-visibility';
import { usePlatformAccess } from '@/desktop/platform-access-context';
import { isTailscaleAddress } from '@/desktop/platform-access';
import { PrivateAppLaunchNotice } from '@/desktop/tailscale-access';
import { pairedPrivateAccessMessage, usePairedPlatformAccess } from '@/desktop/cluster-platform-access';
import { AppClientConnection } from '../components/app-client-connection/app-client-connection';
import { useDockBack } from '@/desktop/dock-back';
import { IconArrowLeft } from '@tabler/icons-react';
import { useQuery, useSuspenseQuery } from '@tanstack/react-query';
import { useState, type ReactNode } from 'react';
import type { ContainerTelemetry } from '@runtipi/common/schemas';
import { Link, useNavigate, useParams } from 'react-router';
import AppDetailsPage from './app-details-page';
import CustomAppDetailsPage from './custom-app-details-page';
import { useStorePreview } from './store-preview-context';
import { useAppContext } from '@/context/app-context';
import { PairedAppLogs } from '../containers/app-logs/paired-app-logs';
import { PairedAppActions, usePairedAppTask } from '../containers/app-actions/paired-app-actions';
import '../containers/app-workspace/app-workspace.css';

type ServerApps = {
  installed: ClusterManagedApp[];
  addresses: { localDomain?: string; sslPort?: number };
  /** What this server lets its admin server do with an app. An older Orbis names nothing. */
  actions?: string[];
};

export default function ClusterAppPreview() {
  const { serverId, appId, storeId } = useParams<{ serverId: string; appId: string; storeId: string }>();
  const cluster = useCluster();
  const server = cluster.data?.servers.find((entry) => entry.id === serverId);
  if (cluster.isPending) return <DelayedRouteLoading label="Loading paired server…" />;
  if (!server || !appId || !storeId) return <UnavailablePreview>This server is no longer paired.</UnavailablePreview>;
  if (server.local) return storeId === '_user' ? <CustomAppDetailsPage /> : <AppDetailsPage />;
  return <PairedAppPreview server={server} urn={`${appId}:${storeId}`} />;
}

function PairedAppPreview({ server, urn }: { server: ClusterServer; urn: string }) {
  const visible = useWindowVisible();
  const preview = useStorePreview();
  const openApp = useAppLauncher();
  const access = usePlatformAccess();
  const { user } = useAppContext();
  const task = usePairedAppTask(server, urn);
  const [showLogs, setShowLogs] = useState(false);
  const privateAccess = usePairedPlatformAccess(visible);
  const inventory = useSuspenseQuery({
    queryKey: ['cluster-server', server.id, 'apps'],
    queryFn: () => clusterRequest<ServerApps>(`/servers/${encodeURIComponent(server.id)}/read/apps`),
    refetchInterval: ({ state }) => {
      if (!visible) return false;
      const status = state.data?.installed.find(({ info }) => info.urn === urn)?.app.status;
      return (task && task.status !== 'unconfirmed') || (status && !['running', 'stopped', 'missing'].includes(status)) ? 3000 : 30_000;
    },
    refetchIntervalInBackground: false,
    staleTime: 29_000,
    retry: false,
  });
  const containers = useQuery({
    queryKey: ['cluster-server', server.id, 'containers'],
    queryFn: () => clusterRequest<ContainerTelemetry>(`/servers/${encodeURIComponent(server.id)}/read/containers`),
    enabled: visible,
    refetchInterval: visible ? 30_000 : false,
    refetchIntervalInBackground: false,
    staleTime: 29_000,
    retry: false,
  });
  const entry = inventory.data.installed.find((app) => app.info.urn === urn);
  const appKey = `${server.id}/${urn}`;
  const privateApp = privateAccess.apps.get(appKey);
  const tcpEndpoints = privateAccess.tcpEndpoints.get(appKey);
  const udpEndpoints = privateAccess.udpEndpoints.get(appKey);
  const dashboard = privateAccess.dashboards.get(server.id);
  const [appId, storeId] = urn.split(':');
  const manageUrl = serverPath(
    server,
    `/apps/${storeId === '_user' ? '' : `${encodeURIComponent(storeId ?? '')}/`}${encodeURIComponent(appId ?? '')}`,
    dashboard,
  );
  const logoUrl = `/api/cluster/servers/${encodeURIComponent(server.id)}/icon?urn=${encodeURIComponent(urn)}`;
  const hostname = manageUrl ? new URL(manageUrl).hostname : '';
  const privateServer = access.restricted || isTailscaleAddress(hostname);
  const launchUrl =
    entry && !inventory.isError && entry.info.available && entry.app.status === 'running' && !entry.info.no_gui
      ? privateServer
        ? (privateApp?.url ?? undefined)
        : manageUrl
          ? appDestinations(entry, inventory.data.addresses, hostname)[0]?.url
          : undefined
      : undefined;
  const navigate = useNavigate();
  const docked = useDockBack(entry && !preview?.split ? 'Back to Apps' : null, () => (preview ? preview.close() : void navigate('/apps')));
  if (!entry) return <UnavailablePreview>This app is no longer installed on {server.name}.</UnavailablePreview>;
  const offered = user.operator && !inventory.isError ? (inventory.data.actions ?? []) : [];
  const logsOffered = offered.includes('logs') && entry.app.status === 'running';
  const openControls = (
    <>
      {launchUrl ? (
        <Button asChild className={offered.length ? 'action-button app-launch-button' : undefined}>
          <a
            href={launchUrl}
            target="_blank"
            rel="noopener noreferrer"
            onClick={(event) => {
              if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
              if (
                openApp({
                  urn: `${server.id}/${urn}`,
                  name: entry.info.name,
                  categories: entry.info.categories,
                  recentKey: `${server.id}/${urn}`,
                  serverName: server.name,
                  logoUrl,
                  launchUrl,
                  manageUrl: manageUrl ?? undefined,
                  status: entry.app.status,
                })
              )
                event.preventDefault();
            }}
          >
            Open app
          </a>
        </Button>
      ) : null}
      {access.restricted &&
      !inventory.isError &&
      entry.info.available &&
      entry.app.status === 'running' &&
      (entry.info.no_gui || tcpEndpoints || udpEndpoints) ? (
        <AppClientConnection
          className={offered.length ? 'action-button app-launch-button' : undefined}
          urn={urn}
          name={entry.info.name}
          connection={{ tcpEndpoints, udpEndpoints, reason: privateApp?.reason, pending: privateAccess.pending, failed: privateAccess.failed }}
        />
      ) : null}
    </>
  );
  return (
    <div className="app-workspace" data-testid="paired-app-details">
      {docked ? null : (
        <Link
          className="app-workspace-back"
          to={preview?.closePath ?? '/apps'}
          onClick={(event) => {
            if (preview && event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey) {
              event.preventDefault();
              preview.close();
            }
          }}
        >
          <IconArrowLeft size={16} aria-hidden="true" /> <span className="orbis-control-label">Apps</span>
        </Link>
      )}
      <header className="app-workspace-hero">
        <div className="app-workspace-logo">
          <AppLogo urn={urn} url={logoUrl} size={96} alt="" />
        </div>
        <div className="app-workspace-identity">
          <h2>{entry.info.name}</h2>
          <p>Installed on {server.name}</p>
          <div className="app-workspace-state">
            <DockerHealth appUrn={urn} telemetry={containers.data} stale={containers.isError || inventory.isError} />
          </div>
        </div>
        {offered.length ? (
          <div className="app-workspace-controls">
            <PairedAppActions server={server} entry={entry} offered={offered} busy={Boolean(task)}>
              {openControls}
            </PairedAppActions>
          </div>
        ) : (
          <div className="app-workspace-controls app-workspace-controls-paired">{openControls}</div>
        )}
      </header>
      {privateServer && !launchUrl && !inventory.isError && entry.info.available && entry.app.status === 'running' && !entry.info.no_gui ? (
        <PrivateAppLaunchNotice message={pairedPrivateAccessMessage(privateApp, privateAccess.pending, privateAccess.failed, access.status)} />
      ) : null}
      <dl className="app-workspace-facts">
        <div>
          <dt>Server</dt>
          <dd>{server.name}</dd>
        </div>
        <div>
          <dt>Installed revision</dt>
          <dd>{entry.app.version}</dd>
        </div>
        <div>
          <dt>Store</dt>
          <dd>{storeId === '_user' ? 'Custom application' : storeId}</dd>
        </div>
        <div>
          <dt>Status</dt>
          <dd>{inventory.isError ? 'Unavailable' : entry.app.status.replaceAll('_', ' ')}</dd>
        </div>
      </dl>
      {inventory.isError ? <p role="alert">The paired server is unavailable. Showing the previous app inventory.</p> : null}
      <p>App settings and additional details are available on {server.name}.</p>
      <div className="d-flex flex-wrap gap-2">
        {manageUrl && (!privateServer || dashboard) ? (
          <Button asChild>
            <a href={manageUrl} target="_blank" rel="noopener noreferrer">
              Manage on {server.name}
            </a>
          </Button>
        ) : null}
        {logsOffered ? (
          <Button aria-expanded={showLogs} onClick={() => setShowLogs(!showLogs)}>
            {showLogs ? 'Hide logs' : 'Show logs'}
          </Button>
        ) : null}
      </div>
      {logsOffered && showLogs ? (
        <div className="mt-3">
          <PairedAppLogs key={appKey} server={server} urn={urn} />
        </div>
      ) : null}
    </div>
  );
}

function UnavailablePreview({ children }: { children: ReactNode }) {
  const preview = useStorePreview();
  const navigate = useNavigate();
  return (
    <div className="store-preview-error" role="alert">
      <p>{children}</p>
      <button type="button" onClick={() => (preview ? preview.close() : void navigate('/apps'))}>
        Back to Apps
      </button>
    </div>
  );
}
