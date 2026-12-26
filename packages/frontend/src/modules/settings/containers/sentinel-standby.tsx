import { RecoveryScene } from '@/components/recovery-progress/recovery-scene';
import { WakeButton } from '@/components/recovery-progress/wake-button';
import { orbisUpdateHeading } from '@/desktop/orbis-version';
import { coreJobIsActive, coreUpdatePhaseMessage, type CoreUpdateStatus } from '@/desktop/core-update-state';
import { orbisAnswers } from '@/lib/orbis-answers';
import { currentLook } from '@/modules/themes/active-look';
import { rememberArrival, useSessionCover } from '@/modules/themes/session/session-cover';
import { useMutation, useQuery } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { sentinelReason, sentinelRequest } from './sentinel-access';

const openSentinel = (
  <a className="btn" href="/recovery/">
    Open Sentinel
  </a>
);
const loadAgain = () => window.location.reload();
const patience = 8000;
const wakePatience = 20_000;

/** Shown at every dashboard address while the dashboard cannot answer. The address stays, so a reload continues there. A theme draws it itself. */
export function SentinelStandby({ reload = loadAgain }: { reload?: () => void }) {
  const [plain, setPlain] = useState(() => !currentLook()?.theme);
  const [waited, setWaited] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setWaited(true), patience);
    return () => clearTimeout(timer);
  }, []);
  const health = useQuery({
    queryKey: ['standby-health'],
    queryFn: ({ signal }) => orbisAnswers(signal),
    retry: false,
    refetchInterval: 1500,
  });
  const status = useQuery({
    queryKey: ['standby-status'],
    queryFn: ({ signal }) => sentinelRequest<CoreUpdateStatus>('status', undefined, signal),
    retry: false,
    refetchInterval: 2500,
  });
  const wake = useMutation({ mutationFn: () => sentinelRequest('wake', {}), onSettled: () => status.refetch() });
  // The answer only says that waking was asked for. It may still fail, or take minutes on a slow server.
  const asked = wake.isPending || wake.isSuccess ? wake.submittedAt : 0;
  const { job, coreState, suspended } = status.data ?? {};
  const updating = coreJobIsActive(job) && job;
  const stopped = !!coreState && !['running', 'restarting', 'created'].includes(coreState);
  // Another tab or device can wake it too. The screen stays the same until Orbis answers.
  const [slept, setSlept] = useState(false);
  const [roused, setRoused] = useState(0);
  if (suspended && !slept) setSlept(true);
  const up = slept && suspended === false;
  useEffect(() => setRoused(up ? Date.now() : 0), [up]);
  const since = asked || roused;
  const [overdue, setOverdue] = useState(0);
  useEffect(() => {
    if (!since) return;
    const timer = setTimeout(() => setOverdue(since), asked ? wakePatience : patience);
    return () => clearTimeout(timer);
  }, [since, asked]);
  const waking = asked > 0 || up;
  const late = since > 0 && overdue === since;
  const failed = wake.isError && !up;
  const stuck = failed || late;
  const title = waking ? 'Waking Orbis' : 'Orbis is suspended';
  const detail = failed
    ? (sentinelReason(wake.error) ?? 'Orbis could not be reached. Try again.')
    : stuck
      ? 'This is taking longer than usual. Your apps are still running.'
      : 'Your apps are still running.';
  const asleep = Boolean((suspended || (slept && !stopped)) && !updating);
  useEffect(() => {
    if (!health.data) return;
    if (currentLook()?.theme) rememberArrival({ reason: slept ? 'suspend' : updating ? 'update' : 'restart' });
    reload();
  }, [health.data, reload, slept, updating]);
  const waitTitle = updating ? orbisUpdateHeading(updating.targetTag) : 'Reconnecting to Orbis';
  const waitDetail = (updating && coreUpdatePhaseMessage(updating.phase)) || 'Orbis will reload automatically.';
  const unsure = !updating && (stopped || waited);
  const press = () => {
    if (!wake.isPending) wake.mutate();
  };
  useSessionCover(
    plain
      ? null
      : asleep
        ? {
            template: 'shutdown',
            reason: 'suspend',
            target: 'orbis',
            over: true,
            step: title,
            waking: waking && !stuck,
            problem: stuck ? detail : undefined,
            failed: failed || undefined,
          }
        : {
            template: 'shutdown',
            reason: updating ? 'update' : 'restart',
            target: 'orbis',
            step: updating ? waitDetail : waitTitle,
            problem: unsure ? 'Orbis does not answer yet. This page opens it as soon as it does.' : undefined,
          },
    { wake: asleep ? press : undefined, skipped: () => setPlain(true), played: true },
  );
  if (!plain) return null;
  if (asleep)
    return (
      <RecoveryScene
        title={title}
        detail={detail}
        variant="restart"
        active={false}
        departing={health.data}
        mark={
          <>
            <WakeButton
              space
              state={health.data ? 'ending' : waking && !(failed || (late && !up)) ? 'waking' : 'asleep'}
              step={up ? 2 : Number(wake.isSuccess)}
              onWake={press}
            />
            <output className="visually-hidden">{waking || stuck ? `${title}. ${detail}` : ''}</output>
          </>
        }
        actions={stuck ? openSentinel : null}
      />
    );
  return <RecoveryScene title={waitTitle} detail={waitDetail} variant="restart" active actions={unsure ? openSentinel : null} />;
}
