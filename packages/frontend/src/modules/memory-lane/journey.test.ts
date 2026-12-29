import { describe, expect, test } from 'vitest';
import type { History, PutBack, Restore, Stop } from './lane-model';
import type { ServerRestore } from '@/components/recovery-progress/restore-flight';
import { awaited, coasts, followed, journeyOf, runningTarget, travelled } from './journey';

const stop = (id: string) => ({ kind: 'moment', moment: { id, at: 1 } }) as unknown as Stop;
const stops = [{ kind: 'now' } as unknown as Stop, stop('a'), stop('b'), stop('c')];
const restore = (over: Partial<Restore> = {}) =>
  ({ id: 'r', moment: 'c', app: null, status: 'running', percent: 0, message: '', ...over }) as unknown as Restore;
const sheet = (over: Partial<PutBack> = {}) => ({ target: { moment: 'c', app: null }, step: 'started', added: false, ...over }) as unknown as PutBack;

describe('how far the flight is', () => {
  test('moves on with every step although each counts from zero', () => {
    const way = (['prepare', 'open', 'stop', 'safety', 'replace', 'start', 'check'] as const).flatMap((step) =>
      [0, 50, 100].map((percent) => travelled(restore({ step, percent }))),
    );
    expect(way).toEqual([...way].sort((one, two) => one - two));
    expect(way.at(-1)).toBeLessThan(1);
  });
  test('arrives only with a finished restore, and follows servers that name no step', () => {
    expect(travelled(null)).toBe(0);
    expect(travelled(restore({ percent: 100 }))).toBeLessThan(1);
    expect(travelled(restore({ status: 'succeeded' }))).toBe(1);
  });
});

test('a flight can be prepared while the popup still asks', () => {
  expect(awaited(sheet({ step: 'ready' } as unknown as Partial<PutBack>), stops)).toMatchObject({
    phase: 'waiting',
    moment: { id: 'c' },
    progress: 0,
  });
  expect(awaited(null, stops)).toBeNull();
});

describe('the phase of the flight', () => {
  test('there is none before the restore was confirmed or without its moment', () => {
    expect(journeyOf(null, stops, null)).toBeNull();
    expect(journeyOf(sheet({ step: 'ready' } as unknown as Partial<PutBack>), stops, null)).toBeNull();
    expect(journeyOf(sheet({ target: { moment: 'gone', app: null } } as unknown as Partial<PutBack>), stops, null)).toBeNull();
  });
  test.each([
    [{ step: 'adding' }, null, 'saving'],
    [{}, restore(), 'travelling'],
    [{}, restore({ undoing: true } as Partial<Restore>), 'returning'],
    [{}, restore({ status: 'succeeded' }), 'arrived'],
    [{}, restore({ status: 'rolled-back' }), 'failed'],
  ] as const)('%j with %j is %s', (over, running, phase) => {
    expect(journeyOf(sheet(over as unknown as Partial<PutBack>), stops, running)?.phase).toBe(phase);
  });
});

test('a restore that already runs is found again, a finished one is not', () => {
  expect(runningTarget({ restore: restore({ app: 'immich:store' } as Partial<Restore>) } as History)).toEqual({ moment: 'c', app: 'immich:store' });
  expect(runningTarget({ restore: restore({ status: 'succeeded' }) } as History)).toBeNull();
  expect(runningTarget(undefined)).toBeNull();
});

describe('a restore of the whole server', () => {
  const seen = (over: object = {}) =>
    ({ status: 'running', message: '', percent: null, canCancel: true, undoing: false, away: false, over: false, ...over }) as ServerRestore;
  test('is only over once the server is ready again', () => {
    expect(followed(null, seen())).toBeNull();
    expect(followed(restore({ status: 'succeeded' }), null)).toMatchObject({ status: 'running', step: 'check' });
    expect(followed(restore({ status: 'succeeded' }), seen({ status: 'succeeded' }))?.status).toBe('succeeded');
  });
  test('says that Orbis restarts, cannot be stopped then, and stays at the step it was in', () => {
    const away = followed(restore({ step: 'replace', message: 'Replacing the data' }), seen({ away: true }));
    expect(away).toMatchObject({ message: 'Restarting Orbis.', canCancel: false, step: 'replace' });
  });
  test('goes on by itself only where nobody counts', () => {
    expect(coasts(restore({ step: 'open' }), false)).toBe(false);
    expect(coasts(restore({ step: 'open' }), true)).toBe(true);
    expect(coasts(restore({ step: 'replace' }), false)).toBe(true);
    expect(coasts(restore({ step: 'replace', undoing: true }), true)).toBe(false);
    expect(coasts(restore({ status: 'succeeded', step: 'replace' }), false)).toBe(false);
    expect(coasts(null, true)).toBe(false);
  });
});
