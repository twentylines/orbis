import type { ComponentProps } from 'react';
import { QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { createAppQueryClient } from '@/lib/query-client';
import { PairedAppActions } from './paired-app-actions';

const api = vi.hoisted(() => ({ request: vi.fn(), confirm: vi.fn() }));
vi.mock('@/desktop/cluster', () => ({ clusterRequest: api.request }));
vi.mock('@/desktop/tasks', () => ({ useTasks: vi.fn() }));
vi.mock('../../components/dialogs/app-lifecycle-dialog', () => ({
  AppLifecycleDialog: (props: { isOpen: boolean; run: () => void }) => {
    if (props.isOpen) api.confirm.mockImplementation(props.run);
    return null;
  },
}));
vi.mock('../../components/dialogs/uninstall-dialog/uninstall-dialog', () => ({ UninstallDialog: () => null }));

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

type Props = ComponentProps<typeof PairedAppActions>;
const page = (installation: { id: number; createdAt: number }) => (
  <QueryClientProvider client={createAppQueryClient()}>
    <PairedAppActions
      server={{ id: 'attic', name: 'Attic' } as Props['server']}
      entry={
        {
          app: { ...installation, status: 'running', version: 1 },
          info: { urn: 'photos:main', name: 'Photos' },
          metadata: {},
        } as unknown as Props['entry']
      }
      offered={['stop']}
      busy={false}
    >
      {null}
    </PairedAppActions>
  </QueryClientProvider>
);

it('confirms only for the installation that the question was about', async () => {
  api.request.mockResolvedValue({ accepted: true, requestId: 'one' });
  const view = render(page({ id: 7, createdAt: 5 }));
  fireEvent.click(view.getByRole('button', { name: 'APP_ACTION_STOP' }));
  view.rerender(page({ id: 8, createdAt: 9 }));
  act(() => api.confirm());
  await waitFor(() => expect(api.request).toHaveBeenCalledOnce());
  expect(api.request.mock.calls[0]?.[2]).toEqual({
    action: 'app',
    payload: { name: 'Photos', command: { action: 'stop', urn: 'photos:main', installation: { id: 7, createdAt: 5 } } },
  });
});
