import { IconAlertTriangle, IconRefresh } from '@tabler/icons-react';
import { useQuery } from '@tanstack/react-query';
import { lazy, Suspense } from 'react';
import { Link } from 'react-router';
import { getInstalledAppsOptions } from '@/api-client/@tanstack/react-query.gen';
import { useStartupComplete } from '@/components/startup/startup-boundary';
import { useMinute, useWidgetPlace } from '@/modules/widgets/widget-data';
import { useCluster } from '../cluster';
import { DesktopTaskLink } from '../desktop-task-link';
import { HostBatteryIndicator } from '../host-battery';
import { useOrbisUpdateNotice } from '../orbis-update-notice';
import { useDesktopPreferences } from '../preferences';
import { TailscaleAccessControl } from '../tailscale-control';
import { useWindowVisible } from '../window-visibility';

const Widget = lazy(() => import('@/modules/widgets/widget-view').then((module) => ({ default: module.Widget })));

function Updates() {
  const settled = useStartupComplete();
  const visible = useWindowVisible();
  const { data = 0 } = useQuery({
    ...getInstalledAppsOptions(),
    enabled: settled && visible,
    staleTime: 60_000,
    select: ({ installed }) =>
      installed.filter(({ app, metadata }) => app.version < metadata.latestVersion && app.ignoredVersion !== metadata.latestVersion).length,
  });
  const notice = useOrbisUpdateNotice();
  const cluster = useCluster();
  const count = data + (notice && !notice.busy ? 1 : 0);
  const words = count ? `${count} ${count === 1 ? 'update' : 'updates'}` : 'Updates';
  return (
    <Link
      to="/updates"
      className="bar-updates"
      data-urgent={notice?.warns || notice?.busy || undefined}
      aria-label={notice ? `${words}. ${notice.label}` : words}
      onClick={(event) => {
        if (!event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey && cluster.data?.localId) cluster.select(cluster.data.localId);
      }}
    >
      {notice?.warns && !notice.busy ? (
        <IconAlertTriangle className="bar-warns" size={18} aria-hidden="true" />
      ) : (
        <IconRefresh className={notice?.busy ? 'orbis-update-spinning' : undefined} size={18} aria-hidden="true" />
      )}
      {count ? (
        <span className="bar-badge" data-warns={notice?.warns || undefined} aria-hidden="true">
          {count}
        </span>
      ) : null}
    </Link>
  );
}

function Clock() {
  const { timeFormat } = useDesktopPreferences().preferences.appearance;
  const now = useMinute(useWindowVisible());
  return (
    <time className="bar-clock" dateTime={new Date(now).toISOString()}>
      {new Date(now).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit', hour12: timeFormat === '12h' })}
    </time>
  );
}

function Pinned() {
  const { placed } = useWidgetPlace('bar');
  if (!placed.length) return null;
  return (
    <div className="bar-pinned bar-button">
      <Suspense fallback={null}>
        {placed.map(({ key, widget }) => (
          <Widget key={key} id={widget} size="bar" />
        ))}
      </Suspense>
    </div>
  );
}

export function BarStatus() {
  return (
    <>
      <Pinned />
      <div className="bar-status bar-button">
        <TailscaleAccessControl place="bar" />
        <Updates />
        <DesktopTaskLink quiet />
        <HostBatteryIndicator />
        <Clock />
      </div>
    </>
  );
}
