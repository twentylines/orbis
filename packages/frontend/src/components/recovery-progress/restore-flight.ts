import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { armAcceptedRestore, clearMatchingRestoreContinuity, operationContinuityStorage } from './operation-continuity';
import { controllerIsReady, loadOperationStatus, operationAllowsDeparture } from './operation-status';
import { readRestoreJob, readRestoreProgress } from './restore-status-api';

const MOST = 0.97;
/** Seconds until a wait without news has used up about two thirds of the way that is left. */
const SLOWNESS = 28;
/** A way that goes on slowly while nobody says how far the work is. It never reaches its limit and never goes back. */
export function coasted(base: number, seconds: number, limit = MOST) {
  return base >= limit ? base : base + (limit - base) * (1 - Math.exp(-Math.max(0, seconds) / SLOWNESS));
}
type Coast = { base: number; on: boolean; limit: number; at: number; from: number };
const reached = ({ on, from, at, limit }: Coast, now: number) => (on ? coasted(from, (now - at) / 1000, limit) : from);
export function useCoast(base: number, on: boolean, limit = MOST) {
  const way = useRef<Coast>({ base, on, limit, at: performance.now(), from: base });
  const [, turn] = useState(0);
  const was = way.current;
  if (was.base !== base || was.on !== on || was.limit !== limit) {
    const now = performance.now();
    way.current = { base, on, limit, at: now, from: base < was.base ? base : Math.max(base, reached(was, now)) };
  }
  useEffect(() => {
    if (!on) return;
    const timer = window.setInterval(() => turn((count) => count + 1), 400);
    return () => window.clearInterval(timer);
  }, [on]);
  return reached(way.current, performance.now());
}

export type ServerRestore = {
  status: 'running' | 'succeeded' | 'rolled-back';
  step?: string;
  message: string;
  percent: number | null;
  canCancel: boolean;
  undoing: boolean;
  /** The server does not answer, because it is being replaced. */
  away: boolean;
  /** Nothing is known of this restore any more, and the server is ready. */
  over: boolean;
};

/** The server answers a page without a session forty times a minute, for all its tabs together. */
const PUBLIC_PACE = 4000;
const PACE = 1500;

/** Follows a restore of the whole server through the time in which Orbis itself is away. */
export function useServerRestore(id: string | null) {
  const [seen, setSeen] = useState<ServerRestore | null>(null);
  useLayoutEffect(() => {
    if (!id) return;
    setSeen(null);
    const storage = operationContinuityStorage();
    // A reload in between continues from here.
    if (storage) armAcceptedRestore(id, storage);
    let current = true;
    let timer = 0;
    const look = async (): Promise<number | null> => {
      let job = await readRestoreJob();
      const hidden = job === undefined;
      if (hidden) job = await readRestoreProgress(id);
      if (!current) return null;
      if (job === undefined) {
        setSeen((was) => ({
          ...(was ?? { status: 'running', message: '', percent: null, canCancel: false, undoing: false, over: false }),
          away: true,
        }));
        return PUBLIC_PACE;
      }
      const own = job?.id === id ? job : null;
      if (own?.status !== 'running') {
        const ready = operationAllowsDeparture(await loadOperationStatus(true)) && (await controllerIsReady());
        if (!current) return null;
        if (ready) {
          if (storage) clearMatchingRestoreContinuity(id, storage);
          const { status = 'succeeded', message = '' } = own ?? {};
          setSeen({ status, message, percent: null, canCancel: false, undoing: false, away: false, over: !own });
          return null;
        }
        setSeen((was) => ({
          message: '',
          percent: null,
          undoing: false,
          over: false,
          ...was,
          status: 'running',
          step: 'check',
          canCancel: false,
          away: false,
        }));
        return PACE;
      }
      const { stage, message, percent, canCancel } = own;
      setSeen({ status: 'running', step: stage, message, percent, canCancel, undoing: stage === 'recovering', away: false, over: false });
      return hidden ? PUBLIC_PACE : PACE;
    };
    const run = async () => {
      const pause = await look().catch(() => PACE);
      if (current && pause !== null) timer = window.setTimeout(run, pause);
    };
    void run();
    return () => {
      current = false;
      window.clearTimeout(timer);
    };
  }, [id]);
  return id ? seen : null;
}
