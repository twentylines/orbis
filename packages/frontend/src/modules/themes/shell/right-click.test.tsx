import { appActions } from '@runtipi/common/schemas/theme/registry';
import { checkTemplate } from '@runtipi/common/schemas/theme/template';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { defaultMenus, RightClick, withEveryAction, type Menus } from './right-click';

const world = vi.hoisted(() => ({ press: vi.fn(), cannot: ['update-app'] as string[], broken: false }));
vi.mock('@/desktop/app-launcher', () => ({ useOpenedApps: () => ({}) }));
vi.mock('@/desktop/preferences', () => ({ useDesktopPreferences: () => ({ preferences: { workspace: { pinnedApps: [] } } }) }));
vi.mock('../templates/page-arrangement', () => ({ useFormat: () => String }));
vi.mock('../templates/theme-scope', () => ({
  appRow: () => ({}),
  useThemeScope: (nodes: unknown, { values }: { values: Record<string, string> }) => {
    if (world.broken && !Object.values(defaultMenus).includes(nodes as never)) throw new Error('A value nobody expected');
    return { types: { values: { 'app.stopped': 'flag' }, lists: {} }, values: { ...values, 'app.stopped': true }, lists: {} };
  },
}));
vi.mock('@/modules/widgets/template-actions', () => ({
  useTemplateActions: () => ({
    question: null,
    ticked: ({ action, target }: { action: string; target?: string }) => (action === 'sort-icons' ? target === 'name' : undefined),
    press: ({ action, target }: { action: string; target?: string }) =>
      world.cannot.includes(action) ? undefined : () => world.press(action, target),
  }),
}));
afterEach(() => {
  cleanup();
  world.press.mockReset();
  world.broken = false;
});

const menu = (source: string) => {
  const { nodes, messages } = checkTemplate(source, 'menu.app');
  expect(messages.filter(({ level }) => level === 'error')).toEqual([]);
  return nodes;
};
const line = (action: string, label: string, more = '') =>
  `<part name="menu.item" action="${action}" ${more}><part name="menu.item.label">${label}</part></part>`;
const open = (menus: Menus = {}) => {
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { enabled: false } } })}>
      <div part="desktop">
        <button type="button" data-app="films:store">
          Films
        </button>
        <input aria-label="Name" />
      </div>
      <RightClick menus={menus} host={{ asset: () => undefined }} windowOf={() => undefined} />
    </QueryClientProvider>,
  );
  fireEvent.contextMenu(screen.getByRole('button', { name: 'Films' }), { clientX: 5, clientY: 5 });
};
const lines = () => screen.getAllByRole('menuitem').map(({ textContent }) => textContent);

test('every action for an app stays reachable, whatever the menu of a theme leaves out', () => {
  const own = menu(line('open-app', 'Run'));
  const offered = JSON.stringify(withEveryAction(own));
  for (const action of appActions) {
    expect(offered).toContain(`"action":"${action}"`);
    expect(JSON.stringify(defaultMenus['menu.app'])).toContain(`"action":"${action}"`);
  }
  open({ 'menu.app': own });
  expect(lines().slice(0, 2)).toEqual(['Run', 'Open in new tab']);
  expect(lines()).not.toContain('Update');
  fireEvent.click(screen.getByRole('menuitem', { name: 'Run' }));
  expect(world.press).toHaveBeenCalledWith('open-app', 'films:store');
});

test('off greys a line, and what cannot be done now is left out', () => {
  open({ 'menu.app': menu(line('open-app', 'Run', 'kind="default" off="app.stopped"') + line('update-app', 'Renew')) });
  expect(screen.getByRole('menuitem', { name: 'Run' })).toHaveAttribute('aria-disabled', 'true');
  expect(screen.queryByRole('menuitem', { name: 'Renew' })).toBeNull();
});

test('a menu that breaks is replaced by the one of Orbis', () => {
  const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  world.broken = true;
  open({ 'menu.app': menu(line('open-app', 'Run')) });
  expect(lines()[0]).toBe('Open');
  error.mockRestore();
});

test('a field keeps the menu of the browser', () => {
  open();
  expect(fireEvent.contextMenu(screen.getByRole('textbox', { name: 'Name', hidden: true }))).toBe(true);
});

test('the desktop menu ticks the order of the icons', () => {
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { enabled: false } } })}>
      <div part="desktop" data-testid="desktop" />
      <RightClick menus={{}} host={{ asset: () => undefined }} windowOf={() => undefined} />
    </QueryClientProvider>,
  );
  fireEvent.contextMenu(screen.getByTestId('desktop'), { clientX: 5, clientY: 5 });
  const ticks = screen.getAllByRole('menuitemcheckbox').map((entry) => [entry.textContent, entry.getAttribute('aria-checked')]);
  expect(ticks).toEqual([
    ['Sort icons by name', 'true'],
    ['Sort icons by type', 'false'],
    ['Order icons as pinned', 'false'],
  ]);
  fireEvent.click(screen.getByText('Sort icons by type'));
  expect(world.press).toHaveBeenCalledWith('sort-icons', 'type');
});

test('letting go of the button that opened the menu chooses nothing', () => {
  open();
  const first = screen.getAllByRole('menuitem')[0] as HTMLElement;
  fireEvent.pointerUp(first, { button: 2, clientX: 6, clientY: 6 });
  expect(world.press).not.toHaveBeenCalled();
  fireEvent.pointerUp(first, { button: 2, clientX: 40, clientY: 16 });
  expect(world.press).toHaveBeenCalledTimes(1);
});
