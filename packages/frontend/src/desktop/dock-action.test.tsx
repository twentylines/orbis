import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useState } from 'react';
import { MemoryRouter, useLocation } from 'react-router';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { getInstalledAppsQueryKey } from '@/api-client/@tanstack/react-query.gen';
import { DockAction, useDockAction } from './dock-action';

const update = vi.hoisted(() => ({ confirm: vi.fn(), places: '' }));
vi.mock('@/modules/app/components/update-all-button/update-all-button', () => ({
  useUpdateAllQuestion: () => ({ places: update.places, confirm: update.confirm, pending: false }),
}));

const waiting = { app: { status: 'running', version: 1, pendingRestart: false }, metadata: { latestVersion: 2 }, info: { deprecated: false } };
beforeEach(() => {
  update.confirm.mockClear();
  update.places = '';
});
afterEach(cleanup);

function Bar({ operator }: { operator: boolean }) {
  const { pathname } = useLocation();
  const [page, setPage] = useState(pathname);
  return (
    <>
      <DockAction {...useDockAction(page, operator)} />
      <button type="button" onClick={() => setPage('/dashboard')}>
        Elsewhere
      </button>
      <output>{pathname}</output>
    </>
  );
}
function show(path: string, { operator = true, installed = [waiting, waiting] as unknown[] } = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { staleTime: Number.POSITIVE_INFINITY, retry: false } } });
  client.setQueryData(getInstalledAppsQueryKey(), { installed } as never);
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[path]}>
        <Bar operator={operator} />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

it('asks on the tile itself, updates only after the yes, and opens no window', async () => {
  show('/updates');
  const button = screen.getByRole('button', { name: 'Update all' });
  fireEvent.click(button);
  expect(await screen.findByText(/Update 2 apps\?/)).toBeInTheDocument();
  expect(document.querySelector('dialog, [role="dialog"], [role="alertdialog"]')).toBeNull();
  expect(update.confirm).not.toHaveBeenCalled();
  expect(button).toHaveAttribute('aria-expanded', 'true');
  fireEvent.click(document.querySelector('[data-yes]') as HTMLElement);
  expect(update.confirm).toHaveBeenCalledOnce();
});

it.each([
  ['Escape', () => fireEvent.keyDown(document, { key: 'Escape' })],
  ['Cancel', () => fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))],
  ['a press somewhere else', () => fireEvent.pointerDown(document.body)],
  ['another page', () => fireEvent.click(screen.getByRole('button', { name: 'Elsewhere' }))],
])('%s takes the question back', async (_, leave) => {
  show('/updates');
  const button = document.querySelector('.desktop-dock-action');
  fireEvent.click(button as HTMLElement);
  await screen.findByText(/Update 2 apps\?/);
  await waitFor(() => {
    leave();
    expect(document.querySelector('.desktop-dock-ask')).toHaveAttribute('inert');
  });
  expect(update.confirm).not.toHaveBeenCalled();
});

it('names the servers when others are updated too', async () => {
  update.places = 'Atlas and Hades';
  show('/updates');
  fireEvent.click(screen.getByRole('button', { name: 'Update all' }));
  expect(await screen.findByText(/Update apps on Atlas and Hades\?/)).toBeInTheDocument();
});

it('offers nothing that cannot be done', () => {
  show('/updates', { installed: [] });
  expect(screen.queryByRole('button', { name: 'Update all' })).toBeNull();
  cleanup();
  show('/apps', { operator: false });
  expect(screen.queryByRole('button', { name: 'Add custom app' })).toBeNull();
  cleanup();
  show('/monitor', { operator: false });
  expect(screen.getByRole('button', { name: 'Usage' })).toBeInTheDocument();
});
