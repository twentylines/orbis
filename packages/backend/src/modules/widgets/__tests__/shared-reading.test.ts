import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { type Contents, NotAsked, NotAvailable, PlainFailure, SharedReading } from '../shared-reading';

const good = (value: number): Contents => ({ values: { 'cpu.percent': value }, lists: {} });
const load = vi.fn<() => Promise<Contents>>();
const reading = (every = 60) => new SharedReading(every, load, (error) => (error instanceof PlainFailure ? error.message : 'It broke.'));

beforeEach(() => {
  vi.useFakeTimers({ now: 1_800_000_000_000 });
  load.mockReset();
});
afterEach(() => vi.useRealTimers());

it('asks the source once for everybody who looks at the same time, and once per turn', async () => {
  let finish: (contents: Contents) => void = () => undefined;
  load.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  const shared = reading();
  const viewers = [shared.read(), shared.read(), shared.read()];
  finish(good(1));
  expect((await Promise.all(viewers)).map(({ values }) => values['cpu.percent'])).toEqual([1, 1, 1]);
  vi.advanceTimersByTime(30_000);
  expect(await shared.read()).toMatchObject({ state: 'ready', at: 1_800_000_000_000 });
  expect(load).toHaveBeenCalledOnce();
  load.mockResolvedValue(good(2));
  vi.advanceTimersByTime(30_000);
  expect(await shared.read()).toMatchObject({ state: 'ready', values: { 'cpu.percent': 2 } });
  expect(load).toHaveBeenCalledTimes(2);
});

it('does nothing at all while nobody looks', async () => {
  load.mockResolvedValue(good(1));
  await reading().read();
  expect(vi.getTimerCount()).toBe(0);
  await vi.advanceTimersByTimeAsync(24 * 3_600_000);
  expect(load).toHaveBeenCalledOnce();
});

it('keeps the last good values for a while and says why they are old, then only says why', async () => {
  const shared = reading();
  load.mockResolvedValueOnce(good(7));
  await shared.read();
  load.mockRejectedValue(new PlainFailure('The disk is away.'));
  vi.advanceTimersByTime(60_000);
  expect(await shared.read()).toMatchObject({ state: 'stale', reason: 'The disk is away.', at: 1_800_000_000_000, values: { 'cpu.percent': 7 } });
  vi.advanceTimersByTime(3_600_000);
  expect(await shared.read()).toMatchObject({ state: 'failed', reason: 'The disk is away.', values: {} });
  load.mockResolvedValueOnce(good(8));
  vi.advanceTimersByTime(60_000);
  const back = await shared.read();
  expect(back).toMatchObject({ state: 'ready', values: { 'cpu.percent': 8 } });
  expect(back.reason).toBeUndefined();
});

it('waits a moment after a failure, however many ask', async () => {
  const shared = reading();
  load.mockRejectedValue(new Error('secret detail'));
  expect(await shared.read()).toMatchObject({ state: 'failed', reason: 'It broke.' });
  for (let count = 0; count < 20; count++) await shared.read();
  expect(load).toHaveBeenCalledOnce();
});

it('never asks an approved address more often than approved, not after a failure either', async () => {
  const day = 86_400;
  const shared = new SharedReading(day, load, (error) => (error as Error).message, true);
  load.mockRejectedValue(new PlainFailure('It was asked too often.'));
  await shared.read();
  vi.advanceTimersByTime(day * 1000 - 1);
  expect(await shared.read()).toMatchObject({ state: 'failed', reason: 'It was asked too often.' });
  expect(load).toHaveBeenCalledOnce();
  load.mockRejectedValue(new NotAsked('The app is not running.'));
  vi.advanceTimersByTime(1);
  await shared.read();
  load.mockResolvedValue(good(1));
  vi.advanceTimersByTime(60_000);
  expect(await shared.read()).toMatchObject({ state: 'ready' });
  vi.advanceTimersByTime(day * 1000 - 1);
  await shared.read();
  expect(load).toHaveBeenCalledTimes(3);
});

it('tells what a server does not have apart from what is broken', async () => {
  load.mockRejectedValue(new NotAvailable('Neither tool is installed.'));
  expect(await reading().read()).toMatchObject({ state: 'unavailable', reason: 'Neither tool is installed.', values: {}, lists: {} });
});
