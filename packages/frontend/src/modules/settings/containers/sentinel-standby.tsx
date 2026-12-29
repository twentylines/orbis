import { RecoveryScene } from '@/components/recovery-progress/recovery-scene';
import { operationContinuityStorage, readOperationContinuity } from '@/components/recovery-progress/operation-continuity';
import { WakeButton } from '@/components/recovery-progress/wake-button';
import { orbisUpdateHeading } from '@/desktop/orbis-version';
import { coreJobIsActive, coreUpdatePhaseMessage, type CoreUpdateStatus } from '@/desktop/core-update-state';
import { orbisAnswers } from '@/lib/orbis-answers';
import { currentLook } from '@/modules/themes/active-look';
import { noteAsleep, wasPressed } from '@/modules/themes/loader/saved-look';
import { rememberArrival, useSessionCover } from '@/modules/themes/session/session-cover';
import { useMutation, useQuery } from '@tanstack/react-query';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { sentinelReason, sentinelRequest } from './sentinel-access';

const openSentinel = (
  <a className="btn" href="/recovery/">
    Open Sentinel
  </a>
);
const loadAgain = () => window.location.reload();
const patience = 8000;
const restorePatience = 90_000;
const drawTime = 1500;
const wakePatience = 20_000;

/** Whether somebody can see and press the button a theme draws. */
function canPress(button: Element | null) {
  if (!button?.checkVisibility({ opacityProperty: true, visibilityProperty: true })) return false;
  const { left, top, width, height } = button.getBoundingClientRect();
  if (width < 24 || height < 24) return false;
  const [x, y] = [left + width / 2, top + height / 2];
  if (x < 0 || y < 0) return false;
  // Below the edge of a small screen it can be scrolled to.
  const there = document.elementFromPoint(x, y);
  return there ? button.contains(there) : x < window.innerWidth;
}

/** Shown at every dashboard address while the dashboard cannot answer. The address stays, so a reload continues there. A theme draws it itself. */
export function SentinelStandby({ reload = loadAgain, undress }: { reload?: () => void; undress?: (() => void) | undefined }) {
  const [plain, setPlain] = useState(() => !currentLook()?.theme);
  const showPlain = () => {
    undress?.();
    setPlain(true);
  };
  // This tab watched a restore, and Orbis is only away until that is done.
  const [restoring] = useState(() => {
    const storage = operationContinuityStorage();
    return storage !== null && readOperationContinuity(storage)?.operation === 'restore';
  });
  const [waited, setWaited] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setWaited(true), restoring ? restorePatience : patience);
    return () => clearTimeout(timer);
  }, [restoring]);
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
  const onItsWay = waking && !failed && !(late && !up);
  const title = onItsWay ? 'Waking Orbis' : 'Orbis is suspended';
  const detail = failed
    ? (sentinelReason(wake.error) ?? 'Orbis could not be reached. Try again.')
    : stuck
      ? 'This is taking longer than usual. Your apps are still running.'
      : 'Your apps are still running.';
  const asleep = Boolean((suspended || (slept && !stopped)) && !updating && (!restoring || waited));
  const known = status.data !== undefined;
  useEffect(() => {
    if (known && !plain) noteAsleep(asleep);
  }, [known, plain, asleep]);
  const giveUp = useRef(showPlain);
  giveUp.current = showPlain;
  useEffect(() => {
    if (plain || !asleep) return;
    const timer = setTimeout(() => {
      if (!canPress(document.querySelector('dialog.session-screen :is([part~="power.wake"], .wake-button)'))) giveUp.current();
    }, drawTime);
    return () => clearTimeout(timer);
  }, [plain, asleep]);
  useEffect(() => {
    if (!health.data) return;
    if (currentLook()?.theme) rememberArrival({ reason: slept ? 'suspend' : updating ? 'update' : 'restart' });
    reload();
  }, [health.data, reload, slept, updating]);
  const waitTitle = updating ? orbisUpdateHeading(updating.targetTag) : 'Reconnecting to Orbis';
  const waitDetail = (updating && coreUpdatePhaseMessage(updating.phase)) || 'Orbis will reload automatically.';
  const unsure = !updating && ((stopped && !restoring) || waited);
  const press = () => {
    if (!wake.isPending) wake.mutate();
  };
  // biome-ignore lint/correctness/useExhaustiveDependencies: Only the press before this page could answer.
  useLayoutEffect(() => {
    if (wasPressed()) press();
  }, []);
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
    { wake: asleep ? press : undefined, skipped: showPlain, played: true },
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
            <WakeButton space state={health.data ? 'ending' : onItsWay ? 'waking' : 'asleep'} step={up ? 2 : Number(wake.isSuccess)} onWake={press} />
            <output className="visually-hidden">{waking || stuck ? `${title}. ${detail}` : ''}</output>
          </>
        }
        actions={stuck ? openSentinel : null}
      />
    );
  if (restoring && !updating)
    return <RecoveryScene title="Restoring" detail="Restarting Orbis." variant="restore" active actions={unsure ? openSentinel : null} />;
  return <RecoveryScene title={waitTitle} detail={waitDetail} variant="restart" active actions={unsure ? openSentinel : null} />;
}
