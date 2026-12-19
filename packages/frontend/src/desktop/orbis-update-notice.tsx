import { IconAlertTriangle, IconDownload, IconRefresh } from '@tabler/icons-react';
import { Link } from 'react-router';
import { useCluster } from './cluster';
import { formatOrbisVersion } from './orbis-version';
import { useCoreUpdateBusy, useHostUpdateWatch } from './host-update-watch';

export function OrbisUpdateNotice() {
  const { offer } = useHostUpdateWatch();
  const cluster = useCluster();
  if (!offer) return null;
  const { busy, release, latest } = offer;
  const status = latest?.installedStatus;
  const installer = latest?.installerRequired;
  if (!busy && !release && !status && !installer) return null;
  const critical = status === 'critical' || release?.priority === 'critical' || (installer && latest?.priority === 'critical');
  const label = busy
    ? 'Updating Orbis'
    : status === 'critical'
      ? 'Security warning'
      : installer
        ? 'Installer required'
        : critical
          ? 'Critical update'
          : status
            ? 'Deprecated build'
            : `Update to Orbis ${formatOrbisVersion(release?.tag ?? '')}`;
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
      ) : critical || installer || status ? (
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
