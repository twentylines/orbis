import { QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { createAppQueryClient } from '@/lib/query-client';
import { UnfinishedUpdate, UnfinishedUpdateActions } from './unfinished-update';

const api = vi.hoisted(() => ({ get: vi.fn(), finish: vi.fn(), error: vi.fn() }));
vi.mock('@/api-client/@tanstack/react-query.gen', () => ({
  appLifecycleGetUnfinishedUpdateOptions: () => ({
    queryKey: [{ _id: 'appLifecycleGetUnfinishedUpdate', path: { urn: 'photos:main' } }],
    queryFn: api.get,
  }),
}));
vi.mock('@/api-client/sdk.gen', () => ({ appLifecycleFinishUpdate: api.finish }));
vi.mock('@/lib/hooks/use-error-toast', () => ({ useErrorToast: () => api.error }));

const requestId = '00000000-0000-4000-8000-000000000001';
const show = (children: ReactNode) => render(<QueryClientProvider client={createAppQueryClient()}>{children}</QueryClientProvider>);
const notice = <UnfinishedUpdate appUrn="photos:main" name="Photos" />;
const offer = (back: { withData: boolean; keepsVolumes: boolean } | null) =>
  api.get.mockResolvedValue({ unfinished: { requestId, back, keep: true } });

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

it('says what each choice does, and sends it only once it is confirmed', async () => {
  offer({ withData: true, keepsVolumes: true });
  api.finish.mockResolvedValue({ data: { requestId } });
  const view = show(notice);
  fireEvent.click(await view.findByText('Go back to the version before'));
  expect(view.getByText(/the data from before the update/).textContent).toMatch(/saved as a backup first.*Docker volumes/);
  expect(api.finish).not.toHaveBeenCalled();
  api.get.mockResolvedValue({ unfinished: null });
  fireEvent.click(view.getByRole('button', { name: 'Go back' }));
  await waitFor(() => expect(view.queryByText('This update did not finish')).toBeNull());
  expect(api.finish).toHaveBeenCalledExactlyOnceWith({
    path: { urn: 'photos:main' },
    body: { choice: 'back', requestId, back: { withData: true, keepsVolumes: true } },
    throwOnError: true,
  });
});

it('does not promise the data from before without a backup', async () => {
  offer({ withData: false, keepsVolumes: true });
  const view = show(notice);
  fireEvent.click(await view.findByText('Go back to the version before'));
  expect(view.getByText(/no backup from then/).textContent).toContain('its data stays as it is now');
});

it('only offers to keep the app when it cannot go back', async () => {
  offer(null);
  const view = show(notice);
  fireEvent.click(await view.findByText('Keep what is there'));
  expect(view.queryByText('Go back to the version before')).toBeNull();
  api.finish.mockRejectedValue(new Error('This was settled in the meantime.'));
  fireEvent.click(view.getByRole('button', { name: 'Keep' }));
  await waitFor(() => expect(api.error.mock.calls[0]?.[0].message).toContain('settled in the meantime'));
  expect(api.finish.mock.calls[0]?.[0].body).toEqual({ choice: 'keep', requestId });
});

it('shows nothing for a finished update', async () => {
  api.get.mockResolvedValue({ unfinished: null });
  const view = show(notice);
  await waitFor(() => expect(api.get).toHaveBeenCalled());
  expect(view.container.textContent).toBe('');
});

it.each([
  [requestId, 2],
  ['00000000-0000-4000-8000-000000000002', 0],
])('offers the choices only in the task of that update', async (id, count) => {
  offer({ withData: true, keepsVolumes: false });
  const view = show(<UnfinishedUpdateActions appUrn="photos:main" name="Photos" requestId={id} />);
  await waitFor(() => expect(api.get).toHaveBeenCalled());
  await waitFor(() => expect(view.queryAllByRole('button')).toHaveLength(count));
});

it('does not offer Keep without proof that the data is usable', async () => {
  api.get.mockResolvedValue({ unfinished: { requestId, back: null, keep: false } });
  const view = show(notice);
  await view.findByText(/Restore a backup of this app/);
  expect(view.queryAllByRole('button')).toHaveLength(0);
});

it('submits the backup shown when the dialog opened after a refresh', async () => {
  const client = createAppQueryClient();
  const back = { withData: true, keepsVolumes: false, snapshot: 'first' };
  api.get.mockResolvedValue({ unfinished: { requestId, back, keep: true } });
  const view = render(<QueryClientProvider client={client}>{notice}</QueryClientProvider>);
  fireEvent.click(await view.findByText('Go back to the version before'));
  api.get.mockResolvedValue({ unfinished: { requestId: 'next', back: null, keep: true } });
  await client.invalidateQueries();
  await waitFor(() => expect(view.queryByText('Go back to the version before')).toBeNull());
  fireEvent.click(view.getByRole('button', { name: 'Go back' }));
  await waitFor(() => expect(api.finish.mock.calls[0]?.[0].body).toEqual({ choice: 'back', requestId, back }));
});
