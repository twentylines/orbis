import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen, waitFor } from '@testing-library/react';
import { Suspense } from 'react';
import { afterEach, expect, test, vi } from 'vitest';
import { AppContextProvider, useAppContext } from './app-context';

let user = { id: 1, username: 'first', operator: true };
vi.mock('@/api-client', async (original) => ({
  ...(await original<typeof import('@/api-client')>()),
  appContext: async () => ({ data: { user, userSettings: {}, version: {} } }),
}));

const replace = vi.fn();
const { location } = window;
Object.defineProperty(window, 'location', { configurable: true, value: { href: location.href, origin: location.origin, replace } });
afterEach(() => Object.defineProperty(window, 'location', { configurable: true, value: location }));

const Name = () => (
  <label>
    {useAppContext().user.username}
    <input defaultValue="" />
  </label>
);

test('a workspace closes when another tab signs in as someone else, and stays for the same account', async () => {
  render(
    <QueryClientProvider client={new QueryClient()}>
      <Suspense>
        <AppContextProvider>
          <Name />
        </AppContextProvider>
      </Suspense>
    </QueryClientProvider>,
  );
  const draft = await screen.findByLabelText('first');
  const signIn = () =>
    act(async () => void window.dispatchEvent(new StorageEvent('storage', { key: 'orbis.dashboard.authorization.v1', newValue: 'changed' })));
  user = { ...user };
  await signIn();
  expect(screen.getByLabelText('first')).toBe(draft);
  expect(replace).not.toHaveBeenCalled();
  user = { id: 2, username: 'second', operator: true };
  await signIn();
  await waitFor(() => expect(replace).toHaveBeenCalledWith('/'));
  expect(screen.queryByRole('textbox')).toBeNull();
});
