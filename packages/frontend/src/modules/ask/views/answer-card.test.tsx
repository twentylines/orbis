import { sizesIn } from '@runtipi/common/schemas/theme/answer-format';
import type { AssistantView } from '@runtipi/common/schemas/assistant';
import { type AnswerData, answerSource } from '@runtipi/common/schemas/theme/answer-kinds';
import { readAnswerView } from '@runtipi/common/schemas/theme/answer-view';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { AnswerCard } from './answer-card';
import { folderName } from './view-data';

const pressed = vi.hoisted(() => vi.fn());
vi.mock('@/modules/widgets/template-actions', () => ({
  useTemplateActions: () => ({ press: (action: object) => () => pressed(action), question: null }),
}));
vi.mock('@/desktop/preferences', () => ({ useDesktopPreferences: () => ({ preferences: { appearance: { timeFormat: '24h' } } }) }));
vi.mock('@/components/app-logo/app-logo', () => ({ AppLogo: () => null }));
afterEach(() => {
  cleanup();
  pressed.mockClear();
});

const GB = 1024 ** 3;
function part<Kind extends keyof AnswerData>(kind: Kind, data: AnswerData[Kind], types?: Record<string, string>, title = 'Title'): AssistantView {
  const { view } = readAnswerView(answerSource(kind, data, types));
  if (!view) throw new Error('no view');
  return { type: 'view', id: 'one', title, at: 1, view };
}
const show = (view: AssistantView, onReply = vi.fn()) => render(<AnswerCard part={view} onReply={onReply} />);

test('writes every size of a view in one unit', () => {
  const size = sizesIn([1360 * GB, 41 * GB]);
  expect([size(1360 * GB), size(41 * GB)]).toEqual([
    { number: '1,360', unit: 'GB' },
    { number: '41', unit: 'GB' },
  ]);
  expect(folderName('/home/anna/.local/share/Trash')).toBe('Trash');
  expect(folderName('/home/anna/projects/films')).toBe('projects/films');
});

test('offers one action for an app that needs somebody and only counts the others', () => {
  show(
    part('apps', {
      running: 1,
      rows: [
        { title: 'Films', icon: 'films:store', level: 'error', state: 'Stopped', line: 'Port 8096 is taken.', action: 'start' },
        { title: 'Photos', icon: 'photos:store', level: 'success', state: 'Running' },
      ],
    }),
  );
  expect(screen.getByText('Port 8096 is taken.')).toBeTruthy();
  expect(screen.getByText('1 running')).toBeTruthy();
  expect(screen.getAllByRole('button')).toHaveLength(1);
  fireEvent.click(screen.getByRole('button', { name: 'Start Films' }));
  expect(pressed).toHaveBeenCalledWith({ action: 'start-app', target: 'films:store' });
});

test('shows what runs without its state, and opens only apps of this server', () => {
  const data = {
    running: 2,
    only: 'running' as const,
    rows: [
      { title: 'Photos', icon: 'photos:store', level: 'success' as const, state: 'Running' },
      { title: 'whoami', icon: 'container', level: 'success' as const, state: 'Running', line: 'Docker' },
    ],
  };
  const view = show(part('apps', data));
  expect(screen.getAllByRole('listitem').map((row) => row.textContent)).toEqual(['Photos', 'whoamiDocker']);
  fireEvent.click(screen.getByRole('button', { name: 'Open Photos' }));
  expect(pressed).toHaveBeenCalledWith({ action: 'open-app', target: 'photos:store' });
  view.rerender(<AnswerCard part={part('apps', { ...data, place: 'Hades' })} onReply={vi.fn()} />);
  expect(screen.getByText(/running on Hades/)).toBeTruthy();
  expect(screen.queryByRole('button')).toBeNull();
});

test('keeps the same element while its numbers are read, without words or buttons to reach', () => {
  const full = part('bars', { rows: [{ title: 'Photos', value: 12, share: 100 }] }, { 'rows.value': 'percent' }, 'Processor by app');
  const waiting: AssistantView = { ...full, isPending: true, view: { ...full.view, nodes: [], values: {}, lists: {} } };
  const view = show(waiting);
  const card = screen.getByRole('region', { name: 'Processor by app' });
  expect(card.getAttribute('aria-busy')).toBe('true');
  expect(screen.getByRole('status').textContent).toBe('Reading processor by app');
  expect(within(card).queryAllByRole('listitem')).toHaveLength(0);
  view.rerender(<AnswerCard part={full} onReply={vi.fn()} />);
  expect(screen.getByRole('region', { name: 'Processor by app' })).toBe(card);
  expect(within(card).getAllByRole('listitem')).toHaveLength(1);
  expect(card.textContent).toContain('12%');
});

test('opens a server that answers, and none that is away', () => {
  const about = { name: 'Hades', url: 'http://10.0.0.3/', address: '10.0.0.3', rows: [] };
  const view = show(part('server', { ...about, level: 'success', state: 'Online', latency: 3, cpu: 6.4 }));
  expect(screen.getByRole('link', { name: 'Open Hades' }).getAttribute('href')).toBe('http://10.0.0.3/');
  expect(screen.getByRole('img', { name: 'Processor 6%' })).toBeTruthy();
  view.rerender(<AnswerCard part={part('server', { ...about, level: 'error', state: 'Offline' })} onReply={vi.fn()} />);
  expect(screen.queryByRole('link')).toBeNull();
  expect(screen.queryByRole('img')).toBeNull();
});

test('asks to take changes back in words', () => {
  const onReply = vi.fn();
  show(part('changes', { rows: [{ title: 'Port', before: '80', after: '8080' }], button: 'Undo', reply: 'Take these changes back' }), onReply);
  fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
  expect(onReply).toHaveBeenCalledWith('Take these changes back');
});

test('leaves none of its empty rows behind, and shows two rows of the same name', () => {
  const full = part('apps', { running: 0, rows: [{ title: 'Films', icon: 'films:store', level: 'error', state: 'Stopped', action: 'start' }] });
  const view = show({ ...full, isPending: true, view: { ...full.view, nodes: [], values: {}, lists: {} } });
  view.rerender(<AnswerCard part={full} onReply={vi.fn()} />);
  expect(screen.getAllByRole('listitem').map((row) => row.querySelector('b')?.textContent)).toEqual(['FilmsStopped']);
  const again = { title: 'Port', before: '80', after: '8080' };
  view.rerender(<AnswerCard part={part('changes', { rows: [again, { ...again, after: '9090' }] })} onReply={vi.fn()} />);
  expect(screen.getAllByRole('listitem')).toHaveLength(2);
});

test('keeps the size of tiny storage rows without drawing a zero bar or rounding a nearly empty disk to zero', () => {
  const { container } = show({
    type: 'view',
    id: 'one',
    title: 'Main disk',
    at: 1,
    view: {
      kind: 'storage',
      nodes: [],
      data: [],
      types: { values: {}, lists: {} },
      values: { 'own.total': 100 * GB, 'own.used': 40 * GB, 'own.free': 60 * GB },
      lists: {
        'own.rows': [
          { title: 'Docker images', used: 40 * GB - 24576 },
          { title: '3 smaller categories', used: 24576 },
        ],
        'own.disks': [{ title: '/media', used: 1024, total: 50 * GB }],
      },
    },
  });
  expect(screen.getByText('Docker images')).toBeTruthy();
  expect(screen.getByText('3 smaller categories').closest('li')?.textContent).toContain('<1 GB');
  expect(container.querySelectorAll('.view-track')).toHaveLength(1);
  expect(screen.getByRole('img', { name: '<1% used' })).toBeTruthy();
});
