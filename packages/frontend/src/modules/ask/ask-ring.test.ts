import type { AssistantMessage } from '@runtipi/common/schemas/assistant';
import { describe, expect, it } from 'vitest';
import { moveLight, pulseLasts, type RingPulse, type RingState } from './ask-ring';
import { endOf, seenIn, type RingScene } from './use-ring';

const rest = { time: 0, front: 0, power: 0, sides: 0, bleed: 0, width: 14, travel: 1, done: 0, failed: 0 };
const run = (light: typeof rest, seconds: number, state?: RingState, kind?: RingPulse['kind'], from = 0) => {
  let goesOn = true;
  for (let at = 0; at < seconds; at += 1 / 60) goesOn = moveLight(light, 1 / 60, state, kind && { kind, since: from + at });
  return goesOn;
};

describe('the light of the ring', () => {
  it('goes all the way round while Orbis works', () => {
    const light = { ...rest };
    run(light, 2, 'works');
    expect(light).toMatchObject({ sides: 0, bleed: 0 });
    expect(light.power).toBeGreaterThan(0.85);
    expect(light.travel).toBeGreaterThan(0.95);
  });

  it('keeps to both ends and bleeds outwards while it waits, and closes again afterwards', () => {
    const light = { ...rest };
    run(light, 2, 'works');
    run(light, 2, 'waits');
    expect(light.sides).toBeGreaterThan(0.95);
    expect(light.bleed).toBeGreaterThan(0.5);
    expect(light.travel).toBeLessThan(0.05);
    run(light, 2, 'works');
    expect(light.sides).toBeLessThan(0.05);
    expect(light.bleed).toBeLessThan(0.05);
  });

  it('starts at the ends when a conversation that waits is opened', () => {
    const light = { ...rest };
    run(light, 1 / 60, 'waits');
    expect(light.sides).toBe(1);
    expect(light.front).toBe(1.2);
  });

  it('turns green once and goes out', () => {
    const light = { ...rest };
    run(light, 2, 'works');
    run(light, 0.5, undefined, 'done');
    expect(light.done).toBeGreaterThan(0.9);
    expect(light.bleed).toBeGreaterThan(0.7);
    run(light, pulseLasts.done - 0.5, undefined, 'done', 0.5);
    expect(run(light, 1.5)).toBe(false);
    expect(light.failed).toBe(0);
  });

  it('turns red for a moment and goes on working', () => {
    const light = { ...rest };
    run(light, 2, 'works');
    run(light, 0.4, 'works', 'failed');
    expect(light.failed).toBeGreaterThan(0.9);
    run(light, pulseLasts.failed, 'works', 'failed', 0.4);
    expect(run(light, 1, 'works')).toBe(true);
    expect(light.failed).toBeLessThan(0.05);
    expect(light.power).toBeGreaterThan(0.85);
  });
});

const scene = (state: AssistantMessage['state'], actions: string[] = [], more: Partial<RingScene> = {}): RingScene => ({
  id: 'one',
  isActive: state === 'running',
  problem: undefined,
  latest: {
    id: 'answer',
    role: 'assistant',
    state,
    at: 0,
    parts: actions.map((one, index) => ({ type: 'action', id: `${index}`, state: one })),
  } as unknown as AssistantMessage,
  ...more,
});
const reported = (before: RingScene, now: RingScene) => endOf(seenIn(before), now);

describe('what the ring reports', () => {
  it('reports how an answer ended', () => {
    expect(reported(scene('running'), scene('done'))).toBe('done');
    expect(reported(scene('running'), scene('failed'))).toBe('failed');
    expect(reported(scene('running'), scene('stopped'))).toBeUndefined();
    expect(reported(scene('running'), scene('running'))).toBeUndefined();
    expect(reported(scene('done', [], { id: null, isActive: true, latest: undefined }), scene('done'))).toBe('done');
    expect(reported(scene('done', [], { isActive: true }), scene('done', [], { problem: 'No network' }))).toBe('failed');
  });

  it('reports a failed action while the answer goes on, also one that was never seen running', () => {
    expect(reported(scene('running', ['running']), scene('running', ['failed']))).toBe('failed');
    expect(reported(scene('running'), scene('running', ['failed']))).toBe('failed');
    expect(reported(scene('running', ['failed']), scene('running', ['failed']))).toBeUndefined();
  });

  it('does not call an answer done whose last action failed', () => {
    expect(reported(scene('running', ['failed']), scene('done', ['failed']))).toBeUndefined();
    expect(reported(scene('running', ['failed', 'done']), scene('done', ['failed', 'done']))).toBe('done');
  });

  it('reports an installation that ends after its answer', () => {
    expect(reported(scene('done', ['running']), scene('done', ['done']))).toBe('done');
    expect(reported(scene('done', ['running']), scene('done', ['failed']))).toBe('failed');
  });

  it('is silent when another conversation is opened', () => {
    expect(reported(scene('running'), scene('done', ['failed'], { id: 'two' }))).toBeUndefined();
    expect(reported(scene('done', [], { latest: undefined }), scene('done', ['failed']))).toBeUndefined();
  });
});
