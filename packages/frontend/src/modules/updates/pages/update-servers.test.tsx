import { cleanup, fireEvent, render } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ClusterContext } from '@/desktop/cluster-context';
import { type ServerUpdates, ThemedServerList, UpdateServers, whatWaits, whenChecked } from './update-servers';

const themed = vi.hoisted(() => vi.fn(() => false));
vi.mock('@/modules/themes/theme-box', () => ({ useThemed: themed }));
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
const show = (servers: ServerUpdates[], checking = false) => {
  const select = vi.fn();
  const list = servers.map(({ id, name }, index) => ({ id, name, local: index === 0 }));
  return {
    select,
    ...render(
      <ClusterContext.Provider value={{ data: { servers: list }, selectedId: servers[0]?.id, select } as never}>
        <UpdateServers servers={servers} checking={checking} />
      </ClusterContext.Provider>,
    ),
  };
};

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
