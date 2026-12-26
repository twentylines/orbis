import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { LaneSource } from './lane-source';
import { useMemoryLane } from './use-memory-lane';

type History = NonNullable<LaneSource['history']>;
afterEach(cleanup);
const history = (run: { id: string; status: string; message?: string } | null) => ({ moments: [], restore: null, run }) as unknown as History;

async function adding(addMoment: LaneSource['addMoment']) {
  const source = {
    history: history(null),
    operator: true,
    proof: { restore: false, files: false, code: false },
    check: vi.fn(async () => ({ moment: 'one', app: null, path: null, until: Date.now() + 60_000 })),
    goBack: vi.fn(async () => undefined),
    cancel: vi.fn(async () => undefined),
    addMoment,
  };
  const view = renderHook((given: LaneSource) => useMemoryLane(given, { onLeave: () => undefined }), {
    initialProps: source as unknown as LaneSource,
  });
  const now = (run: Parameters<typeof history>[0]) => view.rerender({ ...source, history: history(run) } as unknown as LaneSource);
  act(() => view.result.current.openPutBack({ moment: 'one', app: null, path: null } as never));
  await act(() => view.result.current.runCheck());
  expect(view.result.current.sheet?.step).toBe('ready');
  return { ...source, now, lane: () => view.result.current };
}

it('goes back only after the moment that was added first has succeeded', async () => {
  const { goBack, lane, now } = await adding(async () => history({ id: 'a', status: 'running' }));
  await act(() => lane().confirm());
  expect(goBack).not.toHaveBeenCalled();
  await act(async () => now({ id: 'a', status: 'succeeded' }));
  expect(goBack).toHaveBeenCalledOnce();
});

it.each([
  ['failed', { id: 'a', status: 'failed', message: 'The disk is full.' }, 'The disk is full.'],
  ['cancelled', { id: 'a', status: 'cancelled' }, 'The new moment could not be added.'],
  ['unknown', null, 'The new moment could not be added.'],
])('does not go back when the first answer already says that the moment is %s', async (_state, run, reason) => {
  const { goBack, lane } = await adding(async () => history(run));
  await act(() => lane().confirm());
  expect(goBack).not.toHaveBeenCalled();
  expect(lane().sheet).toMatchObject({ step: 'refused', reason });
});

it('does not go back once Stop was pressed, although the moment still succeeds', async () => {
  const { goBack, cancel, lane, now } = await adding(async () => history({ id: 'a', status: 'running' }));
  cancel.mockReturnValue(new Promise(() => undefined));
  await act(() => lane().confirm());
  await act(async () => void lane().stopAdding());
  await act(async () => now({ id: 'a', status: 'succeeded' }));
  expect(cancel).toHaveBeenCalledExactlyOnceWith('a');
  expect(goBack).not.toHaveBeenCalled();
});

it('stops a moment that begins only after Stop was pressed', async () => {
  const begun = Promise.withResolvers<History>();
  const { goBack, cancel, lane } = await adding(() => begun.promise);
  await act(async () => void lane().confirm());
  await act(() => lane().stopAdding());
  await act(async () => begun.resolve(history({ id: 'a', status: 'running' })));
  expect(cancel).toHaveBeenCalledExactlyOnceWith('a');
  expect(goBack).not.toHaveBeenCalled();
});
