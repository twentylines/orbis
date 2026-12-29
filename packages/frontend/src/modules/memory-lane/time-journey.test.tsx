import { act, render } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Journey } from './journey';
import { longDate } from './lane-words';
import { TimeJourney } from './time-journey';
import { TimeSpace, type SpaceFrame } from './time-space';

const day = 86_400_000;
const today = new Date(2026, 11, 29, 12).getTime();
const times = [today, today - day, today - 2 * day, today - 4 * day];
const passed: (number | null)[] = [];
const drawn: SpaceFrame[] = [];
let clock = 0;
let frames = new Map<number, FrameRequestCallback>();

function Flight(over: { phase: Journey['phase']; progress: number; reduced?: boolean; ready?: boolean; start?: 'moment' | 'way' }) {
  return (
    <TimeJourney
      slot={{ w: 1000, h: 600 }}
      phase={over.phase}
      progress={over.progress}
      times={times}
      to={3}
      reduced={over.reduced ?? false}
      ready={() => over.ready ?? true}
      pointer={() => [0, 0]}
      onPass={(at) => passed.push(at)}
      start={over.start ?? 'moment'}
      destination={<i data-was />}
      present={<i data-now />}
    >
      {(shown, landed) => <output>{landed ? 'landed' : shown}</output>}
    </TimeJourney>
  );
}
const run = (seconds: number) =>
  act(() => {
    for (let at = 0; at < seconds * 60; at++) {
      clock += 1000 / 60;
      const due = [...frames.values()];
      frames = new Map();
      for (const frame of due) frame(clock);
    }
  });
const said = () => document.querySelector('output')?.textContent;
const box = (selector: string) => document.querySelector<HTMLElement>(selector)?.closest<HTMLElement>('.ml-j-window')?.style;

beforeEach(() => {
  let id = 0;
  clock = 0;
  frames = new Map();
  passed.length = 0;
  drawn.length = 0;
  vi.spyOn(performance, 'now').mockImplementation(() => clock);
  vi.stubGlobal('requestAnimationFrame', (frame: FrameRequestCallback) => {
    frames.set(++id, frame);
    return id;
  });
  vi.stubGlobal('cancelAnimationFrame', (gone: number) => frames.delete(gone));
  vi.spyOn(TimeSpace, 'on').mockReturnValue({ resize() {}, draw: (frame: SpaceFrame) => drawn.push(frame) } as unknown as TimeSpace);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('goes no further than the server and only finishes the logo once it is done', () => {
  const { rerender } = render(<Flight phase="travelling" progress={0.4} />);
  run(12);
  expect(said()).toBe('40');
  expect(passed.at(-1)).toBeCloseTo(1.2, 1);
  expect(drawn.at(-1)?.form).toBeLessThan(0.5);
  expect(box('[data-was]')?.visibility).toBe('hidden');
  expect(frames.size).toBe(1);

  rerender(<Flight phase="arrived" progress={1} />);
  run(8);
  expect(said()).toBe('landed');
  expect(passed.at(-1)).toBe(3);
  const stands = drawn.filter(({ form, turn }) => form > 0.999 && Math.abs(turn) < 0.01);
  expect(stands.length).toBeGreaterThan(20);
  expect(box('[data-was]')).toMatchObject({ visibility: 'visible', opacity: '1', transform: 'none' });
  expect(document.querySelector('.ml-j-day [data-on]')?.textContent).toBe(longDate(today - 4 * day));
  expect(frames.size).toBe(0);
});

it('takes the mark of the timeline back to now before it leaves, and never jumps', () => {
  render(<Flight phase="travelling" progress={0.9} />);
  run(5);
  const marks = passed.filter((at): at is number => at !== null);
  expect(marks[0]).toBeCloseTo(3, 1);
  expect(Math.min(...marks)).toBeCloseTo(0, 2);
  expect(Math.max(...marks.slice(1).map((at, index) => Math.abs(at - (marks[index] ?? at))))).toBeLessThan(0.2);
});

it('drifts back and brings the present when the server undoes the restore', () => {
  const { rerender } = render(<Flight phase="travelling" progress={0.6} />);
  run(6);
  rerender(<Flight phase="failed" progress={0} />);
  run(8);
  expect(said()).toBe('landed');
  expect(passed.at(-1)).toBeCloseTo(0, 1);
  expect(box('[data-now]')).toMatchObject({ visibility: 'visible', opacity: '1' });
  expect(box('[data-was]')?.visibility).toBe('hidden');
});

it('waits for the popup and for the window to rest in its place', () => {
  const { rerender } = render(<Flight phase="waiting" progress={0} />);
  run(0.1);
  expect(frames.size).toBe(0);
  expect(document.querySelector('.ml-j-frame')).not.toHaveAttribute('data-ready');
  rerender(<Flight phase="travelling" progress={0} ready={false} />);
  run(1);
  expect(box('[data-was]')).toMatchObject({ transform: 'none', opacity: '1' });
  expect(document.querySelector('.ml-j-frame')).not.toHaveAttribute('data-ready');
  rerender(<Flight phase="travelling" progress={0} />);
  run(2);
  expect(document.querySelector('.ml-j-frame')).toHaveAttribute('data-ready');
  expect(box('[data-was]')?.visibility).toBe('hidden');
});

it.each([
  ['with less motion', true],
  ['where the browser cannot draw the galaxy', false],
])('stands still %s, but tells the same', (_, reduced) => {
  if (!reduced) vi.mocked(TimeSpace.on).mockReturnValue(null);
  const { rerender } = render(<Flight phase="travelling" progress={0.5} reduced={reduced} />);
  run(0.5);
  expect(said()).toBe('50');
  expect(Number(box('[data-was]')?.opacity)).toBeLessThan(0.3);
  expect(drawn).toEqual([]);
  expect(frames.size).toBe(0);
  rerender(<Flight phase="arrived" progress={1} reduced={reduced} />);
  run(0.5);
  expect(said()).toBe('landed');
  expect(box('[data-was]')).toMatchObject({ opacity: '1', transform: 'none' });
});

it('is there at once when the restore ended before the lane opened', () => {
  render(<Flight phase="arrived" progress={1} start="way" />);
  run(0.1);
  expect(said()).toBe('landed');
  expect(box('[data-was]')).toMatchObject({ visibility: 'visible', opacity: '1' });
});
