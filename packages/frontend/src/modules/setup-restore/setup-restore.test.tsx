import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { appContextQueryKey } from '@/api-client/@tanstack/react-query.gen';
import { AppContextProvider } from '@/context/app-context';
import { SetupRestoreSteps } from './setup-restore';

const history = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const [newer, older, run] = ['b', 'c', 'd'].map((letter) => history.replaceAll('a', letter)) as [string, string, string];
const at = Date.UTC(2026, 11, 26, 3);
const answers: Record<string, object> = {};
const asked: { action: string; body: Record<string, unknown> }[] = [];

beforeEach(() => {
  sessionStorage.clear();
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    },
  );
  asked.length = 0;
  Object.assign(answers, {
    find: { folders: ['/mnt/usb/orbis-history'] },
    open: {
      history,
      until: at + 9e6,
      moments: [
        { id: older, at: at - 864e5, serverName: 'Hades', bytes: 2048, apps: ['memos:main'], whole: false },
        { id: newer, at, serverName: 'Hades', bytes: 4096, apps: ['memos:main', 'adguard-home:main'], whole: true },
      ],
    },
    check: {
      source: {},
      until: at + 9e6,
      version: '0.9.15',
      bytes: 4096,
      apps: ['memos:main', 'adguard-home:main'],
      gone: ['homer:main'],
      notes: [],
      media: false,
      accounts: 'from-backup',
    },
    restore: { job: { id: run, status: 'running', stage: 'prepare', message: '', canCancel: false, updatedAt: at, percent: null } },
    progress: { job: { id: run, status: 'running', stage: 'replace', message: '', canCancel: false, updatedAt: at, percent: 40 } },
  });
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      const action = String(url).split('/').pop() ?? '';
      asked.push({ action, body: init?.body ? JSON.parse(String(init.body)) : {} });
      const answer = answers[action];
      if (answer instanceof Error) return Response.json({ message: answer.message }, { status: 400 });
      return answer ? Response.json(answer) : Response.json({}, { status: 404 });
    }),
  );
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function show() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Number.POSITIVE_INFINITY } } });
  client.setQueryData(appContextQueryKey(), { user: { id: 7, username: 'lab', operator: true } } as never);
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <AppContextProvider>
          <SetupRestoreSteps />
        </AppContextProvider>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}
const button = (name: RegExp | string) => screen.findByRole('button', { name });
async function unlock() {
  fireEvent.click(await button(/^Backup disk/));
  fireEvent.change(await screen.findByLabelText('Recovery key'), { target: { value: 'AAAA-BBBB' } });
  fireEvent.change(screen.getByLabelText('Your password on this server'), { target: { value: 'lab-password' } });
  fireEvent.click(await button('Open'));
}

it('goes from a found disk to the chosen moment and restores it', async () => {
  show();
  expect(await screen.findByText('/mnt/usb')).toBeTruthy();
  await unlock();
  const moments = await screen.findAllByRole('button', { name: /Hades/ });
  expect(moments.map((entry) => entry.textContent)).toEqual([expect.stringContaining('2 apps'), expect.stringContaining('1 app')]);
  expect(moments[1]?.textContent).toContain('Some apps are missing.');
  fireEvent.click(moments[0] as HTMLElement);
  expect(await screen.findByText('Memos, Adguard home')).toBeTruthy();
  expect(screen.getByText(/will be removed: Homer/)).toBeTruthy();
  expect(asked.some(({ action }) => action === 'restore')).toBe(false);
  fireEvent.click(await button('Restore'));
  await waitFor(() => expect(asked.some(({ action }) => action === 'progress')).toBe(true));
  expect(asked.find(({ action }) => action === 'open')?.body).toEqual({
    folder: '/mnt/usb/orbis-history',
    key: 'AAAA-BBBB',
    credentials: { password: 'lab-password' },
  });
  expect(asked.find(({ action }) => action === 'restore')?.body).toEqual({ history, moment: newer, confirmation: 'replace-server' });
  expect(await screen.findByText('Restoring server')).toBeTruthy();
});

it('says why a disk does not open and keeps what was typed', async () => {
  answers.open = new Error('This recovery key does not open this history.');
  show();
  await unlock();
  expect(await screen.findByText('This recovery key does not open this history.')).toBeTruthy();
  expect((screen.getByLabelText('Recovery key') as HTMLInputElement).value).toBe('AAAA-BBBB');
});

it('takes a typed folder when no disk is found', async () => {
  answers.find = { folders: [] };
  show();
  expect(await screen.findByText(/No backup disk found/)).toBeTruthy();
  fireEvent.click(await button(/^Backup folder/));
  expect(await screen.findByLabelText('Folder')).toBeTruthy();
});
