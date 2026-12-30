import type { HistoryCheck, HistoryMoment, HistorySnapshot } from '../history/history-api';

export type History = Extract<HistorySnapshot, { available: true }>;
export type Restore = NonNullable<History['restore']>;

/** One place on the lane: the present, or a moment of the history. */
export type Stop = { kind: 'now' } | { kind: 'moment'; moment: HistoryMoment; shape: Shape };

export type Shape = {
  /** Orbis and every app: the whole server can go back to it. */
  whole: boolean;
  /** A run for the whole server that ended before it reached every app. */
  cutShort: boolean;
  /** Saved on its own, before an update of that one app. */
  single: boolean;
  apps: string[];
  incomplete: string[];
  /** Apps of the whole moment before this one that a run cut short never reached. */
  notReached: string[];
};

const byNewest = (a: HistoryMoment, b: HistoryMoment) => b.at - a.at;

export function shapeOf(moment: HistoryMoment, moments: readonly HistoryMoment[]): Shape {
  const apps = moment.apps.map(({ urn }) => urn);
  const incomplete = moment.apps.filter(({ complete }) => !complete).map(({ urn }) => urn);
  const run = moment.why === 'schedule' || moment.why === 'hand';
  const cutShort = !moment.whole && run;
  let notReached: string[] = [];
  if (cutShort) {
    const before = [...moments].sort(byNewest).find((other) => other.whole && other.at < moment.at);
    notReached = before ? before.apps.map(({ urn }) => urn).filter((urn) => !apps.includes(urn)) : [];
  }
  return { whole: moment.whole, cutShort, single: !moment.whole && !cutShort, apps, incomplete, notReached };
}

/** The present first, then every moment, newest first. With an app only the moments that hold it. */
export function laneStops(moments: readonly HistoryMoment[], app: string | null = null): Stop[] {
  const shown = [...moments].sort(byNewest).filter((moment) => app === null || moment.apps.some(({ urn }) => urn === app));
  return [{ kind: 'now' }, ...shown.map((moment) => ({ kind: 'moment' as const, moment, shape: shapeOf(moment, moments) }))];
}

/** The moment that says how the server looked at this one: itself, or the nearest that holds Orbis. */
export function wholeNear(moment: HistoryMoment, moments: readonly HistoryMoment[]): HistoryMoment | undefined {
  if (moment.whole) return moment;
  const sorted = [...moments].sort(byNewest);
  return sorted.find((other) => other.whole && other.at <= moment.at) ?? [...sorted].reverse().find((other) => other.whole);
}

/** Apps around a moment that only saved one: those of the nearest whole moment, so the desktop it shows is not empty. */
export function appsAround(moment: HistoryMoment, moments: readonly HistoryMoment[]): string[] {
  if (moment.whole) return moment.apps.map(({ urn }) => urn);
  const near = wholeNear(moment, moments);
  const own = moment.apps.map(({ urn }) => urn);
  const around = near ? near.apps.map(({ urn }) => urn) : [];
  return [...around, ...own.filter((urn) => !around.includes(urn))];
}

// ---------- travel ----------

export const clampStop = (index: number, count: number) => Math.max(0, Math.min(count - 1, Math.round(index)));

/** Up goes back in time. One page is five moments. */
export function keyTarget(key: string, current: number, count: number): number | null {
  const at = Math.round(current);
  const targets: Record<string, number> = { ArrowUp: at + 1, ArrowDown: at - 1, PageUp: at + 5, PageDown: at - 5, Home: 0, End: count - 1 };
  return key in targets ? clampStop(targets[key] as number, count) : null;
}

/** A wheel notch is one moment. A trackpad moves smoothly and lands on the nearest one when it stops, also when it is `gliding` fast. */
export function wheelTravel(delta: { y: number; x: number; mode: number }, target: number, count: number, gliding = false) {
  const main = Math.abs(delta.x) > Math.abs(delta.y) ? delta.x : delta.y;
  if (delta.mode !== 0 || (!gliding && Math.abs(main) >= 50)) return { target: clampStop(target - Math.sign(main), count), notch: true };
  return { target: Math.max(0, Math.min(count - 1, target - main / 110)), notch: false };
}

/** A longer way than this is not flown moment by moment. */
const FAR = 9;
/** How many windows fly past on such a way. */
export const LEAP = 6;
export type Leap = {
  /** The windows that are left behind, and how far they stand from their own places. */
  cards: readonly number[];
  shift: number;
  /** The windows of the end of the way, from the newest to the oldest. */
  first: number;
  last: number;
  /** Up to where, or from where on, they are seen. The windows that are left behind stand on the other side. */
  edge: number;
  back: boolean;
};

/** On a long way the middle is left out: the windows from here and the windows from there become neighbours. */
export function leapTo(at: number, to: number, count: number, before: Leap | null = null): (Leap & { at: number; kept: boolean }) | null {
  if (Math.abs(to - at) < FAR) return null;
  const back = to > at;
  const next = to + (back ? -LEAP : LEAP);
  // Turning round in the first half of a leap still leaves the same windows behind.
  const kept = before !== null && Math.abs(at - (before.edge + (before.back ? -5.5 : 1.5))) < LEAP / 2;
  const front = Math.round(at);
  const from = Math.max(0, front - 1);
  const cards = kept ? before.cards : Array.from({ length: Math.min(count - 1, front + 5) - from + 1 }, (_, index) => from + index);
  return {
    at: next,
    kept,
    cards,
    shift: (kept ? before.shift : 0) + at - next,
    first: back ? to : Math.max(0, to - 2),
    last: Math.min(count - 1, back ? to + 5 : to + 4),
    edge: next + (back ? 5.5 : -1.5),
    back,
  };
}

const NEAR = 0.02;
/** The window in front goes while the next one comes, or the lane would blink with every moment that passes. */
const PASS = 0.94;
const PASS_SECONDS = 0.09;
/**
 * How far a moment is past the camera, 0 to 1. It flies past over a few frames and never just disappears. On a very long travel it
 * keeps up with the `speed`, or everything in front would be see-through and the lane dark. The one the travel `lands` on stays solid.
 */
export function passing(depth: number, was: number | undefined, seconds: number, speed = 0, lands = false) {
  const place = lands ? 0 : Math.max(0, Math.min(1, (-depth - NEAR) / PASS));
  const most = seconds * Math.max(1 / PASS_SECONDS, Math.abs(speed) / PASS);
  const past = was === undefined || Math.abs(place - was) <= most ? place : was + Math.sign(place - was) * most;
  return { past, depth: Math.max(depth, -NEAR - PASS), late: (past - place) * PASS };
}

/** Where a flick lands: a little further in the direction it was thrown. */
export const flickTarget = (position: number, velocity: number, count: number) => clampStop(position + velocity * 0.16, count);

// ---------- put back ----------

export type Target = { moment: string; app: string | null; path?: string };

/** `unsafe` says the person agreed to go back although Orbis cannot keep a safety copy first. */
export type PutBack =
  | { step: 'what'; target: Target }
  | { step: 'checking'; target: Target }
  | { step: 'check-failed'; target: Target; reason: string }
  | { step: 'ready'; target: Target; check: HistoryCheck; unsafe?: boolean }
  /** `stale` is a check the server no longer accepts before its time ran out, for example after Orbis restarted. */
  | { step: 'expired'; target: Target; check: HistoryCheck; added?: boolean; stale?: boolean }
  | { step: 'adding'; target: Target; check: HistoryCheck; unsafe?: boolean }
  | { step: 'going'; target: Target; check: HistoryCheck; added?: boolean; unsafe?: boolean }
  /** With a check that is still good, the same confirmation can be tried again, for example after a wrong password. */
  | { step: 'refused'; target: Target; check: HistoryCheck | null; reason: string; added?: boolean; unsafe?: boolean }
  /** Without a check it was already running when the lane opened. */
  | { step: 'started'; target: Target; check: HistoryCheck | null };

export type PutBackEvent =
  | { type: 'choose'; target: Target }
  | { type: 'check' }
  | { type: 'checked'; check: HistoryCheck; now: number }
  | { type: 'check-failed'; reason: string }
  | { type: 'tick'; now: number }
  | { type: 'accept-unsafe'; on: boolean }
  | { type: 'confirm'; now: number; addFirst: boolean; operator: boolean }
  | { type: 'added'; now: number }
  | { type: 'refused'; reason: string }
  | { type: 'started' }
  | { type: 'stop-adding' };

/** What the server answers when the check is too old. */
export const CHECK_AGAIN = 'Check again what would be replaced.';
/** The history is still held for a moment after the run that added a moment first reports its end. */
export const HISTORY_BUSY = 'Another program is working with this history. Try again later.';

const sameTarget = (check: HistoryCheck, target: Target) =>
  check.moment === target.moment && (check.app ?? null) === target.app && (check.path || undefined) === (target.path || undefined);

/** A check without a safety copy can only be confirmed after the person agreed to that. */
export const needsUnsafe = (state: PutBack) => 'check' in state && state.check?.withoutSafety === true && !('unsafe' in state && state.unsafe);

export function putBack(state: PutBack, event: PutBackEvent): PutBack {
  const { target } = state;
  const check = 'check' in state ? state.check : null;
  switch (event.type) {
    case 'choose':
      return state.step === 'going' || state.step === 'adding' || state.step === 'started' ? state : { step: 'what', target: event.target };
    case 'check':
      return ['what', 'check-failed', 'expired', 'refused', 'ready'].includes(state.step) ? { step: 'checking', target } : state;
    case 'checked':
      if (state.step !== 'checking' || !sameTarget(event.check, target)) return state;
      return event.check.until > event.now ? { step: 'ready', target, check: event.check } : { step: 'expired', target, check: event.check };
    case 'check-failed':
      return state.step === 'checking' ? { step: 'check-failed', target, reason: event.reason } : state;
    case 'tick':
      return state.step === 'ready' && state.check.until <= event.now ? { step: 'expired', target, check: state.check } : state;
    case 'accept-unsafe':
      return (state.step === 'ready' || state.step === 'refused') && state.check?.withoutSafety === true ? { ...state, unsafe: event.on } : state;
    case 'confirm': {
      if (!event.operator || !(state.step === 'ready' || (state.step === 'refused' && state.check)) || needsUnsafe(state)) return state;
      const valid = state.check as HistoryCheck;
      const added = state.step === 'refused' && state.added === true;
      const unsafe = state.unsafe === true;
      if (valid.until <= event.now) return { step: 'expired', target, check: valid, added };
      if (added) return { step: 'going', target, check: valid, added, unsafe };
      return target.app === null && event.addFirst && valid.withoutSafety !== true
        ? { step: 'adding', target, check: valid, unsafe }
        : { step: 'going', target, check: valid, unsafe };
    }
    case 'added':
      if (state.step !== 'adding') return state;
      return state.check.until > event.now
        ? { step: 'going', target, check: state.check, added: true, unsafe: state.unsafe }
        : { step: 'expired', target, check: state.check, added: true };
    case 'stop-adding':
      return state.step === 'adding' ? { step: 'ready', target, check: state.check, unsafe: state.unsafe } : state;
    case 'refused':
      if (state.step !== 'going' && state.step !== 'adding') return state;
      if (event.reason === CHECK_AGAIN && check)
        return { step: 'expired', target, check, stale: true, ...(state.step === 'going' && state.added ? { added: true } : {}) };
      return {
        step: 'refused',
        target,
        check,
        reason: event.reason,
        added: state.step === 'going' && state.added === true,
        unsafe: state.unsafe,
      };
    case 'started':
      return state.step === 'going' ? { step: 'started', target, check: state.check } : state;
  }
}

export const startPutBack = (target: Target): PutBack => ({ step: 'what', target });

/** Whether the sheet may close now. While Orbis is asked to go back, the answer has to arrive first. */
export const canClose = (state: PutBack) => state.step !== 'going';

export const canConfirm = (state: PutBack, operator: boolean, now: number) =>
  operator && (state.step === 'ready' || state.step === 'refused') && state.check !== null && state.check.until > now && !needsUnsafe(state);

/** What going back sends: the exact target, the review it was checked with, and the agreement to go on without a safety copy. */
export function backRequest(state: Extract<PutBack, { step: 'going' }>) {
  const { target, check } = state;
  return {
    moment: target.moment,
    ...(target.app ? { app: target.app } : {}),
    ...(target.path ? { path: target.path } : {}),
    reviewId: check.reviewId,
    ...(check.withoutSafety === true && state.unsafe ? { acceptWithoutSafety: true as const } : {}),
  };
}

/** The choices a moment offers. A whole moment can go back as a whole or one app at a time. */
export function targetsOf(stop: Stop, scope: string | null, onlyApps = false): Target[] {
  if (stop.kind !== 'moment') return [];
  const { moment, shape } = stop;
  if (scope) return shape.apps.includes(scope) ? [{ moment: moment.id, app: scope }] : [];
  const apps = moment.apps.filter(({ complete }) => complete).map(({ urn }) => ({ moment: moment.id, app: urn }));
  return shape.whole && !onlyApps ? [{ moment: moment.id, app: null }, ...apps] : apps;
}

/** What the sheet starts with: the scoped app, the app a single moment saved, or the whole server. */
export function firstTarget(stop: Stop, scope: string | null, onlyApps = false): Target | null {
  const targets = targetsOf(stop, scope, onlyApps);
  return targets[0] ?? null;
}

/** The apps a whole moment would put back, and those it leaves as they are because they are not complete there. */
export function replacedApps(check: HistoryCheck) {
  return {
    replaces: check.apps.filter(({ complete, empty, replaces }) => complete && !empty && replaces),
    returns: check.apps.filter(({ complete, empty, replaces }) => complete && !empty && !replaces),
    left: check.apps.filter(({ complete, empty }) => !complete || empty),
  };
}

/** What Orbis says when it cannot keep a safety copy of the present first. The server adds it as a note to the check. */
export const WITHOUT_SAFETY = 'Orbis cannot keep a safety copy of the server first. If you continue, data that cannot be saved will be lost.';

/** The warning for going back without a safety copy, and the notes that remain about what is not included. */
export function safetyOf(check: HistoryCheck) {
  if (check.withoutSafety !== true) return { warning: null, notes: check.notes };
  const warnings = check.notes.filter((note) => !/^Not included/i.test(note));
  return { warning: warnings.join(' ') || WITHOUT_SAFETY, notes: check.notes.filter((note) => /^Not included/i.test(note)) };
}

// ---------- place ----------

/** A folder on the drive Orbis runs from is refused until the person agrees. A disk that is set up but not connected is never offered. */
export const offersSameDisk = (reason: string) => /same (drive|disk)/i.test(reason) && !/not connected|is away/i.test(reason);

export type SameDisk = { offered: boolean; accepted: boolean };
export type SameDiskEvent = { type: 'refused'; reason: string } | { type: 'accept'; on: boolean } | { type: 'changed' };

export function sameDisk(state: SameDisk, event: SameDiskEvent): SameDisk {
  switch (event.type) {
    case 'refused':
      return offersSameDisk(event.reason) ? { offered: true, accepted: state.offered && state.accepted } : { offered: false, accepted: false };
    case 'accept':
      return state.offered ? { ...state, accepted: event.on } : state;
    case 'changed':
      return { offered: false, accepted: false };
  }
}

export const acceptsSameDisk = (state: SameDisk) => state.offered && state.accepted;
