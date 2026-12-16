import { expect, test } from 'bun:test';
import { ResetAuthorization } from './reset-presentation';

const pending = { state: 'resetting', stage: 'recovering', supported: true, resetGeneration: null } as const;

test('settling, unrelated recovery and unavailable reports never ask to repeat a reset', () => {
  for (const snapshot of [
    { ...pending, resetGeneration: '12345678-1234-4123-8456-123456789abc' },
    { ...pending, resetGeneration: undefined },
    { ...pending, state: 'recovery' as const },
    { ...pending, unavailable: true },
    { ...pending, state: 'checking' as const },
    { ...pending, stage: 'resetting' as const },
  ]) {
    const tracker = new ResetAuthorization();
    expect(tracker.observe(pending, 0)).not.toBe(true);
    expect(tracker.observe(snapshot, 15_000)).toBe(false);
    expect(tracker.observe(snapshot, 30_000)).toBe(false);
    expect(tracker.observe(pending, 31_000)).not.toBe(true);
  }
});

test('a sustained uncommitted reset can ask for authorization only once per interruption', () => {
  const tracker = new ResetAuthorization();
  expect(tracker.observe(pending, 0)).toBeUndefined();
  expect(tracker.observe(pending, 14_999)).toBeUndefined();
  expect(tracker.observe(pending, 15_000)).toBe(true);
  expect(tracker.observe({ ...pending, unavailable: true }, 20_000)).toBeUndefined();
  expect(tracker.observe({ ...pending, state: 'checking' }, 30_000)).toBeUndefined();
  expect(tracker.observe(pending, 45_000)).toBeUndefined();
  expect(tracker.observe({ ...pending, state: 'idle' }, 50_000)).toBe(false);
});
