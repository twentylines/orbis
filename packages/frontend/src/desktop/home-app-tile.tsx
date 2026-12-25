import { appHealthSnapshot } from './container-health';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router';
import { IconSettings } from '@tabler/icons-react';
import { AppLogo } from '@/components/app-logo/app-logo';
import '@/components/docker-health/docker-health.css';
import { useAppLauncher } from './app-launcher';
import { AppTabIndicator } from './app-tab-indicator';
import { openFromLink, useOpensInTab, type ClusterApp } from './paired-apps';

/** An app of the chosen servers on Home. One click opens it, or shows why it cannot be opened from here. */
export function HomeAppTile({ app, serverName, editing = false }: { app: ClusterApp; serverName?: string; editing?: boolean }) {
  const openApp = useAppLauncher();
  const opensInTab = useOpensInTab()(app);
  const { entry, request, path, stale, updateAvailable, logoUrl } = app;
  const { name, urn } = entry.info;
  const { t } = useTranslation();
  const launch = (event: React.MouseEvent<HTMLAnchorElement>) => (editing ? event.preventDefault() : openFromLink(event, openApp, request));
  const running = !stale && entry.app.status === 'running';
  const health = running && app.docker && appHealthSnapshot(app.docker.data, urn, app.docker.stale);
  const warning = health && !['healthy', 'running', 'unknown'].includes(health.state) ? health : undefined;
  const status = stale ? 'Offline' : (warning?.label ?? t(`APP_STATUS_${entry.app.status.toUpperCase()}`));
  return (
    <>
      <Link
        draggable={false}
        tabIndex={editing ? -1 : undefined}
        to={request?.launchUrl ?? path}
        target={request ? '_blank' : undefined}
        rel={request ? 'noopener noreferrer' : undefined}
        className="workspace-app"
        onClick={launch}
        onAuxClick={launch}
        aria-label={`${name}${serverName ? ` on ${serverName}` : ''}, ${status}${opensInTab ? ', opens in a new tab' : ''}${updateAvailable ? ', update available' : ''}`}
      >
        <AppLogo urn={urn} url={logoUrl} size={54} alt="" />
        <span className="workspace-app-copy">
          <span className="workspace-app-title">
            <strong>
              {name}
              {opensInTab ? (
                <>
                  {'\u2060'}
                  <AppTabIndicator />
                </>
              ) : null}
            </strong>
          </span>
          {updateAvailable ? <small>Update available</small> : null}
          <span className="docker-health" data-health={warning?.state ?? (running ? 'running' : 'stopped')}>
            <i aria-hidden="true" />
            <span>{serverName ? `${status} · ${serverName}` : status}</span>
          </span>
        </span>
      </Link>
      {editing ? null : (
        <Link className="workspace-app-manage" to={path} aria-label={`Manage ${name}${serverName ? ` on ${serverName}` : ''}`}>
          <IconSettings size={17} aria-hidden="true" />
        </Link>
      )}
    </>
  );
}
