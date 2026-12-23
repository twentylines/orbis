import { SentinelLogo } from '@/components/orbis-logo/sentinel-logo';
import { useQuery } from '@tanstack/react-query';
import { useId, type PropsWithChildren } from 'react';
import { SentinelStatusError, sentinelStatusLabel, sentinelStatusOptions } from '../sentinel-status';

export function SentinelStatus({ active, children }: PropsWithChildren<{ active: boolean }>) {
  const heading = useId();
  const status = useQuery(sentinelStatusOptions(active));
  const current = status.isError ? undefined : status.data;
  const state = status.isError ? 'error' : current?.state;
  return (
    <section className="desktop-updates-card desktop-updates-sentinel" aria-labelledby={heading}>
      <div className="desktop-sentinel-readings" data-state={state}>
        <div className="desktop-sentinel-product">
          <span className="desktop-updates-artwork">
            <SentinelLogo />
          </span>
          <div className="desktop-sentinel-identity">
            <h2 id={heading}>Sentinel</h2>
            <dl>
              <dt>Version</dt>
              <dd>{status.isPending ? 'Reading…' : (current?.installedVersion ?? 'Not reported')}</dd>
            </dl>
          </div>
        </div>
        <div className="desktop-sentinel-health">
          <dl aria-label="Sentinel status">
            <dt>Status</dt>
            <dd>
              {status.isError ? (
                <span role="alert">{status.error instanceof SentinelStatusError ? status.error.message : 'Sentinel status could not be read.'}</span>
              ) : (
                <output>{status.isPending ? 'Checking…' : sentinelStatusLabel(current)}</output>
              )}
            </dd>
          </dl>
          {children}
        </div>
      </div>
      {current?.availableVersion ? (
        <dl className="desktop-sentinel-notice">
          <dt>Available version</dt>
          <dd>{current.availableVersion}</dd>
        </dl>
      ) : null}
    </section>
  );
}
