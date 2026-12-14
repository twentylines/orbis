import { SentinelControls } from './sentinel-controls';
import { UpdateStages } from '@/components/recovery-progress/update-stages';
import { maintenancePageReady, readCoreOperationProgress } from '@/desktop/core-operation-progress';
import { useState } from 'react';
import { useQuery, useMutation } from '@tanstack/react-query';
import {
  parseSentinelUpdateProgress,
  sentinelUpdateActive,
  sentinelUpdateProgressMaxBytes,
  type SentinelUpdateJob,
} from '@runtipi/common/schemas/sentinel-update-progress';
import { hostRequest } from '@/desktop/core-update-api';
import { coreJobIsActive, coreUpdatePhaseMessage, validCoreUpdate, type CoreUpdateStatus } from '@/desktop/core-update-state';
import { formatOrbisVersion } from '@/desktop/orbis-version';
import { useWindowVisible } from '@/desktop/window-visibility';
import { readSentinelJson, sentinelStatusOptions, sentinelStatusLabel } from '@/modules/updates/sentinel-status';
import { SentinelActivation } from './sentinel-activation';
import './sentinel-console.css';

function ComponentStatus({ name, version, state }: { name: string; version?: string | null; state: string }) {
  return (
    <section className="service">
      <div>
        <h3>{name}</h3>
        <span className="version">{version ? formatOrbisVersion(version) : '—'}</span>
      </div>
      <span className="service-state" data-online={state === 'Running'}>
        {state}
      </span>
    </section>
  );
}

function SentinelHistory({ job }: { job: SentinelUpdateJob }) {
  const phase = job.phase;
  const active = sentinelUpdateActive(job);
  const review = phase === 'recovery-required' || phase === 'interrupted';
  const label = active
    ? 'Updating…'
    : phase === 'complete'
      ? 'Installed'
      : phase === 'prepared'
        ? 'Ready to install'
        : phase === 'rolled-back'
          ? 'Rolled back'
          : 'Not completed';
  return (
    <section className="operation" data-attention={review}>
      <div className="operation-heading">
        <h3>Sentinel update</h3>
        <span className="operation-phase">{label}</span>
      </div>
      <p className="description">
        Sentinel {job.version} · {new Date(job.updatedAt).toLocaleString()}
      </p>
      {review ? (
        <p className="description">
          The last installation couldn’t be verified.
          <a className="btn" href="/updates">
            Check for updates
          </a>
        </p>
      ) : null}
    </section>
  );
}

// The standalone document uses Orbis operator authorization. Never send a dashboard
// session or an update key to a separately enrolled Sentinel origin.
export function SentinelConsole() {
  const active = useWindowVisible();
  const host = useQuery({
    queryKey: ['orbis-host-update-status'],
    queryFn: async ({ signal }) => {
      try {
        return await hostRequest<CoreUpdateStatus>('status', undefined, signal);
      } catch (error) {
        // A tab opened before the controller stopped should follow the same
        // job-bound maintenance responder as a fresh visit to this address.
        if (!(error instanceof Error && 'status' in error && [401, 403].includes(Number(error.status)))) {
          const progress = await readCoreOperationProgress(signal).catch(() => null);
          const job = progress?.job;
          if (job && (await maintenancePageReady(job.id, job.targetTag, signal)) && !signal.aborted) window.location.reload();
        }
        throw error;
      }
    },
    enabled: active,
    retry: false,
    refetchInterval: ({ state }) => (coreJobIsActive(state.data?.job) ? 2000 : 10000),
  });
  const denied = host.error && 'status' in host.error ? host.error.status : null;
  const authorized = active && host.isSuccess;
  const sentinel = useQuery(sentinelStatusOptions(authorized));
  const progress = useQuery({
    queryKey: ['sentinel-installations'],
    queryFn: async ({ signal }) => {
      const value = parseSentinelUpdateProgress(
        await readSentinelJson('/api/system/sentinel/update-progress', signal, sentinelUpdateProgressMaxBytes),
      );
      if (!value?.available) return null;
      return value.jobs.sort((a, b) => b.updatedAt - a.updatedAt)[0] ?? null;
    },
    enabled: authorized,
    retry: false,
    refetchInterval: ({ state }) => (state.data && sentinelUpdateActive(state.data) ? 2000 : 15000),
  });
  const [review, setReview] = useState<string>();
  const recover = useMutation({
    retry: false,
    mutationFn: (jobId: string) => hostRequest('recover', { jobId }),
    onSettled: async () => {
      setReview(undefined);
      await host.refetch();
    },
  });
  if (denied === 401 || denied === 403)
    return (
      <section className="sign-in">
        <output>
          {denied === 403
            ? 'Only the server owner can manage recovery.'
            : 'Sign in to Orbis to open recovery. This page will reconnect automatically.'}
        </output>
        <a className="btn" href="/login" target="_blank" rel="noopener noreferrer">
          Open Orbis
        </a>
      </section>
    );
  if (!host.data) return <output>{host.isPending ? 'Connecting to Sentinel…' : 'Reconnecting to your server…'}</output>;
  const current = host.data.available ? host.data : undefined;
  const job = current?.job;
  const busy = coreJobIsActive(job);
  const interrupted = job?.state === 'interrupted' && validCoreUpdate(job.id, job.targetTag);
  const companion = sentinel.isError ? undefined : sentinel.data;
  const phase = recover.isPending
    ? 'Starting recovery…'
    : current
      ? job?.state === 'interrupted'
        ? 'Interrupted'
        : busy
          ? 'In progress'
          : job?.state === 'failed'
            ? 'Not completed'
            : job?.state === 'complete'
              ? 'Installed'
              : 'No update in progress'
      : 'Reconnecting…';
  const download = job?.download;
  return (
    <SentinelControls
      blocked={
        !authorized || !current || current.coreHealth !== 'healthy' || busy || interrupted || !!(progress.data && sentinelUpdateActive(progress.data))
      }
      overview={
        <section id="overview" aria-label="Installation status">
          <h2>System status</h2>
          <div className="status-panel">
            <div className="components">
              <ComponentStatus
                name="Orbis"
                version={current?.currentTag}
                state={current?.coreHealth === 'healthy' ? 'Running' : current?.coreState === 'running' ? 'Starting' : 'Reconnecting…'}
              />
              <ComponentStatus
                name="Sentinel"
                version={companion?.installedVersion}
                state={sentinel.isPending ? 'Checking…' : sentinelStatusLabel(companion)}
              />
            </div>
            <section className="operation" aria-label="Orbis update" data-attention={job?.state === 'interrupted' || job?.state === 'failed'}>
              <div className="operation-heading">
                <h3>Orbis update</h3>
                <output className="operation-phase">{phase}</output>
              </div>
              {busy ? (
                <>
                  <p className="description">{coreUpdatePhaseMessage(job?.phase) ?? 'Following the update on your server…'}</p>
                  <UpdateStages phase={job?.state === 'recovering' ? 'recovering' : (job?.phase ?? 'preparing')} />
                  {download?.totalBytes && !download.alreadyCached && download.phase === 'downloading' && job?.phase === 'downloading' ? (
                    <progress aria-label="Download progress" max={download.totalBytes} value={download.currentBytes} />
                  ) : null}
                </>
              ) : null}
              {interrupted ? (
                <div className="controller-return">
                  <p className="description">The update to Orbis {formatOrbisVersion(job.targetTag)} stopped before it finished.</p>
                  {recover.isError && recover.variables === job.id ? (
                    <output>Checking whether recovery started. Wait for the latest status before trying again.</output>
                  ) : null}
                  {review === job.id ? (
                    <>
                      <p>Orbis may restart or return to its previous version. Your apps will stay installed.</p>
                      <div className="return-actions">
                        <button type="button" className="quiet" disabled={recover.isPending} onClick={() => setReview(undefined)}>
                          Cancel
                        </button>
                        <button type="button" disabled={!active || recover.isPending || host.isFetching} onClick={() => recover.mutate(job.id)}>
                          Confirm recovery
                        </button>
                      </div>
                    </>
                  ) : (
                    <button type="button" disabled={!active || recover.isPending} onClick={() => setReview(job.id)}>
                      Review recovery
                    </button>
                  )}
                </div>
              ) : null}
              {job?.state === 'failed' ? (
                <p className="description">
                  <a href="/updates">Review Orbis updates</a>
                </p>
              ) : null}
            </section>
            {progress.data && !progress.isError ? <SentinelHistory job={progress.data} /> : null}
          </div>
        </section>
      }
      access={
        <section className="availability" aria-label="Recovery access">
          <SentinelActivation active={authorized} secure={window.isSecureContext && location.protocol === 'https:'} />
        </section>
      }
    />
  );
}
