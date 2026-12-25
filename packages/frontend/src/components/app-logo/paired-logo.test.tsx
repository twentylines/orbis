import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { pairedIconUrl } from '@/desktop/cluster-data';
import { dashboardFetch } from '@/lib/dashboard-session-transport';
import { AppLogo } from './app-logo';

vi.mock('@/lib/dashboard-session-transport', () => ({ dashboardFetch: vi.fn() }));
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it('shares a signed-in icon read, never loads the guarded URL directly and revokes its image URLs', async () => {
  const client = new QueryClient();
  const url = pairedIconUrl({ id: 'other', name: 'Other', url: '', role: 'member', local: false, pairing: 'one' }, 'photos:store');
  const revoke = vi.fn();
  const create = vi.fn().mockReturnValueOnce('blob:first').mockReturnValueOnce('blob:second');
  vi.stubGlobal(
    'URL',
    class extends URL {
      static override createObjectURL = create;
      static override revokeObjectURL = revoke;
    },
  );
  vi.mocked(dashboardFetch).mockResolvedValue(new Response('image'));
  const page = render(
    <QueryClientProvider client={client}>
      <AppLogo url={url} />
      <AppLogo url={url} />
    </QueryClientProvider>,
  );
  expect(page.container.querySelectorAll(`img[src="${url}"]`)).toHaveLength(0);
  await waitFor(() => expect(page.container.querySelectorAll('img[src^="blob:"]')).toHaveLength(2));
  expect(dashboardFetch).toHaveBeenCalledOnce();
  expect(dashboardFetch).toHaveBeenCalledWith(url, expect.anything());
  page.unmount();
  expect(revoke).toHaveBeenCalledWith('blob:first');
  expect(revoke).toHaveBeenCalledWith('blob:second');
  client.clear();
});
