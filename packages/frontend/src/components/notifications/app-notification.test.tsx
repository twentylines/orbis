import { expect, it, vi } from 'vitest';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { AppNotification } from './app-notification';

vi.mock('@/desktop/platform-access-context', () => ({ usePlatformAccess: () => undefined }));
vi.mock('@/api-client/@tanstack/react-query.gen', () => ({
  getAppOptions: () => ({ queryKey: ['app'], queryFn: async () => ({ info: { name: 'AdGuard Home' } }) }),
  appContextOptions: () => ({ queryKey: ['context'], queryFn: async () => ({}) }),
}));

const card = (reason?: string, client = new QueryClient()) => (
  <QueryClientProvider client={client}>
    <MemoryRouter>
      <AppNotification
        message={(name) => `${name ?? 'demo'} could not be installed`}
        reason={reason}
        event="install_error"
        urn="demo:store"
        path="/apps/store/demo"
        addresses={{}}
        onDismiss={() => {}}
      />
    </MemoryRouter>
  </QueryClientProvider>
);

it('says why something failed', () => {
  const view = render(card('The app could not be downloaded. No such image.'));
  expect(screen.getByText('The app could not be downloaded. No such image.')).toBeTruthy();
  view.rerender(card());
  expect(view.container.querySelectorAll('p')).toHaveLength(1);
});

it('puts everything that can be done in one row, the main button first', () => {
  const client = new QueryClient();
  client.setQueryData(['context'], { user: { id: 1, operator: true }, assistantReady: true });
  const view = render(card('It stopped.\nexit status 1', client));
  const row = view.container.querySelector('.orbis-notification-actions');
  expect([...(row?.children ?? [])].map((button) => [button.textContent, button.className])).toEqual([
    ['View tasks', 'orbis-notification-action'],
    ['Ask Orbis', 'orbis-notification-action'],
  ]);
  expect(row?.contains(screen.getByRole('button', { name: 'Details' }))).toBe(false);
});

it('names the app as it calls itself once it was read', async () => {
  render(card('It stopped.'));
  expect(await screen.findByText('AdGuard Home could not be installed')).toBeTruthy();
});
