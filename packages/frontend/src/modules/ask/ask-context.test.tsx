import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { AskContext } from './ask-context';

const context = { used: 18_000, size: 200_000, compactsAt: 65_536 };
const show = (props: Partial<Parameters<typeof AskContext>[0]> = {}) => (
  <AskContext context={context} open busy={false} compacting={false} onOpen={() => undefined} onCompact={() => undefined} {...props} />
);
beforeEach(() => void vi.useFakeTimers());
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

test('compacting keeps the old number until the work is done, then counts to the new one and folds up', () => {
  const onCompact = vi.fn();
  const onOpen = vi.fn();
  const view = render(show({ onCompact, onOpen }));
  fireEvent.click(screen.getByRole('button', { name: 'Compact' }));
  expect(onCompact).toHaveBeenCalledTimes(1);
  view.rerender(show({ compacting: true, busy: true, context: { ...context, used: 6000 }, onOpen }));
  act(() => void vi.advanceTimersByTime(3000));
  expect(screen.getByText('18k of 200k')).toBeTruthy();
  expect(onOpen).not.toHaveBeenCalled();
  view.rerender(show({ context: { ...context, used: 6000 }, onOpen }));
  act(() => void vi.advanceTimersByTime(1000));
  act(() => void vi.advanceTimersByTime(1400));
  expect(screen.getByText('6k of 200k')).toBeTruthy();
  act(() => void vi.advanceTimersByTime(400));
  expect(onOpen).toHaveBeenCalledWith(false);
});
