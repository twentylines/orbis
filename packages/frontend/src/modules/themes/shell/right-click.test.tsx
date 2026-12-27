import { appActions } from '@runtipi/common/schemas/theme/basics';
import { checkTemplate } from '@runtipi/common/schemas/theme/template';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { createIconSelection } from './icon-selection';
import { spotOf } from './right-click-spots';
import { defaultMenus, RightClick, withEveryAction, type Menus } from './right-click';

const world = vi.hoisted(() => ({ press: vi.fn(), cannot: ['update-app'] as string[], broken: false }));
vi.mock('@/desktop/app-launcher', () => ({ useOpenedApps: () => ({}) }));
vi.mock('@/desktop/preferences', () => ({ useDesktopPreferences: () => ({ preferences: { workspace: { pinnedApps: [] } } }) }));
vi.mock('../templates/page-arrangement', () => ({ useFormat: () => String }));
vi.mock('../templates/theme-scope', () => ({
  appRow: () => ({}),
  usePairedRows: () => [],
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

test('a widget on the desktop has a menu of its own, also over a button inside it', () => {
  document.body.innerHTML = `<section data-desk-widget="firstclock" aria-label="Clock"><button data-app="films:store">x</button></section>`;
  expect(spotOf(document.querySelector('button') as Element)).toEqual({ name: 'menu.widget', widget: 'firstclock', title: 'Clock' });
  document.body.innerHTML = '';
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

const places = `
  <div part="desktop" id="desk"><div part="desktop.icons" id="gap">
    <button data-icon="app:films:s" data-app="films:s"><i id="app"></i></button>
    <button data-icon="link:2"><i id="link"></i><b part="desktop.icon.label">Wiki</b></button>
    <button data-icon="page:bin"><i id="bin"></i></button></div>
    <div part="window" data-window="page:apps" id="edge"><div part="window.title"><i id="title"></i><button id="close"></button></div>
      <div part="window.toolbar" id="tools"></div>
      <div part="window.body" id="body"><p id="text">Words</p><a href="/" id="address">Address</a><input id="field"><div data-removed="link:2" id="removed"></div></div></div>
    <div part="taskbar" id="bar"><button part="taskbar.start" id="start"></button><button data-task="page:apps" id="task"></button><div part="tray" id="tray"></div></div>
  </div>
  <div part="window" data-app-window="films:s"><header part="window.title" id="app-title"></header><div part="window.body"><iframe id="frame"></iframe></div><i id="app-edge"></i></div>
  <div role="dialog"><p id="dialog"></p></div>`;
test('every place has its own menu, and only fields and apps keep the one of the browser', () => {
  document.body.innerHTML = places;
  const at = (id: string) => spotOf(document.getElementById(id) as HTMLElement);
  for (const id of ['desk', 'gap']) expect(at(id)).toEqual({ name: 'menu.desktop' });
  for (const id of ['bar', 'start', 'tray']) expect(at(id)).toEqual({ name: 'menu.taskbar' });
  for (const id of ['edge', 'title', 'close', 'task']) expect(at(id)).toEqual({ name: 'menu.window', window: 'page:apps' });
  for (const id of ['app-title', 'app-edge']) expect(at(id)).toEqual({ name: 'menu.window', window: 'app:films:s' });
  expect(at('app')).toEqual({ name: 'menu.app', app: 'films:s', icon: 'app:films:s' });
  expect(at('link')).toEqual({ name: 'menu.icon', icon: 'link:2', title: 'Wiki' });
  expect(at('bin')).toMatchObject({ name: 'menu.icon', icon: 'page:bin' });
  expect(at('removed')).toMatchObject({ name: 'menu.icon', icon: 'link:2', removed: true });
  for (const id of ['tools', 'body', 'text', 'address', 'dialog']) expect(at(id)).toBeNull();
  for (const id of ['field', 'frame']) expect(at(id)).toBeUndefined();
  document.body.innerHTML = '';
});

test('the menu of the browser never shows, not even with words chosen or the shift key', () => {
  open();
  document.body.append(Object.assign(document.createElement('p'), { textContent: 'Chosen words' }));
  const words = document.body.lastElementChild as HTMLElement;
  window.getSelection()?.selectAllChildren(words);
  document.elementFromPoint = () => null;
  expect(fireEvent.contextMenu(words, { shiftKey: true })).toBe(false);
  expect(fireEvent.contextMenu(document.body)).toBe(false);
  words.remove();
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

test('the menu of several icons offers only what fits all of them, and another icon is chosen alone', () => {
  const selection = createIconSelection();
  const ids = ['app:films:s', 'link:2', 'page:home'];
  const opened = vi.fn();
  for (const id of ids) selection.opens(id, () => opened(id));
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { enabled: false } } })}>
      <div className="theme-shell" part="desktop">
        <div part="desktop.icons">
          {ids.map((id) => (
            <button key={id} type="button" data-icon={id} data-pick={id}>
              {id}
            </button>
          ))}
        </div>
      </div>
      <RightClick menus={{}} host={{ asset: () => undefined }} windowOf={() => undefined} selection={selection} hasBin />
    </QueryClientProvider>,
  );
  const on = (id: string) => fireEvent.contextMenu(document.querySelector(`[data-pick="${id}"]`) as Element, { clientX: 5, clientY: 5 });
  selection.set(['app:films:s', 'link:2']);
  on('link:2');
  expect(screen.getByRole('menu').getAttribute('aria-label')).toBe('2 icons');
  expect(lines()).toEqual(['Open', 'Delete']);
  fireEvent.click(screen.getByRole('menuitem', { name: 'Delete' }));
  expect(world.press).toHaveBeenCalledWith('delete-icon', 'link:2 app:films:s');
  selection.set(ids);
  on('app:films:s');
  expect(lines()).toEqual(['Open']);
  fireEvent.click(screen.getByRole('menuitem', { name: 'Open' }));
  expect(opened).toHaveBeenCalledTimes(3);
  selection.set(['app:films:s', 'link:2']);
  on('page:home');
  expect([...selection.read()]).toEqual(['page:home']);
});
