import type { TaskRecord } from '@runtipi/common/schemas/task-history';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeAll, expect, test, vi } from 'vitest';
import { expectStates, part, parts, shows } from '@/tests/theme-parts';
import { DesktopTaskPanel } from './desktop-task-panel';
import { taskSections, type TaskSection } from './task-sections';
import { PageFrameContext } from './page-frame';
import { PageArrangementsContext, type PageArrangement } from './page-modules';

vi.mock('./task-try-again', () => ({ TaskTryAgain: () => null }));
vi.mock('./motion-preferences', () => ({ useReducedMotion: () => true, useReducedTransparency: () => true }));
beforeAll(() => {
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  Element.prototype.scrollIntoView = () => undefined;
});
afterEach(cleanup);

const task = (id: number, name: string, status: TaskRecord['status']): TaskRecord => ({
  id: `00000000-0000-4000-8000-00000000000${id}`,
  appUrn: `${name}:store` as TaskRecord['appUrn'],
  action: 'update',
  status,
  createdAt: '2026-11-13T00:00:00Z',
  updatedAt: '2026-11-13T00:00:00Z',
  startedAt: null,
  finishedAt: null,
});
const tasks = [task(1, 'photos', 'running'), task(2, 'mail', 'failed'), task(3, 'music', 'succeeded')];
const nothing = () => undefined;

function Page({ arrangement, start = null, only, surface = 'page' }: Setup) {
  const [section, setSection] = useState<string | null>(start);
  const frame = only === undefined ? null : { wide: true, categories: 'windows' as const, only, inUse: () => true };
  return (
    <MemoryRouter>
      <PageFrameContext.Provider value={frame}>
        <PageArrangementsContext.Provider value={arrangement ? { tasks: arrangement } : {}}>
          <DesktopTaskPanel
            surface={surface}
            section={section}
            onSection={setSection}
            tasks={tasks}
            loading={false}
            failed={false}
            storageUnavailable={false}
            pendingRequests={0}
            criticalUpdate={false}
            retry={nothing}
            close={nothing}
          />
        </PageArrangementsContext.Provider>
      </PageFrameContext.Provider>
    </MemoryRouter>
  );
}
type Setup = { arrangement?: PageArrangement; start?: TaskSection | null; only?: string; surface?: 'page' | 'panel' };

/** Shows the given modules in place and a button for each of the others. */
const placing = (...inside: string[]): PageArrangement => ({
  shows: (id) => inside.includes(id),
  View: ({ modules, open }) => (
    <div data-testid="arranged">
      {modules.map(({ id, label, render }) =>
        inside.includes(id) ? (
          <div key={id} data-module={id}>
            {render()}
          </div>
        ) : (
          <button key={id} type="button" onClick={() => open?.(id)}>
            Open {label}
          </button>
        ),
      )}
    </div>
  ),
});
const titles = () => parts('list.item.label').map((label) => label.textContent);

test('the page and the panel show the same modules in the same order', () => {
  const view = render(<Page />);
  const page = titles();
  expect(page).toEqual(['Update photos', 'Update mail', 'Update music']);
  expect(parts('section.title').map((title) => title.textContent)).toEqual(['Operations', 'Running1', 'Needs attention1', 'Recent activity1']);
  expect(part('page.main').contains(part('list'))).toBe(true);
  expect(view.container.querySelector('[data-module], [data-testid]')).toBeNull();
  cleanup();
  render(<Page surface="panel" arrangement={placing()} />);
  expect(titles()).toEqual(page);
  expect(parts('page.main')).toHaveLength(0);
  expect(part('popover.title').textContent).toBe('Task centre');
});

test('category, category.label and category.detail of the summary', () => {
  render(<Page />);
  const [running, attention, history] = parts('category');
  if (!running || !attention || !history) throw new Error('Three categories belong in the summary.');
  expect([running, attention, history].map((category) => category.dataset.page)).toEqual(['tasks.running', 'tasks.attention', 'tasks.history']);
  expect(part('category.label', history).textContent).toBe('History');
  expect(part('category.detail', history).textContent).toBe('2');
  expectStates('category', attention);
  fireEvent.click(attention);
  expectStates('category', attention, 'selected');
  expect(titles()).toEqual(['Update mail']);
});

test('list.item, status, facts and page.detail', () => {
  render(<Page />);
  const [running, failed, done] = parts('list.item');
  if (!running || !failed || !done) throw new Error('Three operations belong in the list.');
  expectStates('list.item', running, 'busy');
  expectStates('list.item', failed, 'failed');
  expect(shows(done, 'success')).toBe(true);
  expect(part('list.item.icon', failed).getAttribute('aria-hidden')).toBe('true');
  expect(part('list.item.detail', failed).textContent).toContain('Failed');
  expect(parts('page.detail')).toHaveLength(0);
  fireEvent.click(screen.getByRole('button', { name: /^Update mail/ }));
  const detail = part('page.detail');
  expect(part('section.title', detail).textContent).toBe('Update mail');
  expectStates('status', part('status', detail), 'failed');
  expect(part('facts.name', part('facts', detail)).textContent).toBe('Application or service');
  expect(part('facts.value', part('facts', detail)).textContent).toBe('mail');
  expect(part('button.label', detail).textContent).toBe('Back to activity');
});

test('field and empty', () => {
  render(<Page />);
  fireEvent.change(part('field'), { target: { value: 'no such app' } });
  expect(part('empty').textContent).toContain('No matching operations');
});

test('a theme places modules, and what it only links to opens alone', () => {
  render(<Page arrangement={placing('running', 'history')} />);
  expect(parts('category')).toHaveLength(0);
  expect(titles()).toEqual(['Update photos', 'Update mail', 'Update music']);
  fireEvent.click(screen.getByRole('button', { name: 'Open Needs attention' }));
  expect(titles()).toEqual(['Update mail']);
  expect(part('section').dataset.page).toBe('tasks.attention');
  expect(document.activeElement).toBe(part('section'));
  fireEvent.click(screen.getByRole('button', { name: 'All activity' }));
  expect(screen.getByTestId('arranged')).toBeTruthy();
});

test('an empty module says so where a theme placed it', () => {
  render(<Page arrangement={placing('attention')} />);
  fireEvent.change(part('field'), { target: { value: 'photos' } });
  expect(part('empty').textContent).toBe('No matching operations');
});

test('a window of its own shows one module without a way back', () => {
  render(<Page only="recent" />);
  expect(titles()).toEqual(['Update music']);
  expect(screen.queryByRole('button', { name: 'All activity' })).toBeNull();
  cleanup();
  render(<Page only="unknown" />);
  expect(part('empty').textContent).toBe('This is not available here.');
});

test.each(taskSections)('the address opens $id', ({ id, view }) => {
  render(<Page start={id} />);
  expect(titles()).toHaveLength(view === 'recent' ? 3 : view === 'history' ? 2 : 1);
});
