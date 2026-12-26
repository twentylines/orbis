import type { TaskRecord } from '@runtipi/common/schemas/task-history';
import { checkTemplate } from '@runtipi/common/schemas/theme/template';
import { MutationObserver, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import type { Look } from '../active-look';
import { progressSays, showProgress } from './progress-store';
import { createProgressView } from './progress-view';
import { ProgressWindows } from './progress-windows';

const world = vi.hoisted(() => ({
  tasks: [] as unknown[],
  cancelled: [] as string[],
  pressed: [] as string[],
}));
vi.mock('@/desktop/tasks', () => ({ useTasks: () => ({ data: { tasks: world.tasks } }), taskStates: {} }));
vi.mock('@/context/app-context', () => ({ useAppContext: () => ({ user: { id: 1 } }) }));
vi.mock('@/desktop/preferences', () => ({ useDesktopPreferences: () => ({ preferences: { serverName: 'Attic' } }) }));
vi.mock('@/desktop/app-window-area', () => ({ useAppWindowArea: () => ({ x: 0, y: 0, width: 1280, height: 700 }) }));
vi.mock('@/api-client/sdk.gen', () => ({
  cancelAppJob: async ({ path }: { path: { requestId: string } }) => void world.cancelled.push(path.requestId),
}));
vi.mock('../templates/page-arrangement', () => ({ useFormat: () => String }));
vi.mock('../templates/theme-scope', () => ({
  useThemeScope: (_: unknown, { values }: { values: Record<string, unknown> }) => ({
    types: {
      values: Object.fromEntries(
        Object.entries(values).map(([name, value]) => [name, typeof value === 'boolean' ? 'flag' : name === 'task.percent' ? 'percent' : 'text']),
      ),
      lists: {},
    },
    values: Object.fromEntries(Object.entries(values).filter(([, value]) => value !== undefined)),
    lists: {},
  }),
}));
vi.mock('@/modules/widgets/template-actions', async () => ({
  ShellActionsContext: (await import('react')).createContext({}),
  useTemplateActions: (own: Record<string, () => void>) => ({
    press: ({ action, target }: { action: string; target?: string }) => own[action] ?? (() => void world.pressed.push(`${action} ${target}`)),
    question: null,
  }),
}));

const id = (last: number) => `00000000-0000-4000-8000-00000000000${last}`;
const task = (last: number, more: Partial<TaskRecord> = {}): TaskRecord =>
  ({
    id: id(last),
    appUrn: `app${last}:store`,
    displayName: `App ${last}`,
    action: 'install',
    status: 'running',
    phase: 'pulling_images',
    cancellable: true,
    createdAt: '2026-12-26T10:00:00.000Z',
    updatedAt: '2026-12-26T10:00:00.000Z',
    startedAt: '2026-12-26T10:00:00.000Z',
    finishedAt: null,
    ...more,
  }) as TaskRecord;
const plain = { id: 'hills', windows: true, theme: undefined } as unknown as Look;

let client: QueryClient;
const open = (look = plain) => {
  const element = () => (
    <QueryClientProvider client={client}>
      <ProgressWindows look={{ ...look }} />
    </QueryClientProvider>
  );
  const view = render(element());
  const say = (...tasks: TaskRecord[]) => {
    world.tasks = tasks;
    view.rerender(element());
  };
  return { ...view, say };
};
const begin = (requestId: string) => act(async () => void (await new MutationObserver(client, { mutationFn: async () => ({ requestId }) }).mutate()));
const shown = () => screen.queryAllByRole('region').map((entry) => entry.dataset.progress);
const bar = () => screen.getByRole('progressbar');

beforeEach(() => {
  sessionStorage.clear();
  Object.assign(world, { tasks: [], cancelled: [], pressed: [] });
  client = new QueryClient();
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    },
  );
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

test('an operation begun here gets a window, one begun elsewhere does not', async () => {
  const { say } = open();
  say(task(1), task(2));
  expect(shown()).toEqual([]);
  await begin(id(1));
  expect(screen.getByRole('region', { name: 'Installing App 1' }).textContent).toContain('Downloading images');
  expect(shown()).toEqual(['running']);
});

test('only what was asked of an app gets a window', async () => {
  const { say } = open();
  say(task(1, { action: 'restart' }));
  await begin(id(1));
  expect(shown()).toEqual([]);
});

test('starts and stops take no place, so the next install opens its window', async () => {
  const { say } = open();
  const others = [1, 2, 3].map((last) => task(last, { action: 'restart' }));
  say(...others);
  for (const { id: request } of others) await begin(request);
  say(...others, task(4));
  await begin(id(4));
  expect(shown()).toEqual(['running']);
});

test('the bar shows the real percentage, and runs while there is none', async () => {
  const { say } = open();
  say(task(1));
  await begin(id(1));
  expect(bar().getAttribute('aria-busy')).toBe('true');
  expect(bar().getAttribute('aria-valuenow')).toBeNull();
  say(task(1, { percent: 0 }));
  expect(bar().getAttribute('aria-busy')).toBeNull();
  expect(bar().getAttribute('aria-valuenow')).toBe('0');
  say(task(1, { percent: 40 }));
  expect(bar().getAttribute('aria-valuenow')).toBe('40');
});

test('cancel asks the server, is grey where it cannot, and the window has no X', async () => {
  const { say } = open();
  say(task(1));
  await begin(id(1));
  expect(screen.queryByRole('button', { name: /^Close/ })).toBeNull();
  await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Cancel' })));
  expect(world.cancelled).toEqual([id(1)]);
  say(task(1, { status: 'cancelling', cancellable: false }));
  expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Cancel' }).disabled).toBe(true);
  say(task(1, { status: 'cancelled' }));
  expect(screen.getByRole('region').textContent).toContain('The installation was cancelled.');
  fireEvent.click(screen.getByRole('button', { name: 'Close' }));
  expect(shown()).toEqual([]);
});

test('it ends with Open, or with the reason of the server', async () => {
  const { say } = open();
  say(task(1), task(2));
  await begin(id(1));
  await begin(id(2));
  say(task(1, { status: 'succeeded' }), task(2, { status: 'failed', error: 'Port 8090 is already in use.' }));
  const [good, bad] = screen.getAllByRole('region') as [HTMLElement, HTMLElement];
  expect(good.textContent).toContain('App 1 was installed.');
  expect(bad.textContent).toContain('Port 8090 is already in use.');
  expect(within(bad).queryByRole('button', { name: 'Open' })).toBeNull();
  fireEvent.click(within(good).getByRole('button', { name: 'Open' }));
  expect(world.pressed).toEqual(['open-app app1:store']);
  expect(shown()).toEqual(['failed']);
});

test('an app on a paired server cannot be opened or cancelled from here', async () => {
  const { say } = open();
  const server = { id: 'a', name: 'Attic', pairing: 'b' } as TaskRecord['server'];
  say(task(1, { server }));
  await begin(id(1));
  expect(screen.queryByRole<HTMLButtonElement>('button', { name: 'Cancel' })?.disabled ?? true).toBe(true);
  say(task(1, { server, status: 'succeeded' }));
  expect(screen.queryByRole('button', { name: 'Open' })).toBeNull();
});

test('a message says it only while no window does', async () => {
  const { say } = open();
  say(task(1));
  await begin(id(1));
  expect(progressSays('app1:store', 'install')).toBe(true);
  expect(progressSays('app1:store', 'update')).toBe(false);
  fireEvent.click(screen.getByRole('button', { name: /^Minimi[sz]e/ }));
  expect(shown()).toEqual([]);
  expect(progressSays('app1:store', 'install')).toBe(false);
  act(() => showProgress(id(1)));
  expect(shown()).toEqual(['running']);
  expect(progressSays('app1:store', 'install')).toBe(true);
});

test('a second try takes the place of the first', async () => {
  const { say } = open();
  say(task(1, { status: 'failed' }));
  await begin(id(1));
  say(task(1, { status: 'failed' }), task(2, { appUrn: 'app1:store' as TaskRecord['appUrn'] }));
  await begin(id(2));
  expect(shown()).toEqual(['running']);
});

test('a reload keeps the windows of this tab', async () => {
  const { say, unmount } = open();
  say(task(1));
  await begin(id(1));
  unmount();
  open();
  expect(shown()).toEqual(['running']);
});

test('a theme draws the inside and gives the size', async () => {
  const { nodes, messages } = checkTemplate(
    '<p>{task.name}: {task.step}</p><part name="progress" value="{task.percent}"/><part name="button" action="cancel-task">Stop it</part><part name="button" action="close-window">Done</part>',
    'progress',
  );
  expect(messages).toEqual([]);
  const progress = createProgressView({ nodes });
  const { say } = open({ ...plain, theme: { identity: 'hills@1', progress, windows: { progress: { width: 300, height: 100 } } } } as unknown as Look);
  say(task(1));
  await begin(id(1));
  const window = screen.getByRole('region');
  expect(window.style.width).toBe('300px');
  expect(window.style.minHeight).toBe('100px');
  expect(window.textContent).toContain('App 1: Downloading images');
  expect(bar().getAttribute('aria-busy')).toBe('true');
  expect(within(window).getByRole('button', { name: 'Stop it' })).toBeTruthy();
});
