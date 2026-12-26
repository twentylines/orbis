import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { BarTask } from './bar-tasks';
import { TaskIsland, listHeight, rowOpacity } from './task-island';

const state = vi.hoisted(() => ({ rows: [] as BarTask[], head: null as BarTask | null, dismiss: vi.fn(), still: false }));
vi.mock('./use-bar-tasks', () => ({ useBarTasks: () => state }));
vi.mock('../motion-setting', () => ({ prefersReducedMotion: () => state.still }));
const cluster = vi.hoisted(() => ({ data: { localId: 'here' }, select: vi.fn() }));
vi.mock('../cluster', () => ({ useOptionalCluster: () => cluster }));
const task = (id: string, tone: BarTask['tone'] = 'running'): BarTask => ({
  id,
  tone,
  icon: 'backup',
  text: `Task ${id}`,
  path: `/tasks?task=${id}`,
});
const Where = () => <output data-testid="where">{useLocation().pathname + useLocation().search}</output>;
const island = () => (
  <MemoryRouter>
    <TaskIsland />
    <Where />
  </MemoryRouter>
);
const show = (...rows: BarTask[]) => Object.assign(state, { rows, head: rows[0] ?? null });

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    },
  );
  Object.assign(state, { rows: [], head: null, still: false, dismiss: vi.fn() });
  Element.prototype.scrollIntoView = vi.fn();
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('is not there without a task, and fades out in its place when the last one ended', () => {
  const { container, rerender } = render(island());
  const slot = container.querySelector('.bar-tasks');
  expect(slot?.querySelector('button')).toBeNull();
  show(task('a'));
  rerender(island());
  expect(screen.getByRole('button', { name: 'Task a' })).toBeInTheDocument();
  show();
  rerender(island());
  expect(container.querySelector('.bar-tasks')).toBe(slot);
  expect(slot).toHaveAttribute('data-leaving');
  expect(slot?.querySelector('.bar-pill')).toBeInTheDocument();
  act(() => vi.advanceTimersByTime(399));
  expect(slot?.querySelector('.bar-pill')).toBeInTheDocument();
  act(() => vi.advanceTimersByTime(1));
  expect(slot?.querySelector('.bar-pill')).toBeNull();
  expect(slot).not.toHaveAttribute('data-leaving');
});

it('leaves at once with reduced motion', () => {
  state.still = true;
  show(task('a'));
  const { container, rerender } = render(island());
  show();
  rerender(island());
  act(() => vi.advanceTimersByTime(0));
  expect(container.querySelector('.bar-pill')).toBeNull();
});

it('opens a failure and lets it go', () => {
  show(task('a', 'failed'));
  render(island());
  fireEvent.click(screen.getByRole('button', { name: 'Task a' }));
  expect(state.dismiss).toHaveBeenCalledWith('a');
  expect(screen.getByTestId('where')).toHaveTextContent('/tasks?task=a');
});

it('opens several tasks into a list that the keyboard can walk through and leave', () => {
  show(task('a'), task('b'));
  render(island());
  const pill = screen.getByRole('button', { name: '2 tasks. Task a' });
  fireEvent.click(pill);
  const list = screen.getByRole('group', { name: 'Tasks' });
  const [first, second] = list.querySelectorAll('button');
  expect(first).toHaveFocus();
  fireEvent.keyDown(document.activeElement as Element, { key: 'ArrowDown' });
  expect(second).toHaveFocus();
  fireEvent.keyDown(document.activeElement as Element, { key: 'Escape' });
  expect(pill).toHaveAttribute('aria-expanded', 'false');
});

it('draws every row of a long task list fully and keeps the list inside the screen', () => {
  for (let index = 0; index < 14; index++) expect(rowOpacity(index, 1)).toBe(1);
  expect(listHeight(3, 40, 800)).toBe(6 * 2 - 4 + 3 * 44);
  expect(listHeight(14, 40, 500)).toBe(500);
});

it('shows the updates of this server when a local update is opened while another server is chosen', () => {
  cluster.select.mockClear();
  show({ ...task('core'), icon: 'orbis', text: 'Updating Orbis', path: '/updates' });
  render(island());
  fireEvent.click(screen.getByRole('button', { name: 'Updating Orbis' }));
  expect(cluster.select).toHaveBeenCalledWith('here');
  expect(screen.getByTestId('where')).toHaveTextContent('/updates');
  cluster.select.mockClear();
  cleanup();
  show(task('a'));
  render(island());
  fireEvent.click(screen.getByRole('button', { name: 'Task a' }));
  expect(cluster.select).not.toHaveBeenCalled();
});

it('gives the focus back to the pill only once it can be seen again', () => {
  show(task('a'), task('b'));
  render(island());
  const pill = screen.getByRole('button', { name: '2 tasks. Task a' });
  fireEvent.click(pill);
  for (let frame = 0; frame < 60; frame++) act(() => vi.advanceTimersByTime(16));
  const seen: string[] = [];
  const focus = vi.spyOn(pill, 'focus').mockImplementation(() => seen.push(pill.style.visibility));
  fireEvent.keyDown(document.activeElement as Element, { key: 'Escape' });
  for (let frame = 0; frame < 60; frame++) act(() => vi.advanceTimersByTime(16));
  expect(focus).toHaveBeenCalled();
  expect(seen).not.toContain('hidden');
});
