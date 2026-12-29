import { LoadingRows } from '@/components/ui/Skeleton/loading-rows';
import { IconAlertTriangle, IconCircleCheck, IconPlayerStop, IconRefresh } from '@tabler/icons-react';
import { useContext, type ReactNode } from 'react';
import { Link } from 'react-router';
import { PastTime } from '@/desktop/past-time';
import { useAppContext } from '@/context/app-context';
import { AppLogo } from '@/components/app-logo/app-logo';
import { SystemHealthAttention } from './system-health-attention';
import { useSystemHealth } from './use-system-health';
import './home-attention.css';

type AttentionApp = { urn: string; id: string; name: string; stopped: boolean };
type Props = { apps: AttentionApp[]; unhealthy: number; loading: boolean; unavailable: boolean; healthUnavailable: boolean; healthPending?: boolean };

export function HomeAttention(props: Props) {
  const health = useSystemHealth();
  const { user } = useAppContext();
  // What needs attention now says nothing about then.
  if (useContext(PastTime) !== null) return <HomeAttentionContent {...props} hasSystemAlert={false} />;
  return (
    <HomeAttentionContent
      {...props}
      canUpdate={user.operator === true}
      critical={Object.entries(health).some(([key, condition]) => key.startsWith('temperature:') && condition.active)}
      hasSystemAlert={Object.values(health).some((condition) => condition.active)}
      systemAlerts={<SystemHealthAttention />}
    />
  );
}

export function HomeAttentionContent({
  apps,
  unhealthy,
  loading,
  unavailable,
  healthUnavailable,
  healthPending = false,
  hasSystemAlert,
  critical = false,
  systemAlerts,
  canUpdate = false,
}: Props & { critical?: boolean; hasSystemAlert: boolean; systemAlerts?: ReactNode; canUpdate?: boolean }) {
  const hasAttention = apps.length > 0 || unhealthy > 0 || hasSystemAlert;
  const statusUnknown = loading || unavailable || healthUnavailable || healthPending;
  return (
    <section
      className="workspace-attention home-attention"
      aria-labelledby="workspace-attention-title"
      data-attention={hasAttention}
      data-critical={critical || unhealthy > 0 || undefined}
    >
      <div className="home-attention-heading">
        <span className="home-attention-symbol" aria-hidden="true">
          {hasAttention || statusUnknown ? <IconAlertTriangle size={22} /> : <IconCircleCheck size={22} />}
        </span>
        <div>
          <h2 id="workspace-attention-title">Needs attention</h2>
          <p>
            {hasAttention
              ? 'Review your server and apps'
              : unavailable || healthUnavailable
                ? 'Some readings are unavailable'
                : statusUnknown
                  ? 'Checking your server and apps'
                  : 'No alerts to review'}
          </p>
        </div>
      </div>
      {systemAlerts}
      {unhealthy > 0 ? (
        <Link className="home-attention-health" to="/monitor?section=usage&health=attention#containers">
          <IconAlertTriangle size={19} aria-hidden="true" />
          <span>
            <strong>
              {unhealthy} {unhealthy === 1 ? 'app needs' : 'apps need'} a health check
            </strong>
            <small>Inspect containers</small>
          </span>
        </Link>
      ) : null}
      {loading ? (
        <LoadingRows label="Loading application status" rows={1} />
      ) : unavailable ? (
        <output className="home-attention-note">Application status is unavailable.</output>
      ) : null}
      {healthUnavailable ? <p className="home-attention-note">Container health is unavailable.</p> : null}
      {apps.length > 0 ? (
        <ul className="home-attention-list">
          {apps.slice(0, 6).map((app) => (
            <li key={app.urn}>
              <Link
                to={`/apps/${encodeURIComponent(app.urn.split(':')[1] ?? '')}/${encodeURIComponent(app.id)}${app.stopped || !canUpdate ? '' : '/update'}`}
                state={app.stopped || !canUpdate ? undefined : { from: '/dashboard' }}
              >
                <AppLogo urn={app.urn} size={34} alt="" />
                <span className="home-attention-app">
                  <strong>{app.name}</strong>
                  <small>
                    {app.stopped ? <IconPlayerStop size={13} aria-hidden="true" /> : <IconRefresh size={13} aria-hidden="true" />}
                    <span className="orbis-control-label">{app.stopped ? 'Stopped' : 'Update available'}</span>
                  </small>
                </span>
                <span className="home-attention-action">
                  <span className="orbis-control-label">{app.stopped ? 'Manage' : canUpdate ? 'Update' : 'Review'}</span>
                </span>
              </Link>
            </li>
          ))}
        </ul>
      ) : null}
      {apps.length > 6 ? (
        <Link className="home-attention-more" to="/apps">
          View all {apps.length} applications
        </Link>
      ) : null}
    </section>
  );
}
