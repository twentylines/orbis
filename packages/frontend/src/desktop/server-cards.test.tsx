import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import type { ComponentProps } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ClusterContext } from './cluster-context';
import { chipName, ServerCards } from './server-cards';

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

const show = (onSelect = vi.fn(), selectedId = 'attic', more: Partial<ComponentProps<typeof ServerCards>> = {}) => ({
  onSelect,
  ...render(
    <QueryClientProvider client={client}>
      <ClusterContext.Provider
        value={{ data: { id: 'pair', name: 'Pair', localId: 'local', role: 'admin', servers: [local, attic, cellar] } } as never}
      >
        <ServerCards label="Server to watch" selectedId={selectedId} onSelect={onSelect} {...more} />
      </ClusterContext.Provider>
    </QueryClientProvider>,
  ),
});

it('opens the chosen server with the readings of its own drives', async () => {
  const { getByRole, onSelect } = show();
  const card = await waitFor(() => getByRole('radio', { name: /Attic.*CPU 42 percent, Memory 60 percent/ }));
  expect(card.getAttribute('aria-checked')).toBe('true');
  await waitFor(() => expect(card.parentElement?.textContent).toContain('72%'));
  fireEvent.click(getByRole('radio', { name: /Library/ }));
  expect(onSelect).toHaveBeenCalledWith('local');
});

it('names a server that does not answer offline and shows no old numbers', async () => {
  const { getByRole } = show();
  const card = await waitFor(() => getByRole('radio', { name: 'Cellar, Offline' }), { timeout: 4000 });
  expect(card.parentElement?.textContent).not.toMatch(/\d%/);
});

it('opens a reading of the chosen server only', async () => {
  const onReading = vi.fn();
  const view = show(vi.fn(), 'attic', { onReading });
  const memory = await waitFor(() => view.getByRole('button', { name: /Memory/ }));
  fireEvent.click(memory);
  expect(onReading).toHaveBeenLastCalledWith('memory');
  fireEvent.click(view.getByRole('button', { name: /Storage/ }));
  expect(onReading).toHaveBeenLastCalledWith('storage');
  expect(view.onSelect).not.toHaveBeenCalled();
});

it('names a chip without the words every chip has', () => {
  expect(chipName('AMD Ryzen 7 5800X 8-Core Processor')).toBe('AMD Ryzen 7 5800X');
  expect(chipName('Intel(R) Core(TM) i7-8700 CPU @ 3.20GHz')).toBe('Intel Core i7-8700');
  expect(chipName('AMD Ryzen 7 7840U with Radeon 780M Graphics')).toBe('AMD Ryzen 7 7840U');
  expect(chipName(null)).toBe('');
});

it('gives a theme a drop-down list of its own instead of the cards', async () => {
  themed.mockReturnValue(true);
  const view = show();
  expect(view.queryAllByRole('radio')).toHaveLength(0);
  expect(view.getByRole('button', { name: 'Server to watch' }).textContent).toContain('Attic');
});
