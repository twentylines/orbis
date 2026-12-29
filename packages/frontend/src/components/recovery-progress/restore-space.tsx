import './restore-space.css';
import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { TimeJourney } from '@/modules/memory-lane/time-journey';
import { useReducedMotion } from '@/desktop/motion-preferences';
import { ProgressNumber } from '../progress-number/progress-number';
import { useCoast } from './restore-flight';

const none: readonly number[] = [];
const still = () => [0, 0] as const;
const ready = () => true;
const nothing = () => undefined;

type Props = { label: string; progress: number | undefined; active: boolean; heading: ReactNode; text: string | undefined; actions: ReactNode };
/** The flight of Memory Lane without a lane around it, for a page that only comes back while the server is replaced. */
export function RestoreSpace({ label, progress, active, heading, text, actions }: Props) {
  const reduced = useReducedMotion();
  const box = useRef<HTMLDivElement>(null);
  const [slot, setSlot] = useState<{ w: number; h: number } | null>(null);
  useLayoutEffect(() => {
    const element = box.current;
    if (!element) return;
    const measure = () => setSlot({ w: element.clientWidth, h: element.clientHeight });
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  // A server that is away says nothing, and the flight goes on from where it was.
  const known = useRef(0);
  known.current = progress ?? known.current;
  const way = useCoast(active ? known.current / 100 : 1, active);
  const percent = Math.min(active ? 99 : 100, way * 100);
  return (
    <div className="recovery-scene-content restore-scene">
      <div className="restore-space" ref={box}>
        {slot ? (
          <TimeJourney
            slot={slot}
            phase="travelling"
            progress={way}
            times={none}
            to={0}
            reduced={reduced}
            ready={ready}
            pointer={still}
            onPass={nothing}
            start="way"
            destination={null}
            present={null}
          >
            {() => null}
          </TimeJourney>
        ) : null}
      </div>
      <div className="restore-line">
        {heading}
        <span
          className="restore-number"
          role="progressbar"
          aria-label={label}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={Math.floor(percent)}
        >
          <ProgressNumber value={percent} />
        </span>
      </div>
      {text ? <output aria-live="polite">{text}</output> : null}
      {actions ? <div className="recovery-scene-actions">{actions}</div> : null}
    </div>
  );
}
