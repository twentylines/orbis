import { describe, expect, test } from 'vitest';
import type { History, PutBack, Restore, Stop } from './lane-model';
import { journeyOf, onTheWay, runningTarget, travelled } from './journey';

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

test('the moments between now and the destination fly past, or the destination itself', () => {
  expect(onTheWay(stops, 'c')).toHaveLength(5);
  expect(onTheWay(stops, 'c')).not.toContain(stops[3]);
  expect(onTheWay(stops, 'a').every((each) => each === stops[1])).toBe(true);
  expect(onTheWay(stops, 'gone')).toEqual([]);
});
