import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ClusterContext } from '@/desktop/cluster-context';
import { type ServerUpdates, ThemedServerList, UpdateServers, whatWaits, whenChecked } from './update-servers';

const themed = vi.hoisted(() => vi.fn(() => false));
vi.mock('@/modules/themes/theme-box', () => ({ useThemed: themed }));
vi.mock('@/context/app-context', () => ({ useAppContext: () => ({ user: { operator: true } }) }));
vi.mock('@/desktop/preferences', () => ({ useDesktopDisplay: () => ({ preferences: { serverName: 'Library' } }) }));

beforeEach(() => {
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    },
  );
});
afterEach(() => {
  cleanup();
  themed.mockReturnValue(false);
  vi.unstubAllGlobals();
});

const card = (id: string, more: Partial<ServerUpdates> = {}): ServerUpdates => ({
  id,
  name: id,
  state: 'online',
  orbis: 0,
  system: 0,
  apps: 0,
  themes: 0,
  ...more,
});
const client = new QueryClient();
const asks = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
const show = (servers: ServerUpdates[], checking = false) => {
  const select = vi.fn();
  const list = servers.map(({ id, name }, index) => ({ id, name, local: index === 0 }));
  return {
    select,
    ...render(
      <ClusterContext.Provider value={{ data: { role: 'admin', servers: list }, selectedId: servers[0]?.id, select } as never}>
        <UpdateServers servers={servers} checking={checking} />
      </ClusterContext.Provider>,
      { wrapper: asks },
    ),
  };
};

it('says once that a server is suspended', () => {
  const page = show([card('Library'), card('Attic', { state: 'offline', label: 'Suspended' })]);
  expect(page.getAllByText('Suspended').length).toBeGreaterThan(0);
  expect(page.container.querySelectorAll('.update-server-os')[1]?.textContent).toBe('');
});

it('says on every card what waits there', () => {
  const page = show([
    card('Library', { orbis: 1, system: 12, apps: 2 }),
    card('Attic', { state: 'offline', label: 'Offline since 10:04', apps: 3 }),
    card('Cellar', { state: 'updating', orbis: 1 }),
    card('Barn', { failed: true, system: 2 }),
    card('Loft'),
  ]);
  expect(page.getAllByRole('radio').map((radio) => radio.getAttribute('aria-label'))).toEqual([
    'Library, 15 updates: Orbis, system and 2 apps',
    'Attic, Offline since 10:04',
    'Cellar, Updating',
    'Barn, Last update failed',
    'Loft, Up to date',
  ]);
  fireEvent.click(page.getByRole('radio', { name: /Attic/ }));
  expect(page.select).toHaveBeenCalledWith('Attic');
  expect(page.getAllByRole('radio').map((radio) => radio.tabIndex)).toEqual([0, -1, -1, -1, -1]);
  fireEvent.keyDown(page.getByRole('radio', { name: /Library/ }), { key: 'ArrowRight' });
  expect(page.select).toHaveBeenLastCalledWith('Attic');
  fireEvent.keyDown(page.getByRole('radio', { name: /Library/ }), { key: 'ArrowLeft' });
  expect(page.select).toHaveBeenLastCalledWith('Loft');
});

it('counts an Orbis update up on the card, and stands full for a moment when the server is back', async () => {
  const way = { at: 0.324, to: 0.324 };
  const cards = (hades: Partial<ServerUpdates>) => (
    <ClusterContext.Provider value={{ data: { servers: [] }, selectedId: 'Hades', select: vi.fn() } as never}>
      <UpdateServers servers={[card('Library'), card('Hades', hades)]} checking={false} />
    </ClusterContext.Provider>
  );
  const page = render(cards({ state: 'updating', label: 'Updating', way }), { wrapper: asks });
  const hades = () => page.getByRole('radio', { name: /Hades/ });
  expect(hades().getAttribute('aria-label')).toBe('Hades, Updating, 32%');
  page.rerender(cards({ state: 'updating', label: 'Connecting', way }));
  expect(hades().getAttribute('aria-label')).toBe('Hades, Connecting, 32%');
  page.rerender(cards({ state: 'checking', label: 'Connecting' }));
  expect(hades().getAttribute('aria-label')).toBe('Hades, Connecting');
  page.rerender(cards({ checkedAt: undefined }));
  expect(hades().getAttribute('aria-label')).toBe('Hades, Updated, 100%');
  await waitFor(() => expect(hades().getAttribute('aria-label')).toBe('Hades, Up to date'), { timeout: 3000 });
});

it('does not call a failed update done', () => {
  const cards = (hades: Partial<ServerUpdates>) => (
    <ClusterContext.Provider value={{ data: { servers: [] }, selectedId: 'Hades', select: vi.fn() } as never}>
      <UpdateServers servers={[card('Library'), card('Hades', hades)]} checking={false} />
    </ClusterContext.Provider>
  );
  const page = render(cards({ state: 'updating', way: { at: 0.9, to: 0.9 } }), { wrapper: asks });
  page.rerender(cards({ failed: true }));
  expect(page.getByRole('radio', { name: /Hades/ }).getAttribute('aria-label')).toBe('Hades, Last update failed');
});

it('keeps the cards while it looks for updates, and shows none for a single server', () => {
  const page = show([card('Library', { apps: 2 }), card('Attic')], true);
  expect(page.getAllByText('Checking').length).toBeGreaterThan(0);
  expect(page.queryByText('2 updates')).toBeNull();
  cleanup();
  expect(show([card('Library')]).container.innerHTML).toBe('');
});

it('gives a theme its own drop-down list', () => {
  themed.mockReturnValue(true);
  const page = show([card('Library'), card('Attic')]);
  expect(page.container.innerHTML).toBe('');
  page.rerender(
    <ClusterContext.Provider
      value={
        {
          data: {
            servers: [
              { id: 'a', name: 'a', local: true },
              { id: 'b', name: 'b' },
            ],
          },
          selectedId: 'a',
          select: vi.fn(),
        } as never
      }
    >
      <ThemedServerList />
    </ClusterContext.Provider>,
  );
  expect(page.getByRole('button', { name: 'Server' })).toBeVisible();
});

it('writes the parts and the time of the last check plainly', () => {
  expect(whatWaits(card('Library', { system: 1 }))).toBe('System');
  expect(whatWaits(card('Library', { apps: 1, themes: 2 }))).toBe('1 app and 2 themes');
  expect(whenChecked(undefined)).toBe('');
  expect(whenChecked('2026-12-28T10:00:00', new Date('2026-12-29T10:00:00'))).toMatch(/^Checked on .*28/);
  expect(whenChecked('2026-12-29T09:00:00', new Date('2026-12-29T10:00:00'))).toMatch(/^Checked at 0?9:00/);
});

it('chooses a server with the card and wakes a suspended one with its button', () => {
  const page = show([card('Library'), card('Attic', { state: 'offline', label: 'Suspended' })]);
  fireEvent.click(page.getByRole('radio', { name: 'Attic, Suspended' }));
  expect(page.select).toHaveBeenCalledExactlyOnceWith('Attic');
  expect(page.getByRole('button', { name: 'Wake Attic' }).closest('[role=radio]')).toBeNull();
});
