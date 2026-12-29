import { SentinelLogo } from '@/components/orbis-logo/sentinel-logo';
import { useQuery } from '@tanstack/react-query';
import { useId, type PropsWithChildren } from 'react';
import type { ClusterServer } from '@/desktop/cluster';
import { SentinelStatusError, sentinelStatusLabel, sentinelStatusOptions } from '../sentinel-status';

export function SentinelStatus({ active, server, children }: PropsWithChildren<{ active: boolean; server?: ClusterServer }>) {
  const heading = useId();
  const status = useQuery(sentinelStatusOptions(active, server));
  const current = status.isError ? undefined : status.data;
  const state = status.isError ? 'error' : current?.state;
  // An older Orbis does not tell others about its Sentinel.
  if (server && !current) return null;
  return (
    <section part="card" className="desktop-updates-card desktop-updates-sentinel" aria-labelledby={heading}>
      <div className="desktop-sentinel-readings" data-state={state}>
        <div className="desktop-sentinel-product">
          <span className="desktop-updates-artwork">
            <SentinelLogo />
          </span>
          <div className="desktop-sentinel-identity">
            <h2 part="card.title" id={heading}>
              Sentinel
            </h2>
            <dl part="facts">
              <dt part="facts.name">Version</dt>
              <dd part="facts.value">{status.isPending ? 'Reading…' : (current?.installedVersion ?? 'Not reported')}</dd>
            </dl>
          </div>
        </div>
        <div className="desktop-sentinel-health">
          <dl part="facts" aria-label="Sentinel status">
            <dt part="facts.name">Status</dt>
            <dd part="facts.value">
              {status.isError ? (
                <span part="status" data-level="error" role="alert">
                  {status.error instanceof SentinelStatusError ? status.error.message : 'Sentinel status could not be read.'}
                </span>
              ) : (
                <output part="status" {...(status.isPending ? { 'data-status': 'busy' } : undefined)}>
                  {status.isPending ? 'Checking…' : sentinelStatusLabel(current)}
                </output>
              )}
            </dd>
          </dl>
          {children}
        </div>
      </div>
      {current?.availableVersion ? (
        <dl part="facts" className="desktop-sentinel-notice">
          <dt part="facts.name">Available version</dt>
          <dd part="facts.value">{current.availableVersion}</dd>
        </dl>
      ) : null}
    </section>
  );
}
