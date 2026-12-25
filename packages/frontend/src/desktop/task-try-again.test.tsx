import { QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { TaskRecord } from '@runtipi/common/schemas/task-history';
import { createAppQueryClient } from '@/lib/query-client';
import { TaskTryAgain } from './task-try-again';

const api = vi.hoisted(() => ({ app: vi.fn(), start: vi.fn(), update: vi.fn(), form: vi.fn(), error: vi.fn(), install: vi.fn() }));
vi.mock('@/api-client/@tanstack/react-query.gen', () => ({ getAppOptions: () => ({ queryKey: ['getApp'], queryFn: api.app }) }));
vi.mock('@/api-client/sdk.gen', () => ({
  startApp: api.start,
  updateApp: api.update,
  stopApp: vi.fn(),
  restartApp: vi.fn(),
  backupApp: vi.fn(),
}));
vi.mock('@/lib/dashboard-json', () => ({ readJson: api.form }));
vi.mock('@/lib/hooks/use-error-toast', () => ({ useErrorToast: () => api.error }));
vi.mock('@/modules/app/components/dialogs/install-dialog/install-dialog', () => ({
  InstallDialog: (props: { isOpen: boolean; initialValues?: object; requireNew?: boolean }) => {
    if (props.isOpen) api.install(props.initialValues, props.requireNew);
    return null;
  },
}));
vi.mock('@/modules/app/components/dialogs/uninstall-dialog/uninstall-dialog', () => ({ UninstallDialog: () => null }));

const at = '2026-12-25T10:00:00.000Z';
const task = (action: TaskRecord['action']): TaskRecord => ({
  id: '00000000-0000-4000-8000-000000000001',
  appUrn: 'photos:main' as TaskRecord['appUrn'],
  action,
  status: 'failed',
  createdAt: at,
  updatedAt: at,
  startedAt: at,
  finishedAt: at,
});
const app = (status: string | null) => ({ app: status && { status, version: 1 }, info: { available: true }, metadata: { latestVersion: 2 } });
const show = (action: TaskRecord['action']) => {
  const accepted = vi.fn();
  const view = render(
    <QueryClientProvider client={createAppQueryClient()}>
      <TaskTryAgain task={task(action)} onAccepted={accepted} />
    </QueryClientProvider>,
  );
  return { ...view, accepted };
};
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

it('sends a new request when the app still needs it', async () => {
  api.app.mockResolvedValue(app('stopped'));
  api.start.mockResolvedValue({});
  const view = show('start');
  fireEvent.click(await view.findByText('Try again'));
  await waitFor(() => expect(view.accepted).toHaveBeenCalledOnce());
  expect(api.start).toHaveBeenCalledExactlyOnceWith({ path: { urn: 'photos:main' }, throwOnError: true });
});

it('saves a backup before an update that is tried again', async () => {
  api.app.mockResolvedValue(app('running'));
  api.update.mockResolvedValue({});
  const view = show('update');
  fireEvent.click(await view.findByText('Try again'));
  await waitFor(() => expect(view.accepted).toHaveBeenCalledOnce());
  expect(api.update).toHaveBeenCalledWith(expect.objectContaining({ body: { performBackup: true } }));
});

it('sends nothing once the app has changed', async () => {
  api.app.mockResolvedValueOnce(app('stopped')).mockResolvedValue(app('running'));
  const view = show('start');
  fireEvent.click(await view.findByText('Try again'));
  await waitFor(() => expect(api.error).toHaveBeenCalledOnce());
  expect(api.error.mock.calls[0]?.[0].message).toContain('The app has changed');
  expect(api.start).not.toHaveBeenCalled();
});

it('shows the reason of a refusal and stays', async () => {
  api.app.mockResolvedValue(app('stopped'));
  api.start.mockRejectedValue(new Error('Orbis is being updated.'));
  const view = show('start');
  fireEvent.click(await view.findByText('Try again'));
  await waitFor(() => expect(api.error.mock.calls[0]?.[0].message).toBe('Orbis is being updated.'));
  expect(view.accepted).not.toHaveBeenCalled();
});

it.each([
  ['with the values of the failed install', () => api.form.mockResolvedValue({ form: { port: 8080 } }), { port: 8080 }],
  ['empty when the server no longer has them', () => api.form.mockResolvedValue({ form: null }), undefined],
  ['empty when they cannot be read', () => api.form.mockRejectedValue(new Error('gone')), undefined],
])('opens the install form %s', async (_name, answer, values) => {
  api.app.mockResolvedValue(app(null));
  answer();
  const view = show('install');
  fireEvent.click(await view.findByText('Try again'));
  await waitFor(() => expect(api.install).toHaveBeenLastCalledWith(values, true));
  expect(view.accepted).not.toHaveBeenCalled();
});
