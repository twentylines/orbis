import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import type { AppDataStatus } from '@/desktop/app-data-move';
import { AppDataFolder } from './app-data-folder';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, values?: object) => [key.replace('SETTINGS_GENERAL_APP_DATA_', ''), ...Object.values(values ?? {})].join(' '),
  }),
}));
vi.mock('@/desktop/task-centre-records', () => ({ useAppNames: () => new Map([['photos:store', 'Photos']]) }));
const startApp = vi.hoisted(() => vi.fn(async (_: { path: { urn: string } }) => ({})));
vi.mock('@/api-client/@tanstack/react-query.gen', async (original) => ({
  ...(await original<object>()),
  startAppMutation: () => ({ mutationFn: startApp }),
}));
vi.mock('@/context/app-context', () => ({ useAppContext: () => ({ user: { id: 1, operator: true } }) }));

const still: AppDataStatus = {
  folder: '/srv/orbis',
  path: '/srv/orbis/app-data',
  home: '/srv/orbis/app-data',
  split: null,
  missing: null,
  move: null,
  old: [],
};
const move = {
  id: 'one',
  step: 'copy',
  percent: 40,
  reason: null,
  notes: [],
  failed: [],
  from: '/srv/orbis/app-data',
  to: '/mnt/disk/app-data',
  started: 1,
  changed: Date.now() / 1000,
};
const plan = { from: move.from, to: move.to, disk: '/mnt/disk', free: 2048, notes: ['The disk is not in /etc/fstab.'] };

function show(answers: Record<string, unknown>) {
  const sent: string[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit) => {
      const path = String(url).replace('/api/host-updates/app-data', '');
      if (init.method === 'POST') sent.push(`${path} ${init.body}`);
      const answer = answers[path];
      return answer instanceof Error ? Response.json({ message: answer.message }, { status: 409 }) : Response.json(answer);
    }),
  );
  const client = new QueryClient();
  render(
    <QueryClientProvider client={client}>
      <AppDataFolder label="App data path" saved="/srv/orbis" />
    </QueryClientProvider>,
  );
  return sent;
}
const day = new Date(1_766_600_000_000).toLocaleDateString(undefined, { dateStyle: 'medium' });
const press = (name: string) => fireEvent.click(screen.getByRole('button', { name }));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

test('a move starts only after its review, and a changed folder needs a new one', async () => {
  const sent = show({ '': still, '/check': plan, '/move': { ...still, move: { ...move, state: 'changing' } } });
  fireEvent.click(await screen.findByRole('button', { name: 'MOVE' }));
  expect(screen.getByRole('button', { name: 'CHECK' })).toHaveProperty('disabled', true);
  fireEvent.change(screen.getByLabelText('NEW_FOLDER'), { target: { value: '/mnt/dis' } });
  press('CHECK');
  await screen.findByText('PLAN /mnt/disk/app-data 2 KiB');
  expect(screen.getByText('The disk is not in /etc/fstab.')).toBeTruthy();
  fireEvent.change(screen.getByLabelText('NEW_FOLDER'), { target: { value: '/mnt/disk' } });
  expect(screen.queryByText(/^PLAN/)).toBeNull();
  press('CHECK');
  await screen.findByText('PLAN_HOW');
  press('MOVE');
  await screen.findByText('Copying the app data');
  expect(sent).toEqual(['/check {"folder":"/mnt/dis"}', '/check {"folder":"/mnt/disk"}', '/move {"folder":"/mnt/disk"}']);
  await waitFor(() => expect(screen.queryByRole('button', { name: 'MOVE' })).toBeNull());
});

test('a refused folder says why and starts nothing', async () => {
  const sent = show({ '': still, '/check': new Error('The disk for /mnt/disk is not mounted right now.') });
  fireEvent.click(await screen.findByRole('button', { name: 'MOVE' }));
  fireEvent.change(screen.getByLabelText('NEW_FOLDER'), { target: { value: '/mnt/disk' } });
  press('CHECK');
  await screen.findByText('The disk for /mnt/disk is not mounted right now.');
  expect(screen.queryByRole('button', { name: 'MOVE' })).toBeNull();
  expect(sent).toHaveLength(1);
});

test('a running move shows how far it is and can be stopped', async () => {
  const sent = show({ '': { ...still, move: { ...move, state: 'changing' } }, '/cancel': { ...still, move: { ...move, state: 'undoing' } } });
  expect((await screen.findByRole('progressbar')).getAttribute('aria-valuenow')).toBe('40');
  expect(screen.queryByRole('button', { name: 'MOVE' })).toBeNull();
  press('APP_ACTION_CANCEL');
  await screen.findByText('Returning to the current folder');
  expect(screen.queryByRole('button', { name: 'APP_ACTION_CANCEL' })).toBeNull();
  expect(sent).toEqual(['/cancel {"id":"one"}']);
});

test('the result names the real reason, and an old copy goes only when that is confirmed', async () => {
  const old = { path: move.from, bytes: 1024, since: 1_766_600_000, removing: false, reason: null };
  const undone = { ...move, state: 'undone' as const, reason: 'The disk is full.', notes: ['A part of the copy is still there.'] };
  const sent = show({ '': { ...still, move: undone, old: [old] }, '/old/remove': { ...still, old: [{ ...old, removing: true }] } });
  await screen.findByText('NOT_MOVED The disk is full. A part of the copy is still there.');
  screen.getByText(`OLD /srv/orbis/app-data ${day} OLD_SIZE 1 KiB`);
  press('OLD_REMOVE');
  await screen.findByText('OLD_REMOVE_TEXT /srv/orbis/app-data');
  expect(sent).toEqual([]);
  fireEvent.click(screen.getAllByRole('button', { name: 'OLD_REMOVE' }).at(-1) as HTMLElement);
  await waitFor(() => expect(screen.getByRole('button', { name: 'OLD_REMOVING' })).toHaveProperty('disabled', true));
  expect(sent).toEqual(['/old/remove {"path":"/srv/orbis/app-data"}']);
});

test('an app that did not start is named with its reason and can be tried again', async () => {
  const failed = [
    { app: 'photos:store', reason: 'Port 80 is in use.' },
    { app: 'notes:store', reason: 'It stopped with code 1.' },
    { app: 'backup-tool', reason: 'It is not healthy.' },
  ];
  show({ '': { ...still, move: { ...move, state: 'complete', changed: 1, failed } } });
  await screen.findByText('FAILED Photos Port 80 is in use.');
  screen.getByText('FAILED notes It stopped with code 1.');
  screen.getByText('FAILED backup-tool It is not healthy.');
  expect(screen.getAllByRole('button', { name: 'FAILED_RETRY' })).toHaveLength(2);
  startApp.mockRejectedValueOnce(new Error('The image is gone.'));
  fireEvent.click(screen.getAllByRole('button', { name: 'FAILED_RETRY' })[0] as HTMLElement);
  await screen.findByText('FAILED Photos The image is gone.');
  expect(startApp.mock.calls.map(([sent]) => sent)).toEqual([{ path: { urn: 'photos:store' } }]);
});

const missing = { path: '/mnt/disk/app-data', replaced: false, copyId: null, since: null, fallbackId: 'shown' };

test.each([
  [null, 'MISSING_TEXT'],
  [1_766_600_000, `MISSING_TEXT_OLD ${day}`],
])('a missing disk is named, and the apps go on without it only when that is confirmed (%s)', async (since, text) => {
  const sent = show({ '': { ...still, missing: { ...missing, since } }, '/go-on': still });
  await screen.findByText('MISSING /mnt/disk/app-data');
  expect(screen.queryByRole('button', { name: 'MOVE' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'MISSING_COPY' })).toBeNull();
  press('MISSING_GO_ON');
  await screen.findByText(text);
  expect(sent).toEqual([]);
  fireEvent.click(screen.getAllByRole('button', { name: 'MISSING_GO_ON' }).at(-1) as HTMLElement);
  await waitFor(() => expect(screen.queryByText('MISSING /mnt/disk/app-data')).toBeNull());
  expect(sent).toEqual(['/go-on {"copy":false,"id":"shown"}']);
});

test('a stale confirmation closes and shows the available data again', async () => {
  const answers = {
    '': { ...still, missing: { ...missing, since: 1_766_600_000 as number | null } },
    '/go-on': new Error('The available app data changed.'),
  };
  const sent = show(answers);
  await screen.findByText('MISSING /mnt/disk/app-data');
  press('MISSING_GO_ON');
  await screen.findByText(`MISSING_TEXT_OLD ${day}`);
  answers[''].missing = { ...missing, fallbackId: 'empty' };
  fireEvent.click(screen.getAllByRole('button', { name: 'MISSING_GO_ON' }).at(-1) as HTMLElement);
  await screen.findByText('The available app data changed.');
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(sent).toEqual(['/go-on {"copy":false,"id":"shown"}']);
  press('MISSING_GO_ON');
  await screen.findByText('MISSING_TEXT');
});

test('a disk that needs attention shows the reason from Host', async () => {
  const reason = 'The app data disk is locked. Unlock it on the server.';
  show({ '': { ...still, missing: { ...missing, reason } } });
  await screen.findByText(reason);
  expect(screen.queryByText('MISSING /mnt/disk/app-data')).toBeNull();
});

test('a copy on another disk is used only when that is confirmed', async () => {
  const sent = show({ '': { ...still, missing: { ...missing, replaced: true, copyId: 'manual' } }, '/go-on': still });
  await screen.findByText('MISSING /mnt/disk/app-data MISSING_REPLACED /mnt/disk/app-data');
  press('MISSING_COPY');
  await screen.findByText('MISSING_COPY_TEXT /mnt/disk/app-data');
  fireEvent.click(screen.getAllByRole('button', { name: 'MISSING_COPY' }).at(-1) as HTMLElement);
  await waitFor(() => expect(sent).toEqual(['/go-on {"copy":true,"id":"manual"}']));
});

test('a split server offers one folder again, and an unreachable service leaves the known folder', async () => {
  const sent = show({ '': { ...still, split: '/mnt/disk/app-data' }, '/settle': still });
  await screen.findByText('SPLIT /mnt/disk/app-data /srv/orbis/app-data');
  press('SPLIT_FIX');
  await screen.findByText('SPLIT_TEXT /mnt/disk/app-data /srv/orbis/app-data');
  fireEvent.click(screen.getAllByRole('button', { name: 'SPLIT_FIX' }).at(-1) as HTMLElement);
  await screen.findByRole('button', { name: 'MOVE' });
  expect(sent).toEqual(['/settle {}']);
  cleanup();
  show({ '': new Error('The Orbis host service is not running.') });
  await screen.findByText('The Orbis host service is not running.');
  expect(screen.getByLabelText('App data path')).toHaveProperty('value', '/srv/orbis');
  expect(screen.queryByRole('button', { name: 'MOVE' })).toBeNull();
});
