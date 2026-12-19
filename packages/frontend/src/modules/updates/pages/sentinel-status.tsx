import { AnimatePresence, motion } from 'framer-motion';
import { useReducedMotion } from '@/desktop/motion-preferences';
import { SentinelLogo } from '@/components/orbis-logo/sentinel-logo';
import { useQuery } from '@tanstack/react-query';
import { useEffect, useId, type PropsWithChildren } from 'react';
import { sentinelUpdateActive } from '@runtipi/common/schemas/sentinel-update-progress';
import { RecoveryProgressBar } from '@/components/recovery-progress/recovery-progress';
import { describeSentinelUpdate, type SentinelUpdateView } from '../sentinel-update-progress';
import { SentinelStatusError, sentinelStatusLabel, sentinelStatusOptions } from '../sentinel-status';

const spring = { type: 'spring', stiffness: 390, damping: 24 } as const;

function SentinelUpdateStatus({ jobs, pending, unavailable, runningVersion }: SentinelUpdateView & { runningVersion?: string | null }) {
  const reduced = useReducedMotion();
  const sorted = [...jobs].sort((a, b) => b.updatedAt - a.updatedAt);
  const activeJobs = sorted.filter(sentinelUpdateActive);
  const visibleJobs = activeJobs.length ? activeJobs : sorted.slice(0, 1);
  const latest = visibleJobs[0];
  const alreadyRunning = latest?.phase === 'prepared' && latest.version === runningVersion;
  const showJobs = !pending && !unavailable && latest && latest.phase !== 'complete' && !alreadyRunning;
  return (
    <AnimatePresence initial={false}>
      {unavailable || showJobs ? (
        <motion.div
          className="desktop-sentinel-expansion"
          initial={reduced ? false : { height: 0, opacity: 0, scale: 0.91 }}
          animate={{ height: 'auto', opacity: 1, scale: 1 }}
          exit={{
            height: 0,
            opacity: 0,
            scale: reduced ? 1 : 0.92,
            transition: reduced
              ? { duration: 0 }
              : {
                  height: { duration: 0.32, delay: 0.12, ease: [0.48, 0, 0.22, 1] },
                  scale: spring,
                  opacity: { duration: 0.18 },
                },
          }}
          transition={
            reduced
              ? { duration: 0 }
              : {
                  height: { duration: 0.38, ease: [0.2, 0.8, 0.25, 1] },
                  scale: spring,
                  opacity: { duration: 0.2, delay: 0.15 },
                }
          }
        >
          {unavailable ? (
            <output className="desktop-sentinel-notice">Sentinel update progress is unavailable.</output>
          ) : (
            <div className="desktop-sentinel-jobs">
              {visibleJobs.map((job) => {
                const { status, detail, percentage } = describeSentinelUpdate(job);
                return (
                  <div className="desktop-sentinel-update-job" key={job.id} data-review={!sentinelUpdateActive(job) && job.phase !== 'prepared'}>
                    <div className="desktop-sentinel-job-heading">
                      <output>
                        {status} <span>{job.version}</span>
                      </output>
                      {detail ? <p>{detail}</p> : null}
                    </div>
                    {sentinelUpdateActive(job) ? <RecoveryProgressBar label={status} percentage={percentage} /> : null}
                  </div>
                );
              })}
            </div>
          )}
        </motion.div>
      ) : null}
    </AnimatePresence>
  );
}

export function SentinelStatus({
  active,
  operator = false,
  updateProgress,
  children,
}: PropsWithChildren<{ active: boolean; operator?: boolean; updateProgress?: SentinelUpdateView }>) {
  const heading = useId();
  const status = useQuery(sentinelStatusOptions(active));
  const lastComplete = updateProgress?.jobs.reduce((latest, job) => (job.phase === 'complete' ? Math.max(latest, job.updatedAt) : latest), 0);
  const refetchStatus = status.refetch;
  useEffect(() => {
    if (active && lastComplete) void refetchStatus({ cancelRefetch: false });
  }, [active, lastComplete, refetchStatus]);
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
      {operator && updateProgress ? (
        <SentinelUpdateStatus {...updateProgress} runningVersion={state === 'healthy' ? current?.installedVersion : null} />
      ) : null}
    </section>
  );
}
