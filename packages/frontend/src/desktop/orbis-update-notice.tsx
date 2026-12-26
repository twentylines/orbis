import { IconAlertTriangle, IconDownload, IconRefresh } from '@tabler/icons-react';
import { Link } from 'react-router';
import { useCluster } from './cluster';
import { orbisName } from './orbis-version';
import { useCoreUpdateBusy, useHostUpdateWatch } from './host-update-watch';

export function useOrbisUpdateNotice() {
  const { offer } = useHostUpdateWatch();
  if (!offer) return null;
  const { busy, release, latest } = offer;
  const status = latest?.installedStatus;
  if (!busy && !release && !status) return null;
  const critical = status === 'critical' || release?.priority === 'critical';
  const label = busy
    ? 'Updating Orbis'
    : status === 'critical'
      ? 'Security warning'
      : critical
        ? 'Critical update'
        : status
          ? 'Deprecated build'
          : `Update to ${orbisName(release?.tag ?? '')}`;
  return { label, busy, critical, warns: critical || Boolean(status) };
}

export function OrbisUpdateNotice() {
  const cluster = useCluster();
  const notice = useOrbisUpdateNotice();
  if (!notice) return null;
  const { label, busy, critical, warns } = notice;
  return (
    <Link
      to="/updates"
      className={`desktop-update-notice${critical ? ' desktop-update-notice-critical' : ''}`}
      aria-label={label}
      onClick={(event) => {
        if (!event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey && cluster.data?.localId) cluster.select(cluster.data.localId);
      }}
    >
      {busy ? (
        <IconRefresh className="orbis-update-spinning" size={18} aria-hidden="true" />
      ) : warns ? (
        <IconAlertTriangle size={18} aria-hidden="true" />
      ) : (
        <IconDownload size={18} aria-hidden="true" />
      )}
      <span>{label}</span>
    </Link>
  );
}

export function OrbisUpdateIcon() {
  const busy = useCoreUpdateBusy();
  return <IconRefresh className={busy ? 'orbis-update-spinning' : undefined} size={22} stroke={1.7} aria-hidden="true" />;
}
