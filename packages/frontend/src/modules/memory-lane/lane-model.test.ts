import { describe, expect, test } from 'vitest';
import type { HistoryCheck, HistoryMoment } from '../history/history-api';
import { recoveryKeyText, serverClock, utcLabel } from './lane-words';
import {
  CHECK_AGAIN,
  appsAround,
  canClose,
  canConfirm,
  firstTarget,
  flickTarget,
  keyTarget,
  laneStops,
  putBack,
  replacedApps,
  shapeOf,
  passing,
  startPutBack,
  targetsOf,
  wheelTravel,
  type PutBack,
  acceptsSameDisk,
  backRequest,
  needsUnsafe,
  sameDisk,
  safetyOf,
  WITHOUT_SAFETY,
  leapTo,
} from './lane-model';

const id = (n: number) => `aaaaaaaa-aaaa-4aaa-8aaa-${String(n).padStart(12, '0')}`;
const apps = (...urns: string[]) => urns.map((urn) => ({ urn, complete: true }));
const moments: HistoryMoment[] = [
  { id: id(1), at: 5000, why: 'update', whole: false, addedBytes: 10, apps: apps('nextcloud:migrated') },
  { id: id(2), at: 4000, why: 'schedule', whole: true, addedBytes: 100, apps: apps('jellyfin:store', 'immich:store', 'nextcloud:migrated') },
  { id: id(3), at: 3000, why: 'schedule', whole: false, addedBytes: 50, apps: apps('jellyfin:store') },
  { id: id(4), at: 2000, why: 'hand', whole: true, addedBytes: null, apps: [...apps('jellyfin:store'), { urn: 'immich:store', complete: false }] },
];
const review = (n: number) => `bbbbbbbb-bbbb-4bbb-8bbb-${String(n).padStart(12, '0')}`;
const check = (over: Partial<HistoryCheck> = {}): HistoryCheck => ({
  reviewId: review(1),
  moment: id(2),
  app: null,
  until: 10_000,
  version: '0.9.15',
  installedVersion: '0.9.15',
  bytes: 1000,
  apps: [
    { urn: 'jellyfin:store', at: 4000, bytes: 400, complete: true, empty: false, replaces: true },
    { urn: 'immich:store', at: 4000, bytes: 500, complete: false, empty: false, replaces: true },
    { urn: 'nextcloud:migrated', at: 4000, bytes: 100, complete: true, empty: false, replaces: false },
  ],
  gone: ['mealie:store'],
  notes: [],
  ...over,
});
const run = (state: PutBack, ...events: Parameters<typeof putBack>[1][]) => events.reduce(putBack, state);
const whole = { moment: id(2), app: null };
const one = { moment: id(2), app: 'jellyfin:store' };

describe('moments', () => {
  test('the lane starts now and goes back newest first, and an app only sees its own moments', () => {
    const stops = laneStops([...moments].reverse());
    expect(stops.map((stop) => (stop.kind === 'now' ? 'now' : stop.moment.id))).toEqual(['now', id(1), id(2), id(3), id(4)]);
    const scoped = laneStops(moments, 'immich:store');
    expect(scoped.map((stop) => (stop.kind === 'now' ? 'now' : stop.moment.id))).toEqual(['now', id(2), id(4)]);
  });

  test('whole, cut short and single moments are told apart, with what a cut short run never reached', () => {
    expect(shapeOf(moments[1] as HistoryMoment, moments)).toMatchObject({ whole: true, cutShort: false, single: false });
    expect(shapeOf(moments[0] as HistoryMoment, moments)).toMatchObject({ whole: false, cutShort: false, single: true });
    expect(shapeOf(moments[2] as HistoryMoment, moments)).toMatchObject({
      whole: false,
      cutShort: true,
      single: false,
      notReached: ['immich:store'],
    });
    expect(shapeOf(moments[3] as HistoryMoment, moments).incomplete).toEqual(['immich:store']);
  });

  test('a moment of one app shows the desktop of the whole moment before it', () => {
    expect(appsAround(moments[0] as HistoryMoment, moments)).toEqual(['jellyfin:store', 'immich:store', 'nextcloud:migrated']);
  });

  test('a whole moment offers the whole server and every complete app; others only their apps', () => {
    const stops = laneStops(moments);
    expect(targetsOf(stops[2] as never, null)).toEqual([
      whole,
      one,
      { moment: id(2), app: 'immich:store' },
      { moment: id(2), app: 'nextcloud:migrated' },
    ]);
    expect(targetsOf(stops[4] as never, null)).toEqual([
      { moment: id(4), app: null },
      { moment: id(4), app: 'jellyfin:store' },
    ]);
    expect(targetsOf(stops[3] as never, null)).toEqual([{ moment: id(3), app: 'jellyfin:store' }]);
    expect(firstTarget(stops[1] as never, null)).toEqual({ moment: id(1), app: 'nextcloud:migrated' });
    expect(firstTarget(stops[2] as never, 'immich:store')).toEqual({ moment: id(2), app: 'immich:store' });
    expect(firstTarget(stops[0] as never, null)).toBeNull();
  });
});

describe('travel', () => {
  test('keys move one moment, a page five, Home and End to the ends', () => {
    expect(keyTarget('ArrowUp', 0, 10)).toBe(1);
    expect(keyTarget('ArrowDown', 0, 10)).toBe(0);
    expect(keyTarget('PageUp', 2, 10)).toBe(7);
    expect(keyTarget('PageUp', 8, 10)).toBe(9);
    expect(keyTarget('End', 0, 10)).toBe(9);
    expect(keyTarget('Home', 6.4, 10)).toBe(0);
    expect(keyTarget('a', 0, 10)).toBeNull();
  });

  test('a moment flies past over several frames at any speed, and as before when the travel is slow', () => {
    const frame = 1 / 60;
    let past: number | undefined = 0;
    const seen: number[] = [];
    for (let depth = -1; seen.length < 30 && past !== undefined && past < 1; depth -= 1) {
      const next: number = passing(depth, past, frame).past;
      expect(next - past).toBeLessThan(0.2);
      past = next;
      seen.push(past);
    }
    expect(seen.length).toBeGreaterThanOrEqual(5);
    for (let was = 0; was <= 1; was += 0.07) expect(passing(-0.09, was, 1).late).toBe(0);
    expect(passing(0.5, 1, frame, -57).past).toBeLessThan(0.5);
    expect(passing(3, undefined, 0)).toEqual({ past: 0, depth: 3, late: 0 });
    expect(passing(-3, undefined, 0).past).toBe(1);
  });

  test('one wheel notch is one moment, a trackpad glides and a flick lands further on', () => {
    expect(wheelTravel({ y: 100, x: 0, mode: 0 }, 3, 10)).toEqual({ target: 2, notch: true });
    expect(wheelTravel({ y: -3, x: 0, mode: 1 }, 3, 10)).toEqual({ target: 4, notch: true });
    const glide = wheelTravel({ y: -22, x: 0, mode: 0 }, 3, 10);
    expect(glide.notch).toBe(false);
    expect(glide.target).toBeCloseTo(3.2);
    expect(wheelTravel({ y: 20, x: 0, mode: 0 }, 0, 10).target).toBe(0);
    expect(wheelTravel({ y: -40, x: 0, mode: 0 }, 9, 10).target).toBe(9);
    const fast = wheelTravel({ y: -165, x: 0, mode: 0 }, 3, 10, true);
    expect(fast).toEqual({ target: 4.5, notch: false });
    expect(flickTarget(2.2, 12, 10)).toBe(4);
    expect(flickTarget(2.2, -40, 10)).toBe(0);
  });
});

describe('putting back', () => {
  test('one app: check, confirm, go; the present is kept by the server, so nothing is added first', () => {
    const state = run(startPutBack(one), { type: 'check' }, { type: 'checked', check: check({ app: 'jellyfin:store' }), now: 1 });
    expect(state.step).toBe('ready');
    expect(canConfirm(state, true, 1)).toBe(true);
    expect(run(state, { type: 'confirm', now: 2, addFirst: true, operator: true }).step).toBe('going');
    expect(run(state, { type: 'confirm', now: 2, addFirst: true, operator: true }, { type: 'started' }).step).toBe('started');
  });

  test('the whole server adds a moment first by default, and can go without it', () => {
    const ready = run(startPutBack(whole), { type: 'check' }, { type: 'checked', check: check(), now: 1 });
    const adding = run(ready, { type: 'confirm', now: 2, addFirst: true, operator: true });
    expect(adding.step).toBe('adding');
    expect(run(adding, { type: 'added', now: 3 }).step).toBe('going');
    expect(run(ready, { type: 'confirm', now: 2, addFirst: false, operator: true }).step).toBe('going');
    expect(run(adding, { type: 'stop-adding' }).step).toBe('ready');
    expect(run(adding, { type: 'refused', reason: 'Wait for the current backup to finish.' })).toMatchObject({
      step: 'refused',
      reason: 'Wait for the current backup to finish.',
    });
  });

  test('a check runs out: it has to be done again, also when it ran out while a moment was added first', () => {
    const ready = run(startPutBack(whole), { type: 'check' }, { type: 'checked', check: check({ until: 100 }), now: 1 });
    expect(run(ready, { type: 'tick', now: 50 }).step).toBe('ready');
    const expired = run(ready, { type: 'tick', now: 100 });
    expect(expired).toMatchObject({ step: 'expired' });
    expect('stale' in expired && expired.stale).toBeFalsy();
    expect(canConfirm(expired, true, 100)).toBe(false);
    expect(run(expired, { type: 'confirm', now: 101, addFirst: false, operator: true }).step).toBe('expired');
    expect(run(ready, { type: 'confirm', now: 150, addFirst: false, operator: true }).step).toBe('expired');
    const late = run(ready, { type: 'confirm', now: 2, addFirst: true, operator: true }, { type: 'added', now: 200 });
    expect(late).toMatchObject({ step: 'expired', added: true });
    expect(run(expired, { type: 'check' }).step).toBe('checking');
    expect(run(startPutBack(whole), { type: 'check' }, { type: 'checked', check: check({ until: 5 }), now: 10 }).step).toBe('expired');
  });

  test('a refused check or going back says why; a stale check on the server asks for a new check', () => {
    expect(run(startPutBack(whole), { type: 'check' }, { type: 'check-failed', reason: 'Not enough space on /srv.' })).toMatchObject({
      step: 'check-failed',
      reason: 'Not enough space on /srv.',
    });
    const going = run(
      startPutBack(whole),
      { type: 'check' },
      { type: 'checked', check: check(), now: 1 },
      { type: 'confirm', now: 2, addFirst: false, operator: true },
    );
    expect(run(going, { type: 'refused', reason: 'This moment is no longer in the history.' })).toMatchObject({
      step: 'refused',
      reason: 'This moment is no longer in the history.',
    });
    expect(run(going, { type: 'refused', reason: CHECK_AGAIN })).toMatchObject({ step: 'expired', stale: true });
    expect(canClose(going)).toBe(false);
    expect(canClose(run(going, { type: 'refused', reason: 'x' }))).toBe(true);
  });

  test('a refused confirmation with a good check is tried again, and a moment added first is not added twice', () => {
    const ready = run(startPutBack(whole), { type: 'check' }, { type: 'checked', check: check({ until: 100 }), now: 1 });
    const wrong = run(ready, { type: 'confirm', now: 2, addFirst: false, operator: true }, { type: 'refused', reason: 'Wrong password.' });
    expect(canConfirm(wrong, true, 3)).toBe(true);
    expect(run(wrong, { type: 'confirm', now: 3, addFirst: true, operator: true }).step).toBe('adding');
    const afterAdding = run(
      ready,
      { type: 'confirm', now: 2, addFirst: true, operator: true },
      { type: 'added', now: 3 },
      { type: 'refused', reason: 'Wrong password.' },
    );
    expect(afterAdding).toMatchObject({ step: 'refused', added: true });
    expect(run(afterAdding, { type: 'confirm', now: 4, addFirst: true, operator: true }).step).toBe('going');
    expect(run(afterAdding, { type: 'confirm', now: 100, addFirst: true, operator: true })).toMatchObject({ step: 'expired', added: true });
    const noCheck: PutBack = { step: 'refused', target: whole, check: null, reason: 'x' };
    expect(canConfirm(noCheck, true, 1)).toBe(false);
  });

  test('without a safety copy the warning is pulled out of the notes, with a plain fallback', () => {
    const notes = [
      'Not included: bind mounts.',
      'Orbis could not save everything on this server. The disk is full. If you continue, any data Orbis cannot save will be lost.',
    ];
    expect(safetyOf(check({ notes }))).toEqual({ warning: null, notes });
    const unsafe = safetyOf({ ...check({ notes }), withoutSafety: true });
    expect(unsafe.warning).toContain('The disk is full.');
    expect(unsafe.notes).toEqual(['Not included: bind mounts.']);
    expect(safetyOf({ ...check({ notes: [] }), withoutSafety: true }).warning).toBe(WITHOUT_SAFETY);
  });

  test('somebody who is not an operator cannot confirm', () => {
    const ready = run(startPutBack(one), { type: 'check' }, { type: 'checked', check: check({ app: 'jellyfin:store' }), now: 1 });
    expect(canConfirm(ready, false, 1)).toBe(false);
    expect(run(ready, { type: 'confirm', now: 2, addFirst: false, operator: false }).step).toBe('ready');
  });

  test('going back names the review it was checked with, and a new check replaces it', () => {
    const first = run(startPutBack(one), { type: 'check' }, { type: 'checked', check: check({ app: 'jellyfin:store' }), now: 1 });
    const going = run(first, { type: 'confirm', now: 2, addFirst: false, operator: true });
    expect(going.step === 'going' && backRequest(going)).toEqual({ moment: id(2), app: 'jellyfin:store', reviewId: review(1) });
    const again = run(
      first,
      { type: 'check' },
      { type: 'checked', check: check({ app: 'jellyfin:store', reviewId: review(2) }), now: 3 },
      { type: 'confirm', now: 4, addFirst: false, operator: true },
    );
    expect(again.step === 'going' && backRequest(again).reviewId).toBe(review(2));
    const wholeGoing = run(
      startPutBack(whole),
      { type: 'check' },
      { type: 'checked', check: check(), now: 1 },
      { type: 'confirm', now: 2, addFirst: false, operator: true },
    );
    expect(wholeGoing.step === 'going' && backRequest(wholeGoing)).toEqual({ moment: id(2), reviewId: review(1) });
  });

  test('an expired review needs a new check before anything is sent', () => {
    const ready = run(startPutBack(one), { type: 'check' }, { type: 'checked', check: check({ app: 'jellyfin:store', until: 100 }), now: 1 });
    expect(run(ready, { type: 'confirm', now: 100, addFirst: false, operator: true }).step).toBe('expired');
    const going = run(ready, { type: 'confirm', now: 2, addFirst: false, operator: true });
    const expired = run(going, { type: 'refused', reason: CHECK_AGAIN });
    expect(expired.step).toBe('expired');
    expect(run(expired, { type: 'confirm', now: 3, addFirst: false, operator: true }).step).toBe('expired');
    const renewed = run(
      expired,
      { type: 'check' },
      { type: 'checked', check: check({ app: 'jellyfin:store', reviewId: review(3), until: 500 }), now: 200 },
      { type: 'confirm', now: 201, addFirst: false, operator: true },
    );
    expect(renewed.step === 'going' && backRequest(renewed).reviewId).toBe(review(3));
  });

  test('without a safety copy the person has to agree first, and only then is the agreement sent', () => {
    const unsafe = check({ withoutSafety: true, notes: ['There is not enough space for a safety moment.'] });
    const ready = run(startPutBack(whole), { type: 'check' }, { type: 'checked', check: unsafe, now: 1 });
    expect(needsUnsafe(ready)).toBe(true);
    expect(canConfirm(ready, true, 2)).toBe(false);
    expect(run(ready, { type: 'confirm', now: 2, addFirst: false, operator: true }).step).toBe('ready');
    const agreed = run(ready, { type: 'accept-unsafe', on: true });
    expect(canConfirm(agreed, true, 2)).toBe(true);
    const going = run(agreed, { type: 'confirm', now: 2, addFirst: false, operator: true });
    expect(going.step === 'going' && backRequest(going)).toEqual({ moment: id(2), reviewId: review(1), acceptWithoutSafety: true });
    const noRoom = run(agreed, { type: 'confirm', now: 2, addFirst: true, operator: true });
    expect(noRoom.step).toBe('going');
    expect(noRoom.step === 'going' && backRequest(noRoom).acceptWithoutSafety).toBe(true);
    const withdrawn = run(agreed, { type: 'accept-unsafe', on: false });
    expect(run(withdrawn, { type: 'confirm', now: 2, addFirst: false, operator: true }).step).toBe('ready');
    const fresh = run(agreed, { type: 'check' }, { type: 'checked', check: { ...unsafe, reviewId: review(4) }, now: 3 });
    expect(needsUnsafe(fresh)).toBe(true);
    const safe = run(startPutBack(whole), { type: 'check' }, { type: 'checked', check: check(), now: 1 });
    expect(run(safe, { type: 'accept-unsafe', on: true })).toBe(safe);
    const safeGoing = run(safe, { type: 'confirm', now: 2, addFirst: false, operator: true });
    expect(safeGoing.step === 'going' && 'acceptWithoutSafety' in backRequest(safeGoing)).toBe(false);
  });

  test('one file keeps its exact path through check, failure, expiry, confirmation and refusal', () => {
    const target = { moment: id(2), app: 'jellyfin:store', path: 'data/shows/a b/ep 1.mkv' };
    const checking = run(startPutBack(target), { type: 'check' });
    expect(run(checking, { type: 'check-failed', reason: 'This path crosses a mount.' })).toEqual({
      step: 'check-failed',
      target,
      reason: 'This path crosses a mount.',
    });
    const item = check({ app: target.app, path: target.path, until: 100 });
    const ready = run(checking, { type: 'checked', check: item, now: 1 });
    expect(ready).toMatchObject({ step: 'ready', target });
    expect(run(ready, { type: 'tick', now: 100 })).toMatchObject({ step: 'expired', target });
    expect(run(checking, { type: 'checked', check: item, now: 150 })).toMatchObject({ step: 'expired', target });
    const going = run(ready, { type: 'confirm', now: 2, addFirst: true, operator: true });
    expect(going.step === 'going' && backRequest(going)).toEqual({ moment: id(2), app: target.app, path: target.path, reviewId: review(1) });
    expect(run(going, { type: 'refused', reason: 'Wrong password.' })).toMatchObject({ step: 'refused', target });
    expect(run(going, { type: 'started' })).toMatchObject({ step: 'started', target });
  });

  test('a check of the whole app or a different path cannot confirm a file', () => {
    const target = { moment: id(2), app: 'jellyfin:store', path: 'data/show' };
    const checking = putBack(startPutBack(target), { type: 'check' });
    for (const path of [undefined, 'data/other', target.path]) {
      const state = putBack(checking, { type: 'checked', check: check({ ...target, path }), now: 1000 });
      expect(state.step).toBe(path === target.path ? 'ready' : 'checking');
    }
  });

  test('a check for something else, or arriving late, changes nothing', () => {
    const checking = run(startPutBack(whole), { type: 'check' });
    expect(run(checking, { type: 'checked', check: check({ app: 'jellyfin:store' }), now: 1 }).step).toBe('checking');
    const chosen = run(checking, { type: 'choose', target: one });
    expect(chosen).toEqual({ step: 'what', target: one });
    expect(run(chosen, { type: 'checked', check: check(), now: 1 }).step).toBe('what');
  });

  test('gone apps and apps that are not complete are named apart from what is replaced', () => {
    const parts = replacedApps(check());
    expect(parts.replaces.map(({ urn }) => urn)).toEqual(['jellyfin:store']);
    expect(parts.returns.map(({ urn }) => urn)).toEqual(['nextcloud:migrated']);
    expect(parts.left.map(({ urn }) => urn)).toEqual(['immich:store']);
    expect(check().gone).toEqual(['mealie:store']);
  });
});

describe('place', () => {
  test('a folder on the same drive is only sent with the agreement the person gave after the refusal', () => {
    const none = { offered: false, accepted: false };
    expect(acceptsSameDisk(sameDisk(none, { type: 'accept', on: true }))).toBe(false);
    const offered = sameDisk(none, { type: 'refused', reason: 'This folder is on the same drive as Orbis. Choose another disk, or accept it.' });
    expect(offered).toEqual({ offered: true, accepted: false });
    const accepted = sameDisk(offered, { type: 'accept', on: true });
    expect(acceptsSameDisk(accepted)).toBe(true);
    expect(sameDisk(accepted, { type: 'changed' })).toEqual(none);
    expect(sameDisk(accepted, { type: 'refused', reason: 'The disk in /mnt/usb is set up but not connected.' })).toEqual(none);
    expect(sameDisk(offered, { type: 'refused', reason: 'The account password is incorrect.' })).toEqual(none);
  });
});

describe('schedule clock', () => {
  test('names the server zone only when its clock differs from the browser', () => {
    const at = Date.UTC(2026, 11, 26, 12);
    const browser = -new Date(at).getTimezoneOffset();
    expect(serverClock({ name: 'Here/Same', offsetMinutes: browser }, at)).toBeNull();
    const other = browser === 840 ? 0 : 840;
    expect(serverClock({ name: 'Pacific/Kiritimati', offsetMinutes: other }, at)).toBe('Pacific/Kiritimati');
    expect(serverClock({ name: null, offsetMinutes: browser === 345 ? 330 : 345 }, at)).toBe(browser === 345 ? 'UTC+5:30' : 'UTC+5:45');
    expect(serverClock({ name: 'Etc/UTC', offsetMinutes: 0 }, at)).toBe(browser === 0 ? null : 'UTC');
    expect(serverClock({ name: 'Etc/GMT+5', offsetMinutes: -300 }, at)).toBe(browser === -300 ? null : 'UTC−5');
    expect(serverClock(undefined, at)).toBeNull();
    expect(serverClock(null, at)).toBeNull();
    expect(utcLabel(0)).toBe('UTC');
    expect(utcLabel(330)).toBe('UTC+5:30');
    expect(utcLabel(-300)).toBe('UTC−5');
  });
});

describe('recovery key', () => {
  test('gets its dashes back when it was typed or copied without them', () => {
    expect(recoveryKeyText(' fwajuc45gehgk96ake3sp6hnqgdf ')).toBe('FWAJ-UC45-GEHG-K96A-KE3S-P6HN-QGDF');
    expect(recoveryKeyText('FWAJ UC45 GEHG K96A KE3S P6HN QGDF')).toBe('FWAJ-UC45-GEHG-K96A-KE3S-P6HN-QGDF');
    expect(recoveryKeyText('FWAJ-UC45-GEHG-K96A-KE3S-P6HN-QGDF')).toBe('FWAJ-UC45-GEHG-K96A-KE3S-P6HN-QGDF');
    expect(recoveryKeyText(' something else ')).toBe('something else');
  });
});

test('only a long way leaves out its middle, and both ends of it are complete', () => {
  expect(leapTo(2, 9, 40)).toBeNull();
  const back = leapTo(0, 30, 40);
  expect(back).toMatchObject({ at: 24, cards: [0, 1, 2, 3, 4, 5], shift: -24, first: 30, last: 35, back: true });
  const home = leapTo(39, 0, 40);
  expect(home).toMatchObject({ at: 6, shift: 33, first: 0, last: 4, back: false });
  expect(home?.cards).toEqual([38, 39]);
});

test('turning round at the start of a long way keeps the windows that are left behind', () => {
  const out = leapTo(0, 30, 40);
  if (!out) throw new Error('No long way');
  const turned = leapTo(out.at + 0.5, 0, 40, out);
  expect(turned?.kept).toBe(true);
  expect(turned?.cards).toBe(out.cards);
});
