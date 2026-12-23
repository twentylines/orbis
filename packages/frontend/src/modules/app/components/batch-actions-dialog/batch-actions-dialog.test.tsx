import { QueryClientProvider, QueryObserver } from '@tanstack/react-query';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createAppQueryClient } from '@/lib/query-client';
import { expect, it, vi } from 'vitest';
import { BatchActionsMenu } from './batch-actions-dialog';

const submit = vi.hoisted(() => vi.fn());
vi.mock('@/api-client/@tanstack/react-query.gen', () => ({
  startAllAppsMutation: () => ({ mutationFn: () => submit('START') }),
  stopAllAppsMutation: () => ({ mutationFn: () => submit('STOP') }),
  restartAllAppsMutation: () => ({ mutationFn: () => submit('RESTART') }),
}));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('react-hot-toast', () => ({ default: { loading: vi.fn(), error: vi.fn() } }));

for (const action of ['START', 'STOP', 'RESTART'] as const) {
  it(`confirms ${action} once and refreshes app status without disturbing unrelated queries`, async () => {
    submit.mockClear();
    const client = createAppQueryClient();
    const calls: string[] = [];
    const keys = [
      ['tasks'],
      ['app-job', 1, 'foo:store'],
      [{ _id: 'getInstalledApps' }],
      [{ _id: 'getApp', path: { urn: 'foo:store' } }],
      ['host-telemetry'],
      ['theme-packs'],
      [{ _id: 'searchApps' }],
      [{ _id: 'getAppBackups', path: { urn: 'foo:store' } }],
    ];
    const stop = keys.map((queryKey) => {
      client.setQueryData(queryKey, 0);
      return new QueryObserver(client, {
        queryKey,
        staleTime: Number.POSITIVE_INFINITY,
        queryFn: () => calls.push(JSON.stringify(queryKey)),
      }).subscribe(() => undefined);
    });
    const view = render(
      <QueryClientProvider client={client}>
        <BatchActionsMenu />
      </QueryClientProvider>,
    );
    try {
      const name = `MY_APPS_${action}_ALL_FORM_SUBMIT`;
      await userEvent.click(screen.getByRole('button', { name: 'Manage Orbis apps' }));
      await userEvent.click(await screen.findByRole('menuitem', { name }));
      const dialog = await screen.findByRole('dialog');
      expect(submit).not.toHaveBeenCalled();
      await userEvent.click(within(dialog).getByRole('button', { name }));
      await waitFor(() => expect(submit).toHaveBeenCalledExactlyOnceWith(action));
      expect(calls.sort()).toEqual(
        keys
          .slice(0, 4)
          .map((key) => JSON.stringify(key))
          .sort(),
      );
    } finally {
      view.unmount();
      for (const unsubscribe of stop) unsubscribe();
      client.clear();
    }
  });
}

it('keeps the dropdown mounted while reviewing and returns to it on cancel', async () => {
  submit.mockClear();
  const client = createAppQueryClient();
  const view = render(
    <QueryClientProvider client={client}>
      <BatchActionsMenu />
    </QueryClientProvider>,
  );
  try {
    await userEvent.click(screen.getByRole('button', { name: 'Manage Orbis apps' }));
    const menu = await screen.findByRole('menu');
    await userEvent.click(within(menu).getByRole('menuitem', { name: 'MY_APPS_STOP_ALL_FORM_SUBMIT' }));
    const review = await screen.findByRole('dialog');
    expect(review.getAttribute('data-presentation')).toBe('anchored');
    expect(menu.isConnected).toBe(true);
    await userEvent.click(within(review).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.getByRole('menu')).toBe(menu));
    expect(submit).not.toHaveBeenCalled();
  } finally {
    view.unmount();
    client.clear();
  }
});
