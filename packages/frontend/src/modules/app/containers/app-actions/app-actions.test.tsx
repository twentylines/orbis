import type { ComponentProps } from 'react';
import { QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { afterEach, expect, it, vi } from 'vitest';
import { createAppQueryClient } from '@/lib/query-client';
import { AppActions } from './app-actions';

const urn = 'photos:main';
const job = { command: 'install', appUrn: urn, cancellable: true, requestId: 'one' };
vi.mock('@/api-client/sdk.gen', async (original) => ({
  ...(await original<typeof import('@/api-client/sdk.gen')>()),
  getAppJob: () => Promise.resolve({ data: { job } }),
}));
vi.mock('@/desktop/app-launcher', () => ({ useAppLauncher: () => () => true }));
vi.mock('../../components/dialogs/install-dialog/install-dialog', () => ({ InstallDialog: () => null }));
vi.mock('../../components/dialogs/update-settings-dialog/update-settings-dialog', () => ({ UpdateSettingsDialog: () => null }));

afterEach(cleanup);

it('leaves cancelling an install to the one button beside its progress', async () => {
  const client = createAppQueryClient();
  client.setQueryData(['install-download', urn], job.requestId);
  type Props = ComponentProps<typeof AppActions>;
  const view = render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <AppActions
          app={{ status: 'installing', version: 1 } as unknown as Props['app']}
          info={{ id: 'photos', urn, name: 'Photos' } as unknown as Props['info']}
          metadata={{ latestVersion: 1 } as unknown as Props['metadata']}
        />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  await Promise.resolve();
  expect(view.getByTestId('action-button-loading')).toBeTruthy();
  expect(view.queryByRole('button', { name: 'More application actions' })).toBeNull();
});
