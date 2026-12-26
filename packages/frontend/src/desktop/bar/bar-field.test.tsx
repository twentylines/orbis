import { act, cleanup, fireEvent, render, renderHook } from '@testing-library/react';
import { useLayoutEffect } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { AskNews } from '../ask-bar';
import { BarFieldFace, useFieldFace } from './bar-field-face';
import { RollText } from './roll-text';

vi.mock('@/modules/ask/ask-mark', () => ({ AskMark: ({ lit }: { lit: boolean }) => <i data-testid="mark" data-lit={lit} /> }));
beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});
const working: AskNews = { text: 'Reading Immich log', working: true, since: 0 };
const ready: AskNews = { text: 'Answer ready', working: false };
const face = (news: AskNews | undefined, open = false) =>
  renderHook(({ one, isOpen }: { one: AskNews | undefined; isOpen: boolean }) => useFieldFace(one, isOpen, 'Search or ask'), {
    initialProps: { one: news, isOpen: open },
  });

it('announces an answer for two seconds with the resting mark and nothing beside it', () => {
  const { result, rerender } = face(working);
  expect(result.current).toMatchObject({ text: 'Reading Immich log', mark: true, lit: true, since: 0 });
  rerender({ one: ready, isOpen: false });
  expect(result.current).toEqual({ text: 'Answer ready', quiet: false, mark: true, lit: false, side: undefined, since: undefined });
  act(() => vi.advanceTimersByTime(2000));
  expect(result.current).toMatchObject({ text: 'Search or ask', mark: false });
});

it('goes from the last step straight to the answer', () => {
  const shown: string[] = [];
  const Field = ({ news }: { news: AskNews }) => {
    const { text } = useFieldFace(news, false, 'Search or ask');
    useLayoutEffect(() => {
      shown.push(text);
    });
    return null;
  };
  const { rerender } = render(<Field news={working} />);
  rerender(<Field news={ready} />);
  expect([...new Set(shown)]).toEqual(['Reading Immich log', 'Answer ready']);
});

it('does not announce an answer that was read in the card', () => {
  const { result, rerender } = face(undefined, true);
  rerender({ one: ready, isOpen: false });
  expect(result.current.text).toBe('Search or ask');
});

it('counts the time and has no dot', () => {
  vi.setSystemTime(12_400);
  const { container } = render(<BarFieldFace text="Reading Immich log" quiet={false} mark lit since={0} />);
  expect(container.querySelector('.bar-face-side')?.textContent).toBe('12 s');
  act(() => vi.advanceTimersByTime(60_000));
  expect(container.querySelector('.bar-face-side')?.textContent).toBe('1 min 12 s');
  expect(container.querySelector('[class*="dot"]')).toBeNull();
});

it('rolls a new step in while the old one leaves, inside one line that stays', () => {
  const { container, rerender } = render(<RollText text="Reading Immich log" />);
  const line = container.querySelector('.bar-roll');
  expect(line?.children).toHaveLength(1);
  rerender(<RollText text="Checking backups" />);
  expect(container.querySelector('.bar-roll')).toBe(line);
  expect(line?.querySelector('.bar-roll-out')?.textContent).toBe('Reading Immich log');
  expect(line?.querySelector('.bar-roll-in')?.textContent).toBe('Checking backups');
  rerender(<RollText text="Checking disks" />);
  expect(line?.children).toHaveLength(2);
  expect(line?.querySelector('.bar-roll-out')?.textContent).toBe('Checking backups');
  const out = line?.querySelector('.bar-roll-out') as Element;
  fireEvent(out, new Event('webkitAnimationEnd', { bubbles: true }));
  expect(line?.textContent).toBe('Checking disks');
});
