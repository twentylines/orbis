import type { HealthView } from '@/desktop/container-health';
import { appHealthSnapshot, containerStatus, sameAppHealth } from '@/desktop/container-health';
import { memo } from 'react';
import './docker-health.css';

export const DockerHealth = memo(
  function DockerHealth({
    appUrn,
    telemetry,
    stale = false,
    summary = false,
  }: {
    appUrn: string;
    telemetry?: HealthView;
    stale?: boolean;
    summary?: boolean;
  }) {
    const result = appHealthSnapshot(telemetry, appUrn, stale);
    const normal = summary && (result.state === 'healthy' || result.state === 'running');
    const coverage =
      'checked' in result
        ? result.state === 'running' && result.checked === 0
          ? ' · No Docker healthcheck is configured'
          : result.checked && result.checked < result.total
            ? ` · ${result.checked} of ${result.total} containers have healthchecks`
            : ''
        : '';
    return (
      <span
        part="status"
        data-status={containerStatus[normal ? 'running' : result.state]}
        className="docker-health"
        data-health={normal ? 'running' : result.state}
      >
        <i part="status.icon" aria-hidden="true" />
        <span part="status.label">
          <span className="visually-hidden">Docker: </span>
          {normal ? 'Running' : result.label}
          {coverage ? <span className="visually-hidden">{coverage}</span> : null}
        </span>
      </span>
    );
  },
  (previous, next) =>
    previous.appUrn === next.appUrn &&
    previous.summary === next.summary &&
    sameAppHealth(appHealthSnapshot(previous.telemetry, previous.appUrn, previous.stale), appHealthSnapshot(next.telemetry, next.appUrn, next.stale)),
);
