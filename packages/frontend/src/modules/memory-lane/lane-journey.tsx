import { AppPicture } from '@/components/app-logo/app-logo';
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { ProgressNumber } from '@/components/progress-number/progress-number';
import { Button } from '@/components/ui/Button';
import type { Journey } from './journey';
import type { Stop } from './lane-model';
import { HomeShot } from './home-shot';
import type { HomeShots } from './home-shots';
import { Proof, proofOf } from './restore-popup';
import { LaneShot } from './lane-shot';
import { baseName, dayLabelLower, time } from './lane-words';
import { NowShot, shotApps } from './now-shot';
import { TimeJourney, type JourneySlot } from './time-journey';
import type { MemoryLaneController } from './use-memory-lane';

type Props = {
  lane: MemoryLaneController;
  journey: Journey;
  slot: JourneySlot & { phone: boolean };
  reduced: boolean;
  shots: HomeShots | null;
  /** It is over and fades away. */
  fading: boolean;
  ready: () => boolean;
  pointer: () => readonly [number, number];
  onPass: (at: number | null) => void;
  onArrive: () => void;
  onStay: () => void;
};

/** A server that stays silent this long may need somebody. */
const PATIENCE = 90_000;
function useLate(waiting: boolean) {
  const [late, setLate] = useState(false);
  useEffect(() => {
    if (!waiting) return;
    const timer = window.setTimeout(() => setLate(true), PATIENCE);
    return () => {
      window.clearTimeout(timer);
      setLate(false);
    };
  }, [waiting]);
  return late;
}

/** A restore, shown inside the front window of the lane as the flight back to its moment. */
export function LaneJourney({ lane, journey, slot, reduced, shots: homes, fading, ready, pointer, onPass, onArrive, onStay }: Props) {
  const { source, stops, scope } = lane;
  const { target, moment, restore, phase } = journey;
  const [begun] = useState(() => ({
    at: Date.now(),
    start: lane.current.kind === 'moment' ? ('moment' as const) : phase === 'saving' || journey.progress === 0 ? ('now' as const) : ('way' as const),
    destination: stops.find((stop) => stop.kind === 'moment' && stop.moment.id === moment.id) as Stop,
  }));
  // Polling draws this again every second or two. The desktops of the past must not take part in that.
  const { phone } = slot;
  // biome-ignore lint/correctness/useExhaustiveDependencies: What a moment held does not change during the flight.
  const destination = useMemo(() => {
    const drawn = {
      stop: begun.destination,
      apps: shotApps(begun.destination, source.history),
      phone,
      line: false,
      scope,
      serverName: source.serverName,
      appName: source.appName,
      appIcon: source.appIcon,
    };
    return <div className="ml-layer">{homes ? <HomeShot {...drawn} shots={homes} /> : <LaneShot {...drawn} />}</div>;
  }, [begun, phone]);
  const needsNow = begun.start === 'now' || phase === 'returning' || phase === 'failed';
  // biome-ignore lint/correctness/useExhaustiveDependencies: The copy of the page is made once.
  const present = useMemo((): ReactNode => (needsNow ? <NowShot lane={lane} phone={phone} /> : null), [needsNow, phone]);
  // Orbis saves the present on the way. The flight keeps the timeline it began with, and only its mark makes room for the new moment.
  const [times] = useState(() =>
    stops.slice(0, stops.indexOf(begun.destination) + 1).map((stop) => (stop.kind === 'now' ? begun.at : stop.moment.at)),
  );
  const added = useRef(0);
  added.current = Math.max(0, stops.findIndex((stop) => stop.kind === 'moment' && stop.moment.id === moment.id) - times.length + 1);
  const room = useRef(added.current);
  const pass = useCallback(
    (at: number | null) => {
      room.current += (added.current - room.current) * 0.12;
      onPass(at === null ? null : at + room.current * Math.min(1, at));
    },
    [onPass],
  );

  const name = target.app ? source.appName(target.app) : 'this server';
  const item = target.path ? baseName(target.path) : null;
  const subject = item ?? name;
  const start = subject[0]?.toUpperCase() + subject.slice(1);
  const when = `${dayLabelLower(moment.at)} at ${time(moment.at)}`;
  const kept = restore?.safetyMoment ? stops.find((stop) => stop.kind === 'moment' && stop.moment.id === restore.safetyMoment) : undefined;
  const { stopping } = lane;
  const run = source.history?.run;
  const late = useLate(lane.server?.away === true);
  const icon = target.app ? <AppPicture src={source.appIcon(target.app)} width={40} height={40} /> : null;

  const under = (shown: number) => {
    const percent = phase === 'saving' ? ((run?.status === 'running' ? run.percent : null) ?? 0) : shown;
    const doing =
      phase === 'saving' ? 'Saving the present first' : phase === 'returning' || phase === 'failed' ? 'Returning to now' : `Restoring ${subject}`;
    return (
      <div className="ml-strip ml-j-strip" key="way">
        {icon}
        <div className="ml-strip-text">
          <p className="ml-when">
            <b>{doing}</b>
            <span
              className="ml-j-number"
              role="progressbar"
              aria-label="Restoring"
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={Math.round(percent)}
            >
              <ProgressNumber value={percent} />
            </span>
          </p>
          <p className="ml-facts" aria-live="polite">
            {phase === 'saving'
              ? 'So you can return to the server as it is now.'
              : late
                ? 'Orbis has not answered yet.'
                : (restore?.message ?? 'Getting ready.')}
          </p>
        </div>
        {phase === 'saving' ? (
          <Button type="button" onClick={() => void lane.stopAdding()}>
            Cancel
          </Button>
        ) : restore?.canCancel ? (
          <Button type="button" data-cancel disabled={stopping.busy} onClick={() => void lane.cancelRestore()}>
            {stopping.busy ? 'Stopping…' : 'Cancel'}
          </Button>
        ) : late ? (
          <Button asChild>
            <a href="/recovery/">Open Sentinel</a>
          </Button>
        ) : lane.server ? null : (
          <Button type="button" onClick={onStay}>
            Hide
          </Button>
        )}
        {restore?.canCancel && (stopping.proof || stopping.problem) ? (
          <form
            className="ml-j-proof"
            onSubmit={(event) => {
              event.preventDefault();
              void lane.cancelRestore(proofOf(new FormData(event.currentTarget)));
            }}
          >
            {stopping.problem ? (
              <p className="ml-problem" role="alert">
                {stopping.problem}
              </p>
            ) : null}
            {stopping.proof ? (
              <>
                <Proof code={source.proof.code} account={lane.account} />
                <Button type="submit" intent="primary" disabled={stopping.busy}>
                  Stop restoring
                </Button>
              </>
            ) : null}
          </form>
        ) : null}
      </div>
    );
  };
  const landing = (
    <div className="ml-strip ml-j-strip ml-j-landed" key="landed" aria-live="polite">
      {icon}
      <div className="ml-strip-text">
        <p className="ml-when">
          <b>{phase === 'arrived' ? `${start} is restored` : `${start} was not restored`}</b>
          {phase === 'arrived' ? <span>From {when}</span> : null}
        </p>
        <p className="ml-facts">
          {phase === 'failed' ? (
            <span>{restore?.message}</span>
          ) : target.app && kept?.kind === 'moment' ? (
            <span>
              {item ? 'The version it replaced' : `${name} as it was before`} is kept in the moment of {dayLabelLower(kept.moment.at)} at{' '}
              <span className="ml-num">{time(kept.moment.at)}</span>.
            </span>
          ) : null}
        </p>
      </div>
      <Button type="button" intent="primary" autoFocus onClick={phase === 'arrived' ? onArrive : onStay}>
        Done
      </Button>
    </div>
  );
  return (
    <div className="ml-journey" inert={phase === 'waiting'} data-phase={phase} data-fading={fading ? '' : undefined}>
      <TimeJourney
        slot={slot}
        phase={phase}
        progress={journey.progress}
        times={times}
        to={times.length - 1}
        reduced={reduced}
        ready={ready}
        pointer={pointer}
        onPass={pass}
        start={begun.start}
        destination={destination}
        present={present}
      >
        {(shown, landed) => (phase === 'waiting' ? null : landed && (phase === 'arrived' || phase === 'failed') ? landing : under(shown))}
      </TimeJourney>
    </div>
  );
}
