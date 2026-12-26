import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { checkTemplate } from '@runtipi/common/schemas/theme/template';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import type { TaskRecord } from '@runtipi/common/schemas/task-history';
import { catalogueRows, processRows, record } from './page-readings';
import { readKept, usePageState } from './page-state';

vi.mock('../active-look', () => ({ useLook: () => ({ id: 'trial' }) }));
beforeEach(() => localStorage.clear());
afterEach(cleanup);

const { nodes, messages } = checkTemplate('<tabs><tab label="A"><p>a</p></tab><tab label="B"><p>b</p></tab></tabs>', 'page.monitor');
function Page() {
  const { state, view, hidden, setView, togglePart, openTab } = usePageState('monitor', nodes, null);
  const tabs = state.tabs ?? {};
  const [id = '0'] = Object.keys(tabs);
  return (
    <>
      <output>{JSON.stringify({ tab: tabs[Number(id)], view, hidden })}</output>
      <button type="button" onClick={() => setView('list')}>
        view
      </button>
      <button type="button" onClick={() => togglePart('status')}>
        part
      </button>
      <button type="button" onClick={() => openTab(Number(id), 1)}>
        tab
      </button>
    </>
  );
}
const shown = () => JSON.parse(screen.getByRole('status').textContent ?? '');

test('the view and hidden parts of a page stay for the next visit, the tab does not', () => {
  expect(messages).toEqual([]);
  render(<Page />, { wrapper: MemoryRouter });
  expect(shown()).toEqual({ tab: 0, view: 'default', hidden: [] });
  for (const name of ['view', 'part', 'tab']) fireEvent.click(screen.getByText(name));
  expect(shown()).toEqual({ tab: 1, view: 'list', hidden: ['status'] });
  cleanup();
  render(<Page />, { wrapper: MemoryRouter });
  expect(shown()).toEqual({ tab: 0, view: 'list', hidden: ['status'] });
  fireEvent.click(screen.getByText('part'));
  expect(shown().hidden).toEqual([]);
});

test.each(['{', '[]', '{"trial/monitor":7}', '{"trial/monitor":{"view":1,"hidden":"x","folded":[2]}}'])('damaged storage %s is ignored', (text) => {
  localStorage.setItem('orbis-theme-pages-v1', text);
  expect(readKept('trial/monitor').view).toBeUndefined();
  render(<Page />, { wrapper: MemoryRouter });
  expect(shown()).toEqual({ tab: 0, view: 'default', hidden: [] });
});

test('a live line counts a sample once and begins again after a pause', () => {
  const at = (second: number) => new Date(second * 1000).toISOString();
  record('here', at(1), { cpu: 5 });
  record('here', at(1), { cpu: 5 });
  expect(record('here', at(2), { cpu: 7 })).toMatchObject({ count: 2, lines: new Map([['cpu', [5, 7]]]) });
  expect(record('here', at(60), { cpu: 9 }).lines.get('cpu')).toEqual([9]);
});

test('a process in both lists of the host is shown once, as a share of the whole processor', () => {
  const process = { pid: 4, name: 'orbis', cpuPercent: 50, memoryBytes: 10 };
  const data = { available: true, byMemory: [process], byCpu: [process] } as unknown as Parameters<typeof processRows>[0];
  expect(processRows(data, 4)).toEqual([{ id: 'process:4', title: 'orbis', pid: 4, cpu: 12.5, memory: 10 }]);
});

test('the catalogue says what is here and where it comes from, and leaves out what it does not know', () => {
  const app = {
    urn: 'plex:runtipi',
    id: 'plex',
    name: 'Plex',
    short_desc: '',
    categories: ['media', 'music'],
    store: 'runtipi',
    created_at: 0,
  } as unknown as Parameters<typeof catalogueRows>[0][number];
  const rows = (installed: string[]) => catalogueRows([app], new Set(installed), (category) => category.toUpperCase());
  expect(rows([])).toEqual([
    {
      id: 'app:plex:runtipi',
      title: 'Plex',
      icon: 'plex:runtipi',
      category: 'MEDIA',
      categoryId: 'media music',
      source: 'Runtipi',
      installed: false,
      state: 'Not installed',
    },
  ]);
  expect(rows(['app:plex:runtipi'])[0]).toMatchObject({ installed: true, state: 'Installed' });
  const working = new Map([
    ['plex:runtipi', { id: 'a', action: 'install', status: 'running', phase: 'pulling_images', percent: 40 } as unknown as TaskRecord],
  ]);
  expect(catalogueRows([app], new Set(), String, working)[0]).toMatchObject({ busy: true, step: 'Downloading images', percent: 40 });
});
