import { DockerHealth } from '@/components/docker-health/docker-health';
import { appCpuPercent } from '@/desktop/whole-host-cpu';
import { formatBytes } from '@/lib/format-bytes';
import { AppLogo } from '@/components/app-logo/app-logo';
import { Button } from '@/components/ui/Button';
import { useAppContext } from '@/context/app-context';
import { useAppLauncher } from '@/desktop/app-launcher';
import { useCluster, type ClusterServer } from '@/desktop/cluster';
import { useDockBack } from '@/desktop/dock-back';
import {
  clusterApp,
  openFromLink,
  pairedContainersQuery,
  pairedDashboard,
  serverAppsQuery,
  useBrowser,
  usePairedServers,
} from '@/desktop/paired-apps';
import { DelayedRouteLoading } from '@/desktop/route-loading';
import { ServerStateLabel, useServerStates } from '@/desktop/server-state';
import { PrivateAppLaunchNotice } from '@/desktop/tailscale-access';
import { useWindowVisible } from '@/desktop/window-visibility';
import type { AppStatus as AppStatusType } from '@/types/app.types';
import { IconArrowLeft } from '@tabler/icons-react';
import { useQuery, useSuspenseQuery } from '@tanstack/react-query';
import { useState, type ReactNode } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import { AppClientConnection } from '../components/app-client-connection/app-client-connection';
import { AppStatus } from '../components/app-status/app-status';
import { PairedAppActions, usePairedAppTask } from '../containers/app-actions/paired-app-actions';
import { PairedAppLogs } from '../containers/app-logs/paired-app-logs';
import AppDetailsPage from './app-details-page';
import CustomAppDetailsPage from './custom-app-details-page';
import { useStorePreview } from './store-preview-context';
import '../containers/app-workspace/app-workspace.css';

export default function ClusterAppPreview() {
  const { serverId, appId, storeId } = useParams<{ serverId: string; appId: string; storeId: string }>();
  const cluster = useCluster();
  const paired = usePairedServers();
  if (cluster.isPending) return <DelayedRouteLoading label="Loading paired server…" />;
  if (serverId && serverId === cluster.data?.localId && appId) return storeId === '_user' ? <CustomAppDetailsPage /> : <AppDetailsPage />;
  const server = paired.find((entry) => entry.id === serverId);
  if (!server || !appId || !storeId) return <UnavailablePreview>This server is no longer paired.</UnavailablePreview>;
  const urn = `${appId}:${storeId}`;
  // Going from one app to another must not carry over an open question.
  return <PairedAppPreview key={`${server.pairing ?? server.id}/${urn}`} server={server} urn={urn} />;
}

function PairedAppPreview({ server, urn }: { server: ClusterServer; urn: string }) {
  const visible = useWindowVisible();
  const preview = useStorePreview();
  const openApp = useAppLauncher();
  const { user } = useAppContext();
  const task = usePairedAppTask(server, urn);
  const [showLogs, setShowLogs] = useState(false);
  const browser = useBrowser(visible);
  const { access, paired } = browser;
  const [state] = useServerStates([server]);
  const inventory = useSuspenseQuery({
    ...serverAppsQuery(server),
    refetchInterval: ({ state }) => {
      if (!visible) return false;
      const status = state.data?.installed.find(({ info }) => info.urn === urn)?.app.status;
      return (task && task.status !== 'unconfirmed') || (status && !['running', 'stopped', 'missing'].includes(status)) ? 3000 : 30_000;
    },
    retry: false,
  });
  const entry = inventory.data.installed.find((app) => app.info.urn === urn);
  const containers = useQuery(
    pairedContainersQuery(server, visible && !inventory.isError && !inventory.data.offline && entry?.app.status === 'running'),
  );
  const navigate = useNavigate();
  const docked = useDockBack(entry && !preview?.split ? 'Back to Apps' : null, () => (preview ? preview.close() : void navigate('/apps')));
  const away = Boolean(inventory.isError || inventory.data.offline);
  const dashboard = away ? undefined : pairedDashboard(server, inventory.data.addresses, browser);
  if (!entry)
    return (
      <UnavailablePreview>
        {away
          ? `${server.name} is ${inventory.data?.offline?.suspended ? 'suspended' : 'offline'}. This app appears here when it is back.`
          : `This app is no longer installed on ${server.name}.`}
      </UnavailablePreview>
    );
  const [appId = '', storeId = ''] = urn.split(':');
  const app = clusterApp(server, entry, inventory.data, away, browser);
  const settingsUrl = dashboard && `${dashboard}/apps/${storeId === '_user' ? '' : `${encodeURIComponent(storeId)}/`}${encodeURIComponent(appId)}`;
  const tcpEndpoints = paired.tcpEndpoints.get(app.key);
  const udpEndpoints = paired.udpEndpoints.get(app.key);
  const running = !away && entry.info.available && entry.app.status === 'running';
  const readings = !containers.isError && containers.data?.available ? containers.data.containers.filter((item) => item.appUrn === urn) : [];
  const cpu = appCpuPercent(readings);
  const memory =
    readings.length && readings.every((item) => item.statsAvailable && item.memoryBytes !== null)
      ? readings.reduce((total, item) => total + (item.memoryBytes ?? 0), 0)
      : null;
  const offered = user.operator && !away ? (inventory.data.actions ?? []) : [];
  const logsOffered = offered.includes('logs') && running;
  const openControls = (
    <>
      {app.request ? (
        <Button asChild className="action-button app-launch-button">
          <a
            data-app-link=""
            href={app.request.launchUrl}
            target="_blank"
            rel="noopener noreferrer"
            onClick={(event) => openFromLink(event, openApp, app.request)}
            onAuxClick={(event) => openFromLink(event, openApp, app.request)}
          >
            Open
          </a>
        </Button>
      ) : null}
      {access.restricted && running && (entry.info.no_gui || tcpEndpoints || udpEndpoints) ? (
        <AppClientConnection
          className="action-button app-launch-button"
          urn={urn}
          name={entry.info.name}
          connection={{ tcpEndpoints, udpEndpoints, reason: paired.apps.get(app.key)?.reason, pending: paired.pending, failed: paired.failed }}
        />
      ) : null}
    </>
  );
  const dashboardButton = dashboard ? (
    <Button asChild>
      <a href={dashboard} target="_blank" rel="noopener noreferrer">
        Open {server.name}
      </a>
    </Button>
  ) : null;
  return (
    <div ref={preview?.onDetailsMount} className="app-workspace" data-testid="paired-app-details">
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
          <AppLogo urn={urn} url={app.logoUrl} size={96} alt="" />
        </div>
        <div className="app-workspace-identity">
          <h2>{entry.info.name}</h2>
          <p>On {server.name}</p>
          <div className="app-workspace-state">
            {state && state.kind !== 'online' ? (
              <ServerStateLabel state={state} />
            ) : running && server.role === 'member' ? (
              <>
                <DockerHealth appUrn={urn} telemetry={containers.data} stale={containers.isError} />
                {cpu !== null ? <span>CPU {Math.round(cpu)}%</span> : null}
                {memory !== null ? <span>Memory {formatBytes(memory)}</span> : null}
              </>
            ) : (
              <AppStatus status={entry.app.status as AppStatusType} />
            )}
          </div>
        </div>
        <div className="app-workspace-controls">
          {away ? null : (
            <PairedAppActions server={server} entry={entry} offered={offered} busy={Boolean(task)} settingsUrl={settingsUrl}>
              {openControls}
            </PairedAppActions>
          )}
        </div>
      </header>
      {app.reason || away ? (
        <div className="app-workspace-notices cluster-app-notice">
          {app.reason && access.restricted ? (
            <PrivateAppLaunchNotice message={app.reason} />
          ) : (
            <span>{app.reason ?? `${server.name} cannot be reached right now. You see its last known apps.`}</span>
          )}
          {dashboardButton}
        </div>
      ) : app.updateAvailable ? (
        <div className="app-workspace-notices">
          <span>Update available</span>
        </div>
      ) : null}
      {logsOffered ? (
        <>
          <Button aria-expanded={showLogs} onClick={() => setShowLogs(!showLogs)}>
            {showLogs ? 'Hide logs' : 'Show logs'}
          </Button>
          {showLogs ? (
            <div className="mt-3">
              <PairedAppLogs key={app.key} server={server} urn={urn} />
            </div>
          ) : null}
        </>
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
