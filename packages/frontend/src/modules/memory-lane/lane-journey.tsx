import { IconCheck } from '@tabler/icons-react';
import { useMemo, useState, type ReactNode } from 'react';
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
  slot: JourneySlot;
  reduced: boolean;
  shots: HomeShots | null;
  ready: () => boolean;
  onArrive: () => void;
  onStay: () => void;
};

/** A restore, shown as the galaxy that brings its moment back. */
export function LaneJourney({ lane, journey, slot, reduced, shots: homes, ready, onArrive, onStay }: Props) {
  const { source, stops, scope } = lane;
  const { target, moment, restore, phase } = journey;
  const [begun] = useState(() => ({
    at: Date.now(),
    start: lane.current.kind === 'moment' ? ('moment' as const) : ('now' as const),
    zoom: lane.view === 'lane' ? 0 : 1,
    destination: stops.find((stop) => stop.kind === 'moment' && stop.moment.id === moment.id) as Stop,
  }));
  // Polling draws this again every second or two. The desktops of the past must not take part in that.
  const { phone } = slot;
  // biome-ignore lint/correctness/useExhaustiveDependencies: What a moment held does not change during the flight.
  const shots = useMemo(() => {
    const shot = (stop: Stop): ReactNode => {
      const drawn = {
        stop,
        apps: shotApps(stop, source.history),
        phone,
        line: false,
        scope,
        serverName: source.serverName,
        appName: source.appName,
        appIcon: source.appIcon,
      };
      return <div className="ml-layer">{homes ? <HomeShot {...drawn} shots={homes} /> : <LaneShot {...drawn} />}</div>;
    };
    return { destination: shot(begun.destination), present: <NowShot lane={lane} phone={phone} /> };
  }, [begun, phone]);
  const name = target.app ? source.appName(target.app) : 'this server';
  const item = target.path ? baseName(target.path) : null;
  const subject = item ?? name;
  const start = subject[0]?.toUpperCase() + subject.slice(1);
  const when = `${dayLabelLower(moment.at)} at ${time(moment.at)}`;
  const kept = restore?.safetyMoment ? stops.find((stop) => stop.kind === 'moment' && stop.moment.id === restore.safetyMoment) : undefined;
  const { stopping } = lane;
  const run = source.history?.run;
  const percent = phase === 'saving' ? ((run?.status === 'running' ? run.percent : null) ?? 0) : journey.progress * 100;
  return (
    <TimeJourney
      slot={slot}
      phase={phase}
      progress={journey.progress}
      percent={percent}
      from={begun.at}
      to={moment.at}
      reduced={reduced}
      ready={ready}
      start={begun.start}
      zoom={begun.zoom}
      destination={shots.destination}
      present={shots.present}
      title={
        <>
          {target.app ? <img src={source.appIcon(target.app)} alt="" width={20} height={20} /> : null}
          <span>{phase === 'saving' ? 'Saving the present first' : phase === 'returning' ? 'Returning to now' : `Restoring ${subject}`}</span>
        </>
      }
      detail={phase === 'saving' ? 'So you can return to the server as it is now.' : (restore?.message ?? 'Getting ready.')}
      corner={
        <>
          {phase === 'saving' ? (
            <Button type="button" onClick={() => void lane.stopAdding()}>
              Cancel
            </Button>
          ) : restore?.canCancel ? (
            <Button type="button" data-cancel disabled={stopping.busy} onClick={() => void lane.cancelRestore()}>
              {stopping.busy ? 'Stopping…' : 'Cancel'}
            </Button>
          ) : (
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
        </>
      }
      landed={
        <div className="ml-strip ml-j-landed" aria-live="polite">
          <div className="ml-strip-text">
            <p className="ml-when">
              <b>{phase === 'arrived' ? `${start} is restored` : `${start} was not restored`}</b>
              {phase === 'arrived' ? <span>From {when}</span> : null}
            </p>
            <p className="ml-facts">
              {phase === 'failed' ? (
                <span>{restore?.message}</span>
              ) : target.app && kept?.kind === 'moment' ? (
                <>
                  <IconCheck size={16} aria-hidden="true" />
                  <span>
                    {item ? 'The version it replaced' : `${name} as it was before`} is kept in the moment of {dayLabelLower(kept.moment.at)} at{' '}
                    <span className="ml-num">{time(kept.moment.at)}</span>.
                  </span>
                </>
              ) : null}
            </p>
          </div>
          <Button type="button" intent="primary" autoFocus onClick={phase === 'arrived' ? onArrive : onStay}>
            Done
          </Button>
        </div>
      }
    />
  );
}
