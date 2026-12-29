import { AppLogo } from '@/components/app-logo/app-logo';
import { ServerMark } from '@/components/server-mark/server-mark';
import { WrapWords } from '@/components/wrap-words/wrap-words';
import type { AppInfo, AppStatus as AppStatusType } from '@/types/app.types';
import { IconAlertCircle, IconDownload, IconRotateClockwise, IconServer, IconSparkles } from '@tabler/icons-react';
import { memo } from 'react';
import { appHealthSnapshot, sameAppHealth, displayedAppStatus, appMark } from '@/desktop/container-health';
import { useTranslation } from 'react-i18next';
import { AppStatus } from '../app-status/app-status';
import './app-tile.css';
import type { ContainerTelemetry } from '@runtipi/common/schemas';
import { AppTabIndicator } from '@/desktop/app-tab-indicator';

type AppTileInfo = Pick<AppInfo, 'urn' | 'name'> & Partial<Pick<AppInfo, 'short_desc' | 'deprecated'>>;

type AppTileProps = {
  info: AppTileInfo;
  logoUrl?: string;
  status: AppStatusType;
  updateAvailable: boolean;
  pendingRestart?: boolean;
  recentlyInstalled?: boolean;
  opensInTab?: boolean;
  selected?: boolean;
  /** SERVER/app:store for an app of a paired server, so that a menu acts on that one. */
  target?: string;
  /** The paired server this app runs on. */
  place?: string;
  /** The server of that name, for its picture. */
  placeId?: string;
  /** That server does not answer, so this is what it last said. */
  away?: 'offline' | 'suspended';
  docker?: { data?: ContainerTelemetry; stale: boolean };
};

export const AppTile = memo(
  function AppTile({
    info,
    logoUrl,
    status,
    updateAvailable,
    pendingRestart,
    recentlyInstalled,
    opensInTab,
    selected,
    target = info.urn,
    place,
    placeId,
    away,
    docker,
  }: AppTileProps) {
    const { t } = useTranslation();
    const health = appHealthSnapshot(docker?.data, info.urn, docker?.stale);

    const shown = displayedAppStatus(status, health);
    const mark = appMark(shown, health);
    const notice = pendingRestart
      ? { Icon: IconRotateClockwise, label: t('MY_APPS_PENDING_RESTART') }
      : updateAvailable
        ? { Icon: IconDownload, label: t('MY_APPS_UPDATE_AVAILABLE') }
        : info.deprecated
          ? { Icon: IconAlertCircle, label: t('MY_APPS_DEPRECATED') }
          : recentlyInstalled
            ? { Icon: IconSparkles, label: 'New' }
            : null;

    return (
      <div part="card app" data-app={target} {...mark} data-state={selected ? 'active' : undefined} className="card card-sm card-link app-tile">
        <div className="card-body d-flex gap-3 align-items-start app-tile-body">
          <AppLogo part="app.icon" alt={`${info.name} logo`} urn={info.urn} url={logoUrl} size={60} />
          <div className="d-flex flex-column app-tile-copy">
            <div className="d-flex align-items-center gap-2">
              <span part="app.label" className="fw-bolder app-tile-name">
                <WrapWords text={info.name} />
              </span>
              {opensInTab ? <AppTabIndicator /> : null}
            </div>
            {info.short_desc ? (
              <div part="app.detail" className="text-muted app-tile-description">
                {info.short_desc}
              </div>
            ) : null}
            <div className="app-tile-health">
              {status === 'running' && ['unhealthy', 'partial'].includes(health.state) ? (
                <span part="status" {...mark} className="app-tile-health-warning">
                  <span part="status.icon" className="status-dot bg-danger" aria-hidden="true" />
                  <span part="status.label" className="orbis-control-label">
                    {health.label}
                  </span>
                </span>
              ) : (
                <AppStatus status={shown} mark={mark} />
              )}
              {place ? (
                <span part="app.detail" className="app-tile-place">
                  {placeId ? <ServerMark id={placeId} /> : <IconServer size={14} aria-hidden="true" />}
                  <span className="orbis-control-label">{away ? `${place}, ${away}` : place}</span>
                </span>
              ) : null}
            </div>
            {notice ? (
              <span part="status" className="app-tile-notice">
                <notice.Icon part="status.icon" size={14} aria-hidden="true" />
                <span part="status.label" className="orbis-control-label">
                  {notice.label}
                </span>
              </span>
            ) : null}
          </div>
        </div>
      </div>
    );
  },
  (a, b) =>
    a.info === b.info &&
    a.logoUrl === b.logoUrl &&
    a.status === b.status &&
    a.updateAvailable === b.updateAvailable &&
    a.pendingRestart === b.pendingRestart &&
    a.recentlyInstalled === b.recentlyInstalled &&
    a.opensInTab === b.opensInTab &&
    a.selected === b.selected &&
    a.target === b.target &&
    a.place === b.place &&
    a.placeId === b.placeId &&
    a.away === b.away &&
    Boolean(a.docker) === Boolean(b.docker) &&
    sameAppHealth(appHealthSnapshot(a.docker?.data, a.info.urn, a.docker?.stale), appHealthSnapshot(b.docker?.data, b.info.urn, b.docker?.stale)),
);
