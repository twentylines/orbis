import { announceShutdown, useShutdown, type Shutdown } from '@/lib/shutdown';
import { watchSuspension } from '@/lib/suspension';
import { StartupSurface } from '@/components/startup/startup-surface';
import { SentinelShutdown } from './sentinel-shutdown';
import { SentinelControls } from './sentinel-controls';
import { UpdateStages } from '@/components/recovery-progress/update-stages';
import { readUpdateSentinel } from '@/desktop/update-sentinel-portal';
import { readCoreOperationProgress } from '@/desktop/core-operation-progress';
import { useCallback, useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { SentinelUnlock, sentinelRequest, type RecoveryGrant } from './sentinel-access';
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

function Installation({ name, version, date }: { name: string; version: string; date?: number }) {
  return (
    <li>
      <span>
        {name} <strong>{version}</strong>
      </span>
      {date ? (
        <time dateTime={new Date(date).toISOString()}>{new Date(date).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })}</time>
      ) : (
        <span>Installed</span>
      )}
    </li>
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
// session to a separately enrolled Sentinel origin.
function SessionTimer({ expires }: { expires: number }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  const left = Math.max(0, Math.ceil((expires - now) / 1000));
  return (
    <span className="timer" role="timer" aria-label="Time until Sentinel locks">
      {Math.floor(left / 60)}:{String(left % 60).padStart(2, '0')}
    </span>
  );
}

export function SentinelConsole() {
  const [accepted, setAccepted] = useState<Shutdown>();
  const observed = useShutdown();
  const shutdown = accepted ?? observed;
  // Detach status polling on acceptance. Losing the controller is expected.
  if (shutdown) return <SentinelShutdown host={shutdown === 'shutdown'} closeTab={!!accepted} />;
  return (
    <RecoverySession
      onShutdown={(action) => {
        setAccepted(action);
        announceShutdown(action);
      }}
    />
  );
}

function RecoverySession({ onShutdown }: { onShutdown: (action: Shutdown) => void }) {
  useEffect(watchSuspension, []);
  const active = useWindowVisible();
  const [grant, setGrant] = useState<RecoveryGrant>();
  const [returning, setReturning] = useState(false);
  const [review, setReview] = useState<string>();
  const lock = useCallback(() => {
    setReview(undefined);
    setGrant(undefined);
    if (grant) void sentinelRequest('lock', { recoveryToken: grant.recoveryToken }).catch(() => undefined);
  }, [grant]);
  useEffect(() => {
    const exit = document.querySelector<HTMLAnchorElement>('.bar-tools a');
    const leave = (event: MouseEvent) => {
      if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      setReturning(true);
      lock();
    };
    const restore = () => setReturning(false);
    exit?.addEventListener('click', leave);
    window.addEventListener('pageshow', restore);
    return () => {
      exit?.removeEventListener('click', leave);
      window.removeEventListener('pageshow', restore);
    };
  }, [lock]);
  useEffect(() => {
    if (!grant) return;
    const id = setTimeout(lock, Math.max(0, grant.expires - Date.now()));
    const controller = new AbortController();
    const check = () => {
      if (Date.now() >= grant.expires) {
        lock();
        return;
      }
      if (document.hidden) return;
      void sentinelRequest('session', { recoveryToken: grant.recoveryToken }, controller.signal).catch((error) => {
        if (!controller.signal.aborted && (error.status === 401 || error.status === 403)) lock();
      });
    };
    window.addEventListener('pagehide', lock);
    window.addEventListener('focus', check);
    document.addEventListener('visibilitychange', check);
    return () => {
      controller.abort();
      window.removeEventListener('focus', check);
      clearTimeout(id);
      window.removeEventListener('pagehide', lock);
      document.removeEventListener('visibilitychange', check);
    };
  }, [grant, lock]);
  const unlocked = !!grant && grant.expires > Date.now();
  const host = useQuery({
    queryKey: ['orbis-host-update-status'],
    queryFn: ({ signal }) => hostRequest<CoreUpdateStatus>('status', undefined, signal),
    enabled: active,
    retry: false,
    refetchInterval: ({ state }) => (state.error || coreJobIsActive(state.data?.job) ? 2000 : 10000),
  });
  const denied = host.error && 'status' in host.error ? host.error.status : null;
  const authorized = active && host.isSuccess && unlocked;
  useEffect(() => {
    if (unlocked && (denied === 401 || denied === 403)) lock();
  }, [unlocked, denied, lock]);
  const offline = useQuery({
    queryKey: ['sentinel-offline-progress'],
    enabled: active && host.isError && denied !== 401 && denied !== 403,
    queryFn: ({ signal }) => readCoreOperationProgress(signal),
    retry: false,
    refetchInterval: 2500,
  });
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
  const interrupt = useMutation({
    retry: false,
    mutationFn: async (jobId: string) => {
      const result = await sentinelRequest<{ jobId: string; state: string }>('control', {
        action: 'interrupt',
        jobId,
        confirmation: 'STOP UPDATE',
        recoveryToken: grant?.recoveryToken,
      });
      if (result?.jobId !== jobId || result.state !== 'accepted') throw Error();
    },
    onSettled: async (_, error, jobId) => {
      setReview(error ? undefined : jobId);
      await host.refetch();
    },
  });
  const recover = useMutation({
    retry: false,
    mutationFn: (jobId: string) => hostRequest('recover', { jobId }),
    onSettled: async () => {
      setReview(undefined);
      await host.refetch();
    },
  });
  if (returning) return <StartupSurface overlay appearance={null} />;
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
  if (host.isPending) {
    return (
      <div className="unlock-stage">
        <section className="unlock-panel" aria-busy="true">
          <h1>Unlock Sentinel</h1>
          <p>Enter your Orbis password to access recovery.</p>
          <div className="pending-password" aria-hidden="true" />
          <button type="button" disabled>
            Connecting…
          </button>
        </section>
      </div>
    );
  }
  if (!host.data || host.isError) {
    const portal = readUpdateSentinel();
    const update = offline.data?.job;
    const failedUpdate = update?.state === 'failed' || update?.state === 'interrupted';
    return (
      <section className="sign-in">
        <h2>{failedUpdate ? 'Recovery required' : 'Orbis recovery'}</h2>
        {!failedUpdate && <output>Waiting for the Orbis controller. This page will reconnect automatically.</output>}
        {update ? (
          <p>
            Orbis {formatOrbisVersion(update.targetTag)} ·{' '}
            {update.state === 'failed'
              ? 'Update failed'
              : update.state === 'interrupted'
                ? 'Update interrupted'
                : coreUpdatePhaseMessage(update.phase) || update.state}
          </p>
        ) : null}
        <p>
          On the server, run <code>orbis recovery</code> to restore or restart Orbis. To stop it, run <code>orbis shutdown</code>.
        </p>
        {portal ? (
          <a className="btn" href={portal} rel="noreferrer">
            Open independent recovery
          </a>
        ) : null}
        {failedUpdate ? null : (
          <a className="btn" href="/updates">
            View update progress
          </a>
        )}
      </section>
    );
  }
  if (!grant || !unlocked) return <SentinelUnlock onUnlock={setGrant} />;
  const slot = document.getElementById('lock-slot');
  const hostSlot = document.getElementById('host-slot');
  const current = host.data.available ? host.data : undefined;
  const job = current?.job;
  const busy = coreJobIsActive(job);
  const updateDetail = coreUpdatePhaseMessage(job?.phase) ?? 'Following the update on your server…';
  const interrupted =
    (job?.state === 'interrupted' || (job?.state === 'failed' && current?.coreHealth !== 'healthy')) && validCoreUpdate(job.id, job.targetTag);
  const failedHealthy = job?.state === 'failed' && current?.coreHealth === 'healthy';
  const companion = sentinel.isError ? undefined : sentinel.data;
  const phase = recover.isPending
    ? 'Starting recovery…'
    : current
      ? job?.state === 'interrupted'
        ? 'Interrupted'
        : job?.state === 'failed'
          ? 'Failed'
          : busy
            ? 'In progress'
            : 'Not completed'
      : 'Reconnecting…';
  const download = job?.download;
  const lastSentinel = progress.isError ? null : progress.data;
  const showUpdate = busy || job?.state === 'interrupted' || job?.state === 'failed';
  const showHistory = job?.state === 'complete' || lastSentinel?.phase === 'complete';
  const powerBlocked = !authorized || !current || busy || interrupted || !!(progress.data && sentinelUpdateActive(progress.data));
  return (
    <>
      {hostSlot ? createPortal(window.location.hostname, hostSlot) : null}
      {slot ? createPortal(<SessionTimer expires={grant.expires} />, slot) : null}
      <SentinelControls
        onShutdown={onShutdown}
        token={grant.recoveryToken}
        onLock={lock}
        blocked={powerBlocked || current?.coreHealth !== 'healthy'}
        suspendBlocked={powerBlocked}
        recoveryRequired={busy || interrupted}
        services={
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
        }
        history={
          showHistory ? (
            <section className="install-history" aria-labelledby="installation-title">
              <h3 id="installation-title">Recent installations</h3>
              <ul>
                {job?.state === 'complete' ? (
                  <Installation name="Orbis" version={formatOrbisVersion(job.targetTag)} date={job.finishedAt ? job.finishedAt * 1000 : undefined} />
                ) : null}
                {lastSentinel?.phase === 'complete' ? (
                  <Installation name="Sentinel" version={lastSentinel.version} date={lastSentinel.updatedAt} />
                ) : null}
              </ul>
            </section>
          ) : null
        }
        overview={
          <>
            {showUpdate ? (
              <section className="operation" aria-label="Orbis update" data-attention={job?.state === 'interrupted' || job?.state === 'failed'}>
                <div className="operation-heading">
                  <h3>Orbis update</h3>
                  <output className="operation-phase">{phase}</output>
                </div>
                {busy ? (
                  <>
                    {updateDetail && <p className="description">{updateDetail}</p>}
                    <UpdateStages phase={job?.state === 'recovering' ? 'recovering' : (job?.phase ?? 'preparing')} />
                    {download?.totalBytes && !download.alreadyCached && download.phase === 'downloading' && job?.phase === 'downloading' ? (
                      <progress aria-label="Download progress" max={download.totalBytes} value={download.currentBytes} />
                    ) : null}
                  </>
                ) : null}
                {busy && job && validCoreUpdate(job.id, job.targetTag) ? (
                  <div className="controller-return">
                    {review === `stop-${job.id}` ? (
                      <>
                        <p>Stopping an update can leave Orbis offline. You may need to recover it before it starts again.</p>
                        <div className="return-actions">
                          <button type="button" className="quiet" disabled={interrupt.isPending} onClick={() => setReview(undefined)}>
                            Cancel
                          </button>
                          <button type="button" disabled={!active || interrupt.isPending} onClick={() => interrupt.mutate(job.id)}>
                            Confirm stop
                          </button>
                        </div>
                      </>
                    ) : (
                      <button type="button" disabled={!active || interrupt.isPending} onClick={() => setReview(`stop-${job.id}`)}>
                        Stop update
                      </button>
                    )}
                    {interrupt.variables === job.id && interrupt.isError ? (
                      <output>Stop could not be confirmed. Run orbis recovery on the server.</output>
                    ) : null}
                    {interrupt.variables === job.id && interrupt.isSuccess ? <output>Stop requested. Waiting for the worker to exit.</output> : null}
                  </div>
                ) : null}
                {interrupted ? (
                  <div className="controller-return">
                    <p className="description">
                      The update to Orbis {formatOrbisVersion(job.targetTag)} {job.state === 'failed' ? 'failed' : 'stopped before it finished'}.
                    </p>
                    {recover.isError && recover.variables === job.id ? (
                      <output>Checking whether recovery started. Wait for the latest status before trying again.</output>
                    ) : null}
                    {review === job.id ? (
                      <>
                        <p>
                          {job.backupPolicy === 'none'
                            ? 'No backup was made. Recovery can restart a verified installation, but cannot restore older data.'
                            : 'Recovery checks the installed version before restarting Orbis. Restoring the previous version requires a verified rollback point.'}
                        </p>
                        <div className="return-actions">
                          <button type="button" className="quiet" disabled={recover.isPending} onClick={() => setReview(undefined)}>
                            Cancel
                          </button>
                          <button type="button" disabled={!active || recover.isPending || interrupt.isPending} onClick={() => recover.mutate(job.id)}>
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
                {failedHealthy ? (
                  <p className="description">
                    The update to Orbis {formatOrbisVersion(job.targetTag)} failed and your previous version is running. You can switch versions or
                    use any recovery control below.
                  </p>
                ) : null}
              </section>
            ) : null}
            {lastSentinel &&
            lastSentinel.phase !== 'complete' &&
            !(lastSentinel.phase === 'prepared' && companion?.state === 'healthy' && companion.installedVersion === lastSentinel.version) ? (
              <SentinelHistory job={lastSentinel} />
            ) : null}
          </>
        }
      />
    </>
  );
}
