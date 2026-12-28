import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ClusterContext } from './cluster-context';
import { ServerCards } from './server-cards';

const read = vi.hoisted(() => vi.fn());
vi.mock('@/lib/dashboard-session-transport', () => ({ dashboardFetch: (url: string) => read(url) }));
const themed = vi.hoisted(() => vi.fn(() => false));
vi.mock('@/modules/themes/theme-box', () => ({ useThemed: themed }));
vi.mock('./preferences', () => ({ useDesktopDisplay: () => ({ preferences: { serverName: 'Library' } }) }));

const local = { id: 'local', name: 'Local', role: 'admin' as const, local: true, url: '' };
const attic = { id: 'attic', name: 'Attic', pairing: 'one', role: 'member' as const, local: false, url: 'https://attic.local' };
const cellar = { ...attic, id: 'cellar', name: 'Cellar', url: 'https://cellar.local' };
const telemetry = (cpu: number) => ({
  sampledAt: 'now',
  cpu: { scope: 'host-proc', totalPercent: cpu, perCorePercent: [] },
  memory: { totalBytes: 100, availableBytes: 40 },
  filesystems: [{ mount: '/', sizeBytes: 100, usedBytes: 10 }],
  network: [],
});
const host = { available: true, stale: false, battery: null, filesystems: [{ mount: '/', sizeBytes: 100, usedBytes: 72 }], network: [] };

let client: QueryClient;
beforeEach(() => {
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    },
  );
  client = new QueryClient();
  read.mockImplementation(async (url: string) => {
    if (url.includes('cellar')) return Response.json({ message: 'away' }, { status: 503 });
    if (url.endsWith('host-telemetry')) return Response.json(host);
    return Response.json(telemetry(url.includes('attic') ? 42 : 7));
  });
});
afterEach(() => {
  cleanup();
  client.clear();
  read.mockReset();
  vi.unstubAllGlobals();
});

const show = (onSelect = vi.fn(), selectedId = 'attic') => ({
  onSelect,
  ...render(
    <QueryClientProvider client={client}>
      <ClusterContext.Provider
        value={{ data: { id: 'pair', name: 'Pair', localId: 'local', role: 'admin', servers: [local, attic, cellar] } } as never}
      >
        <ServerCards label="Server to watch" selectedId={selectedId} onSelect={onSelect} />
      </ClusterContext.Provider>
    </QueryClientProvider>,
  ),
});

it('opens the chosen server with the readings of its own drives', async () => {
  const { getByRole, onSelect } = show();
  const card = await waitFor(() => getByRole('radio', { name: /Attic.*CPU 42 percent, Memory 60 percent/ }));
  expect(card.getAttribute('aria-checked')).toBe('true');
  await waitFor(() => expect(card.textContent).toContain('72%'));
  fireEvent.click(getByRole('radio', { name: /Library/ }));
  expect(onSelect).toHaveBeenCalledWith('local');
});

it('names a server that does not answer offline and shows no old numbers', async () => {
  const { getByRole } = show();
  await waitFor(() => expect(getByRole('radio', { name: /Cellar/ }).textContent).toContain('Offline'), { timeout: 4000 });
  expect(getByRole('radio', { name: /Cellar/ }).textContent).not.toMatch(/\d%/);
});

it('gives a theme a drop-down list of its own instead of the cards', async () => {
  themed.mockReturnValue(true);
  const view = show();
  expect(view.queryAllByRole('radio')).toHaveLength(0);
  expect(view.getByRole('button', { name: 'Server to watch' }).textContent).toContain('Attic');
});
