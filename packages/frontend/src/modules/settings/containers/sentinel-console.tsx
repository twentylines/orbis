import { WorkProgress, shareOf } from '@/components/progress-number/work-progress';
import { announceShutdown, useShutdown, type Shutdown } from '@/lib/shutdown';
import { StartupSurface } from '@/components/startup/startup-surface';
import { SentinelShutdown } from './sentinel-shutdown';
import { SentinelControls } from './sentinel-controls';
import { UpdateStages } from '@/components/recovery-progress/update-stages';
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { SentinelUnlock, sentinelReason, sentinelRequest, type RecoveryGrant } from './sentinel-access';
import { keepPreviousData, useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { hostRequest } from '@/desktop/core-update-api';
import { coreJobIsActive, coreUpdatePhaseMessage, validCoreUpdate, type CoreUpdateStatus } from '@/desktop/core-update-state';
import { formatOrbisVersion, orbisRelease } from '@/desktop/orbis-version';
import { useWindowVisible } from '@/desktop/window-visibility';
import { sentinelStatusOptions, sentinelStatusLabel } from '@/modules/updates/sentinel-status';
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

/** The change that is there now, when a request was refused because of it. */
const refusedFor = (error: unknown) => (error as { job?: CoreUpdateStatus['job'] | null } | null)?.job;

const installationPatience = 90_000;
const outcomes: Record<string, string | undefined> = {
  complete: 'Installed',
  failed: 'Failed',
  interrupted: 'Interrupted',
  'rolled-back': 'Undone',
};

type RecoveryStatus = CoreUpdateStatus & { dashboard: 'ready' | 'signed-out' | 'down'; sentinelVersion?: string };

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
  const active = useWindowVisible();
  const [grant, setGrant] = useState<RecoveryGrant>();
  const [returning, setReturning] = useState(false);
  const [review, setReview] = useState<string>();
  const working = useRef(false);
  const [awaited, setAwaited] = useState<string>();
  const [overdue, setOverdue] = useState(false);
  const lock = useCallback(() => {
    // A reset can remove the account this was unlocked with. How it went still has to be told.
    if (working.current) return;
    setReview(undefined);
    setGrant(undefined);
    if (grant) void sentinelRequest('lock', { recoveryToken: grant.recoveryToken }).catch(() => undefined);
  }, [grant]);
  useLayoutEffect(() => {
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
  const client = useQueryClient();
  const statusKey = ['orbis-host-update-status', unlocked];
  const host = useQuery({
    queryKey: statusKey,
    placeholderData: keepPreviousData,
    queryFn: async ({ signal }): Promise<RecoveryStatus> => {
      try {
        return { ...(await hostRequest<CoreUpdateStatus>('status', undefined, signal)), dashboard: 'ready' };
      } catch (error) {
        const { status } = error as { status?: number };
        const value = await sentinelRequest<CoreUpdateStatus>('status', grant && { recoveryToken: grant.recoveryToken }, signal).catch((refused) => {
          if (!grant || (refused.status !== 401 && refused.status !== 403)) throw refused;
          return sentinelRequest<CoreUpdateStatus>('status', undefined, signal);
        });
        return { ...value, dashboard: status === 401 || status === 403 ? 'signed-out' : 'down' };
      }
    },
    enabled: active,
    retry: false,
    refetchInterval: ({ state }) =>
      state.error || coreJobIsActive(state.data?.job) || (awaited && !overdue && state.data?.job?.id !== awaited) ? 2000 : 10000,
  });
  const appeared = !!awaited && host.data?.job?.id === awaited;
  const waiting = !!awaited && !appeared && !overdue;
  useEffect(() => {
    if (!waiting) return;
    const timer = setTimeout(() => setOverdue(true), installationPatience);
    return () => clearTimeout(timer);
  }, [waiting]);
  const authorized = active && host.isSuccess && unlocked;
  const connected = authorized && host.data.dashboard === 'ready';
  const sentinel = useQuery(sentinelStatusOptions(connected));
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
    mutationFn: async (jobId: string) => {
      const result = await sentinelRequest<{ jobId: string; state: string }>('control', {
        action: 'recover',
        jobId,
        recoveryToken: grant?.recoveryToken,
      });
      if (result?.jobId !== jobId || !['recovering', 'starting'].includes(result.state)) throw Error();
    },
    onSettled: async (_, error) => {
      setReview(undefined);
      const present = refusedFor(error);
      if (present === undefined) return void (await host.refetch());
      client.setQueryData<RecoveryStatus>(statusKey, (status) => status && { ...status, job: present });
      void host.refetch();
    },
  });
  if (returning) return <StartupSurface overlay appearance={null} />;
  if (!grant || !unlocked) {
    const update = host.data?.job;
    const failedUpdate = update?.state === 'failed' || update?.state === 'interrupted';
    return (
      <SentinelUnlock
        onUnlock={setGrant}
        unreachable={
          host.isError ? (
            <section className="sign-in">
              <h2>{failedUpdate ? 'Recovery required' : 'Orbis recovery'}</h2>
              {!failedUpdate && <output>Waiting for the Orbis controller. This page will reconnect automatically.</output>}
              {update ? (
                <p>
                  {orbisRelease(update.targetTag)} ·{' '}
                  {outcomes[update.state] ? `Update ${outcomes[update.state]?.toLowerCase()}` : coreUpdatePhaseMessage(update.phase) || update.state}
                </p>
              ) : null}
              <p>
                On the server, run <code>orbis</code> to repair and start Orbis. To stop it, run <code>orbis shutdown</code>.
              </p>
              {failedUpdate ? null : (
                <a className="btn" href="/updates">
                  View update progress
                </a>
              )}
            </section>
          ) : null
        }
      />
    );
  }
  const slot = document.getElementById('lock-slot');
  const hostSlot = document.getElementById('host-slot');
  const current = host.isSuccess && host.data.available ? host.data : undefined;
  const job = current?.job;
  const busy = coreJobIsActive(job);
  const updateDetail = coreUpdatePhaseMessage(job?.phase) ?? 'Following the update on your server…';
  const interrupted =
    (job?.state === 'interrupted' || (job?.state === 'failed' && current?.coreHealth !== 'healthy')) && validCoreUpdate(job.id, job.targetTag);
  const returned = job?.state === 'rolled-back' || (job?.state === 'failed' && current?.coreHealth === 'healthy');
  const companion = sentinel.isError ? undefined : sentinel.data;
  const phase = recover.isPending
    ? 'Starting recovery…'
    : current
      ? (outcomes[job?.state ?? ''] ?? (busy ? 'In progress' : 'Not completed'))
      : 'Reconnecting…';
  const download = job?.download;
  const stopped = interrupted || returned;
  const recoverNotice =
    recover.isError && (job?.id === recover.variables || (refusedFor(recover.error) !== undefined && job?.id === refusedFor(recover.error)?.id))
      ? (sentinelReason(recover.error) ?? 'Checking whether recovery started. Wait for the latest status before trying again.')
      : undefined;
  const showUpdate = busy || stopped || !!recoverNotice;
  const showHistory = job?.state === 'complete';
  const powerBlocked = !authorized || !current || busy || interrupted;
  return (
    <>
      {hostSlot ? createPortal(window.location.hostname, hostSlot) : null}
      {slot ? createPortal(<SessionTimer expires={grant.expires} />, slot) : null}
      <SentinelControls
        onShutdown={onShutdown}
        token={grant.recoveryToken}
        onLock={lock}
        onWorking={(value) => {
          working.current = value;
        }}
        onInstall={(jobId) => {
          setAwaited(jobId);
          setOverdue(false);
          void host.refetch();
        }}
        installation={waiting ? 'starting' : awaited && !appeared ? 'missing' : null}
        dashboard={connected && current?.coreHealth === 'healthy'}
        suspendBlocked={powerBlocked}
        recoveryRequired={busy}
        services={
          <div className="components">
            <ComponentStatus
              name="Orbis"
              version={current?.currentTag}
              state={
                current?.coreHealth === 'healthy'
                  ? 'Running'
                  : current?.coreState === 'running'
                    ? 'Starting'
                    : current?.suspended
                      ? 'Suspended'
                      : current?.coreState === 'exited'
                        ? 'Stopped'
                        : 'Reconnecting…'
              }
            />
            <ComponentStatus
              name="Sentinel"
              version={companion?.installedVersion ?? current?.sentinelVersion}
              state={connected ? (sentinel.isPending ? 'Checking…' : sentinelStatusLabel(companion)) : 'Running'}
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
              </ul>
            </section>
          ) : null
        }
        overview={
          <>
            {current?.problem ? (
              <section>
                <h2>App data</h2>
                <p>{current.problem}</p>
              </section>
            ) : null}
            {showUpdate ? (
              <section className="operation" aria-label="Orbis update" data-attention={stopped}>
                <div className="operation-heading">
                  <h3>Orbis update</h3>
                  {job ? <output className="operation-phase">{phase}</output> : null}
                </div>
                {busy ? (
                  <>
                    {updateDetail && <p className="description">{updateDetail}</p>}
                    <UpdateStages phase={job?.state === 'recovering' ? 'recovering' : (job?.phase ?? 'preparing')} />
                    {download?.totalBytes && !download.alreadyCached && download.phase === 'downloading' && job?.phase === 'downloading' ? (
                      <WorkProgress label="Download progress" value={shareOf(download.currentBytes, download.totalBytes)} />
                    ) : null}
                  </>
                ) : null}
                {busy && job && validCoreUpdate(job.id, job.targetTag) ? (
                  <div className="controller-return">
                    {review === `stop-${job.id}` ? (
                      <>
                        <p>Stopping an update brings back the version you had. Orbis is offline until that is done.</p>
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
                      <output>
                        {sentinelReason(interrupt.error) ??
                          'Stop could not be confirmed. To stop the update and Orbis, run orbis shutdown on the server.'}
                      </output>
                    ) : null}
                    {interrupt.variables === job.id && interrupt.isSuccess ? <output>Stop requested. Waiting for the worker to exit.</output> : null}
                  </div>
                ) : null}
                {stopped && job?.message ? <p className="description">{job.message}</p> : null}
                {interrupted ? (
                  <div className="controller-return">
                    <p className="description">
                      The update to {orbisRelease(job.targetTag)} {job.state === 'failed' ? 'failed' : 'stopped before it finished'}.
                    </p>
                    {recoverNotice ? <output>{recoverNotice}</output> : null}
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
                {recoverNotice && !interrupted ? (
                  <div className="controller-return">
                    <output>{recoverNotice}</output>
                  </div>
                ) : null}
                {returned && job ? (
                  <p className="description">
                    The update to {orbisRelease(job.targetTag)} {job.state === 'failed' ? 'failed' : 'was undone'} and your previous version{' '}
                    {current?.coreHealth === 'healthy' ? 'is running. You can switch versions or' : 'was put back. You can restart Orbis or'} use any
                    recovery control below.
                  </p>
                ) : null}
              </section>
            ) : null}
          </>
        }
      />
    </>
  );
}
