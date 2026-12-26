import { expect, it, vi } from 'vitest';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { AppNotification } from './app-notification';

vi.mock('@/desktop/platform-access-context', () => ({ usePlatformAccess: () => undefined }));
vi.mock('@/api-client/@tanstack/react-query.gen', () => ({
  getAppOptions: () => ({ queryKey: ['app'], queryFn: async () => ({}) }),
  appContextOptions: () => ({ queryKey: ['context'], queryFn: async () => ({}) }),
}));

it('says why something failed', () => {
  const card = (reason?: string) => (
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter>
        <AppNotification
          message="demo could not be installed"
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
  const view = render(card('The app could not be downloaded. No such image.'));
  expect(screen.getByText('The app could not be downloaded. No such image.')).toBeTruthy();
  view.rerender(card());
  expect(view.container.querySelectorAll('p')).toHaveLength(1);
});
