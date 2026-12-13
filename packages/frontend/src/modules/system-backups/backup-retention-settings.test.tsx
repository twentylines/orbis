import { appContextQueryKey, systemLoadOptions, userContextQueryKey } from '@/api-client/@tanstack/react-query.gen';
import { AppContextProvider } from '@/context/app-context';
import { UserContextProvider } from '@/context/user-context';
import { createAppQueryClient } from '@/lib/query-client';
import { QueryClientProvider, useQuery } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { expect, test, vi } from 'vitest';
import { readBackups } from './backup-api';
import { BackupRetentionSettings } from './backup-retention-settings';

const root = '/api/system-backups';
const backupKey = ['orbis-full-backups', 7];

function BackupStatus() {
  const { data } = useQuery({ queryKey: backupKey, queryFn: ({ signal }) => readBackups(signal) });
  return <output aria-label="Server backup retention">{data?.exports.retentionHours}</output>;
}

test('saving retention reads the latest revision and refreshes backup status without reloading the desktop', async () => {
  const client = createAppQueryClient();
  client.setDefaultOptions({ queries: { staleTime: Number.POSITIVE_INFINITY, retry: false } });
  const appContext = { user: { id: 7, operator: true } };
  const userContext = { isLoggedIn: true };
  client.setQueryData(appContextQueryKey(), appContext);
  client.setQueryData(userContextQueryKey(), userContext);
  client.setQueryData(systemLoadOptions().queryKey, {
    cpuLoad: 0,
    diskSize: 1,
    diskUsed: 0,
    memorySource: 'host',
    memoryTotal: 1,
    percentUsed: 0,
    percentUsedMemory: 0,
  });

  let retentionHours = 168;
  let revision = 3;
  const requests: string[] = [];
  const writes: unknown[] = [];
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input), location.origin);
    const method = init?.method ?? (input instanceof Request ? input.method : 'GET');
    requests.push(`${method} ${url.pathname}`);
    if (url.pathname === `${root}/settings`) {
      if (method === 'PUT') {
        const write = JSON.parse(String(init?.body));
        writes.push(write);
        retentionHours = write.retentionHours;
        revision++;
      }
      return Response.json({ version: 1, revision, retentionHours });
    }
    if (url.pathname === root || url.pathname === `${root}/imports`) return Response.json({ available: true, retentionHours, jobs: [] });
    if (url.pathname === `${root}/restores`) return Response.json({ job: null });
    return Response.json(url.pathname.endsWith('/user-context') ? userContext : appContext);
  });

  try {
    render(
      <QueryClientProvider client={client}>
        <AppContextProvider>
          <UserContextProvider>
            <BackupRetentionSettings />
            <BackupStatus />
          </UserContextProvider>
        </AppContextProvider>
      </QueryClientProvider>,
    );
    const control = screen.getByRole('button', { name: 'Keep server backups for' });
    await waitFor(() => {
      expect(control).toHaveTextContent('7 days');
      expect(screen.getByLabelText('Server backup retention')).toHaveTextContent('168');
    });
    revision = 4;
    requests.length = 0;

    fireEvent.keyDown(control, { key: 'Enter' });
    fireEvent.click(await screen.findByRole('menuitemradio', { name: '30 days' }));
    await waitFor(() => expect(screen.getByLabelText('Server backup retention')).toHaveTextContent('720'));
    expect(writes).toEqual([{ retentionHours: 720, revision: 4 }]);
    expect(requests).toEqual([`GET ${root}/settings`, `PUT ${root}/settings`, `GET ${root}`, `GET ${root}/imports`, `GET ${root}/restores`]);
  } finally {
    cleanup();
    client.clear();
    vi.unstubAllGlobals();
  }
});
