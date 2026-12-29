import type { HistoryMoment } from '../history/history-api';
import type { ServerRestore } from '@/components/recovery-progress/restore-flight';
import type { History, PutBack, Restore, Stop, Target } from './lane-model';

/**
 * A put back as a flight back in time. `saving` waits in the present while a moment is added first, `returning` flies forward
 * again because the server takes the put back back. `waiting` only prepares the flight while the popup still asks.
 */
export type Journey = {
  phase: 'waiting' | 'saving' | 'travelling' | 'returning' | 'arrived' | 'failed';
  target: Target;
  moment: HistoryMoment;
  restore: Restore | null;
  /** 0 is the present, 1 the moment. */
  progress: number;
};

const LEGS: Record<string, [number, number]> = {
  prepare: [0, 0.04],
  open: [0.04, 0.62],
  stop: [0.62, 0.68],
  safety: [0.68, 0.76],
  replace: [0.76, 0.88],
  start: [0.88, 0.95],
  check: [0.95, 0.98],
};

/** How far back the server is. Every step is a part of the way, because the server counts each of them from zero. */
export function travelled(restore: Pick<Restore, 'status' | 'step' | 'percent'> | null) {
  if (!restore) return 0;
  if (restore.status === 'succeeded') return 1;
  const part = Math.min(1, (restore.percent ?? 0) / 100);
  const leg = restore.step ? LEGS[restore.step] : undefined;
  return leg ? leg[0] + (leg[1] - leg[0]) * part : part * 0.98;
}

/** Steps the server counts. In the others it says nothing until they are done. */
const COUNTED = ['prepare', 'open'];
/** What the lane knows of a restore of the whole server, although Orbis itself is away for most of it. */
export function followed(known: Restore | null, seen: ServerRestore | null): Restore | null {
  if (!known || !seen) return known && { ...known, ...(known.status === 'succeeded' && { status: 'running' as const, step: 'check' }) };
  const { status, percent, canCancel, undoing, away } = seen;
  const step = seen.step ?? known.step;
  const message = away ? 'Restarting Orbis.' : seen.message || known.message;
  return {
    ...known,
    status,
    percent,
    canCancel: canCancel && !away,
    undoing: undoing || (away && known.undoing === true),
    message,
    ...(step && { step }),
  };
}
/** Whether the flight goes on by itself, because nobody says how far the server is. */
export const coasts = (restore: Restore | null, away: boolean) =>
  restore?.status === 'running' && restore.undoing !== true && (away || !COUNTED.includes(restore.step ?? 'open'));

export function journeyOf(sheet: PutBack | null, stops: readonly Stop[], restore: Restore | null): Journey | null {
  if (!sheet) return null;
  const saving = sheet.step === 'adding' || (sheet.step === 'going' && sheet.added === true);
  if (!saving && sheet.step !== 'started') return null;
  const stop = stops.find((each) => each.kind === 'moment' && each.moment.id === sheet.target.moment);
  if (stop?.kind !== 'moment') return null;
  const { target } = sheet;
  const { moment } = stop;
  if (saving) return { phase: 'saving', target, moment, restore: null, progress: 0 };
  const phase =
    restore?.status === 'succeeded' ? 'arrived' : restore?.status === 'rolled-back' ? 'failed' : restore?.undoing ? 'returning' : 'travelling';
  return { phase, target, moment, restore, progress: travelled(restore) };
}

/** The flight the popup asks about, so it can be drawn before it leaves. */
export function awaited(sheet: PutBack | null, stops: readonly Stop[]): Journey | null {
  if (!sheet) return null;
  const stop = stops.find((each) => each.kind === 'moment' && each.moment.id === sheet.target.moment);
  return stop?.kind === 'moment' ? { phase: 'waiting', target: sheet.target, moment: stop.moment, restore: null, progress: 0 } : null;
}

/** The put back that already runs when the lane opens, for example after this page was closed meanwhile. */
export const runningTarget = (history: History | undefined): Target | null => {
  const restore = history?.restore;
  if (restore?.status !== 'running') return null;
  return { moment: restore.moment, app: restore.app, ...(restore.path ? { path: restore.path } : {}) };
};
