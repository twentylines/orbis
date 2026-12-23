import { RecoveryScene } from '@/components/recovery-progress/recovery-scene';
import { orbisUpdateHeading } from '@/desktop/orbis-version';
import { coreJobIsActive, coreUpdatePhaseMessage, type CoreUpdateStatus } from '@/desktop/core-update-state';
import { useMutation, useQuery } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { sentinelReason, sentinelRequest } from './sentinel-access';

const openSentinel = (
  <a className="btn" href="/recovery/">
    Open Sentinel
  </a>
);
const patience = 8000;
const wakePatience = 20_000;

/** Shown at every dashboard address while the dashboard cannot answer. The address stays, so a reload continues there. */
export function SentinelStandby({ reload = () => window.location.reload() }: { reload?: () => void }) {
  const [waited, setWaited] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setWaited(true), patience);
    return () => clearTimeout(timer);
  }, []);
  const health = useQuery({
    queryKey: ['standby-health'],
    queryFn: async ({ signal }) => {
      const response = await fetch('/api/health', {
        cache: 'no-store',
        credentials: 'omit',
        signal: AbortSignal.any([signal, AbortSignal.timeout(3500)]),
      });
      return response.ok && !response.headers.has('X-Orbis-Console');
    },
    retry: false,
    refetchInterval: 1500,
  });
  const status = useQuery({
    queryKey: ['standby-status'],
    queryFn: ({ signal }) => sentinelRequest<CoreUpdateStatus>('status', undefined, signal),
    retry: false,
    refetchInterval: 2500,
  });
  useEffect(() => {
    if (health.data) reload();
  }, [health.data, reload]);
  const wake = useMutation({ mutationFn: () => sentinelRequest('wake', {}), onSettled: () => status.refetch() });
  // The answer only says that waking was asked for. It may still fail, or take minutes on a slow server.
  const asked = wake.isPending || wake.isSuccess ? wake.submittedAt : 0;
  const [overdue, setOverdue] = useState(0);
  useEffect(() => {
    if (!asked) return;
    const timer = setTimeout(() => setOverdue(asked), wakePatience);
    return () => clearTimeout(timer);
  }, [asked]);
  const waking = asked > 0;
  const stuck = wake.isError || (waking && overdue === asked);
  const { job, coreState, suspended } = status.data ?? {};
  const updating = coreJobIsActive(job) && job;
  const stopped = !!coreState && !['running', 'restarting', 'created'].includes(coreState);
  if (suspended && !updating)
    return (
      <RecoveryScene
        title={waking ? 'Waking Orbis' : 'Orbis is suspended'}
        detail={
          wake.isError
            ? (sentinelReason(wake.error) ?? 'Orbis could not be reached. Try again.')
            : stuck
              ? 'This is taking longer than usual. Your apps are still running.'
              : 'Your apps are still running.'
        }
        variant="restart"
        active={waking}
        actions={
          waking && !stuck ? null : (
            <>
              <button type="button" className="btn" disabled={wake.isPending} onClick={() => wake.mutate()}>
                {waking ? 'Try again' : 'Wake Orbis'}
              </button>
              {stuck ? openSentinel : null}
            </>
          )
        }
      />
    );
  return (
    <RecoveryScene
      title={updating ? orbisUpdateHeading(updating.targetTag) : 'Reconnecting to Orbis'}
      detail={(updating && coreUpdatePhaseMessage(updating.phase)) || 'Orbis will reload automatically.'}
      variant="restart"
      active
      actions={!updating && (stopped || waited) ? openSentinel : null}
    />
  );
}
