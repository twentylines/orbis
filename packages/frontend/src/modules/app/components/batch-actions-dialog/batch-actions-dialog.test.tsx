import { QueryClientProvider, QueryObserver } from '@tanstack/react-query';
import { render, screen, userEvent, waitFor, within } from '@/tests/test-utils';
import { createAppQueryClient } from '@/lib/query-client';
import { expect, it, vi } from 'vitest';
import { RestartAllButton, StartAllButton, StopAllButton } from './batch-actions-dialog';

const submit = vi.hoisted(() => vi.fn());
vi.mock('@/api-client/@tanstack/react-query.gen', () => ({
  startAllAppsMutation: () => ({ mutationFn: () => submit('START') }),
  stopAllAppsMutation: () => ({ mutationFn: () => submit('STOP') }),
  restartAllAppsMutation: () => ({ mutationFn: () => submit('RESTART') }),
}));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('react-hot-toast', () => ({ default: { loading: vi.fn(), error: vi.fn() } }));

for (const [action, Control] of [
  ['START', StartAllButton],
  ['STOP', StopAllButton],
  ['RESTART', RestartAllButton],
] as const) {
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
        <Control />
      </QueryClientProvider>,
    );
    try {
      const name = `MY_APPS_${action}_ALL_FORM_SUBMIT`;
      await userEvent.click(screen.getByRole('button', { name }));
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
