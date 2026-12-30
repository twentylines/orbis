import { checkTemplate } from '@runtipi/common/schemas/theme/template';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterAll, afterEach, beforeEach, expect, test, vi } from 'vitest';
import { getInstalledAppsOptions } from '@/api-client/@tanstack/react-query.gen';
import type { DesktopIcons } from '@/desktop/desktop-icons';
import type { Look } from '../active-look';
import type { PageWindow, PageWorkspace } from '../workspace/page-workspace';
import { callFor } from '../workspace/attention';
import { Around } from '../workspace/themed-dashboard';
import { monthWeeks } from './clock-calendar';
import { createThemeShell } from './theme-shell';
import { menuPlace } from './use-bar-menu';

const world = vi.hoisted(() => ({
  top: null as string | null,
  apps: [] as { urn: string; name: string; visible: boolean; show: () => void; minimise: () => void }[],
  width: 1280,
  broken: false,
  press: vi.fn(),
  discard: vi.fn(),
  takeBack: vi.fn(),
  update: vi.fn(),
  icons: undefined as DesktopIcons | undefined,
}));
vi.mock('@/desktop/app-launcher', () => ({
  AppLauncherProvider: () => null,
  MinimizedApps: () => <i>minimised apps</i>,
  useOpenedApps: () => ({}),
  useOpenApps: () => ({ apps: world.apps, place: () => undefined }),
}));
vi.mock('@/desktop/app-window-area', () => ({ useAppWindowArea: () => ({ x: 0, y: 0, width: world.width, height: 700 }) }));
vi.mock('@/desktop/window-stack', () => ({
  useTopWindow: () => world.top,
  topWindow: () => world.top,
  startWindowStack: () => undefined,
  windowOrder: () => [],
}));
vi.mock('@/desktop/preferences', () => ({
  useDesktopPreferences: () => ({
    preferences: { workspace: { pinnedApps: ['films:s'], desktopIcons: world.icons } },
    syncState: 'saved',
    update: world.update,
  }),
}));
vi.mock('@/desktop/cluster', () => ({ ClusterConnection: () => null, useClusterConnection: () => 'connected', ClusterProvider: () => null }));
vi.mock('@/desktop/command-search', () => ({ CommandSearch: () => null }));
vi.mock('@/desktop/desktop-task-link', () => ({ DesktopTaskLink: () => null }));
vi.mock('@/context/app-context', () => ({ useAppContext: () => ({ user: { operator: false } }) }));
vi.mock('./shell-search', () => ({ useSearchRows: () => ({ text: '', type: () => undefined, rows: [] }), SearchField: () => <input /> }));
vi.mock('../templates/page-arrangement', () => ({ useFormat: () => String }));
const iconRows = vi.hoisted(() => ['films', 'maps'].map((name) => ({ id: `app:${name}:s`, title: name })));
vi.mock('../templates/theme-scope', () => ({
  useThemeScope: (_: unknown, { lists = {} }: { lists?: Record<string, { id: string }[]> } = {}) => {
    if (world.broken) throw new Error('A value nobody expected');
    const names = {
      windows: { id: 'text', title: 'text', icon: 'image' },
      pages: { id: 'text', title: 'text', icon: 'image' },
      apps: { title: 'text' },
      pinned: { id: 'text', title: 'text' },
    };
    return {
      types: { values: { 'user.name': 'text', 'clock.time': 'text' }, lists: names },
      values: { 'user.name': 'Ada', 'clock.time': '10:42' },
      lists: { pages: [{ id: 'page:store', title: 'Store', icon: 'page.store' }], apps: iconRows, pinned: iconRows.slice(0, 1), ...lists },
    };
  },
}));
vi.mock('@/modules/widgets/template-actions', async () => {
  const { createContext, useContext } = await import('react');
  const ShellActionsContext = createContext<Record<string, () => void>>({});
  return {
    ShellActionsContext,
    AskAppContext: createContext(null),
    useTemplateActions: (given?: Record<string, () => void>) => {
      const around = useContext(ShellActionsContext);
      return {
        question: null,
        discard: world.discard,
        takeBack: world.takeBack,
        ticked: () => undefined,
        press: ({ action, target }: { action: string; target?: string }) => (given ?? around)[action] ?? (() => world.press(action, target)),
      };
    },
  };
});

const bar = `<slot name="windows"/><part name="taskbar"><part name="taskbar.start">Go</part>
<part name="taskbar.tasks"><repeat items="windows"><part name="taskbar.task">{title}</part></repeat></part>
<part name="taskbar.switcher">Windows</part><part name="button" action="show-desktop">Desktop</part><part name="tray"><slot name="tray"/></part></part>`;
const page = (key: string, title: string, minimised = false) => ({ key, title, page: 'monitor', minimised, instance: 1 }) as unknown as PageWindow;
const workspace = { toggle: vi.fn(), minimise: vi.fn(), focus: vi.fn(), subscribe: () => () => undefined, read: () => none, openPage: vi.fn() };
const none: PageWindow[] = [];
const shellOf = (shell = bar, start?: string, corner = false, grouped = false) => {
  const parsed = checkTemplate(shell, 'shell');
  expect(parsed.messages.filter(({ level }) => level === 'error')).toEqual([]);
  return createThemeShell({
    shell: parsed.nodes,
    start: start ? checkTemplate(start, 'start').nodes : undefined,
    asset: () => undefined,
    icons: {},
    twice: false,
    corner,
    grouped,
  });
};
const client = new QueryClient({ defaultOptions: { queries: { enabled: false } } });
const around = (Shell: ReturnType<typeof shellOf> | undefined, windows: PageWindow[] = none, logOut = vi.fn(async () => undefined)) => (
  <QueryClientProvider client={client}>
    <Around
      look={{ id: 'hills', theme: { identity: 'hills@1', shell: Shell } } as unknown as Look}
      workspace={workspace as unknown as PageWorkspace}
      windows={windows}
      ending={false}
      logOut={logOut}
    />
  </QueryClientProvider>
);
const press = (name: string) => fireEvent.click(screen.getByRole('button', { name }));

beforeEach(() => {
  Object.assign(world, { top: null, apps: [], width: 1280, broken: false });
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
  vi.clearAllMocks();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
// A drag still listens for its click a moment after it ended.
afterAll(() => new Promise((done) => setTimeout(done, 80)));

test('pages and apps stand in one row, and a click on the one in front puts it away', () => {
  const app = { urn: 'gitea:store', name: 'Gitea', visible: true, show: vi.fn(), minimise: vi.fn() };
  Object.assign(world, { apps: [app], top: 'app:gitea:store' });
  const Shell = shellOf();
  const { rerender } = render(around(Shell, [page('monitor', 'Monitor')]));
  press('Monitor');
  expect(workspace.toggle).toHaveBeenCalledWith('monitor');
  expect(screen.getByRole('button', { name: 'Gitea' }).getAttribute('aria-pressed')).toBe('true');
  press('Gitea');
  expect(app.minimise).toHaveBeenCalledOnce();
  world.apps = [{ ...app, visible: false }];
  rerender(around(Shell, [page('monitor', 'Monitor')]));
  press('Gitea');
  expect(app.show).toHaveBeenCalledOnce();
  expect(screen.queryByText('minimised apps')).toBeNull();
});

test('windows of one page share a button once the bar is full, and it opens a list of them', async () => {
  const wide = vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
    const row = this.closest('[part~="taskbar.tasks"]');
    const at = row ? [...row.querySelectorAll('[part~="taskbar.task"]')].indexOf(this) : -1;
    return new DOMRect(at < 0 ? 0 : at * 100, 0, at < 0 ? 250 : 100, 20);
  });
  const Shell = shellOf(bar.replace('{title}', '{title}<if data="count"> {count}</if>'), undefined, false, true);
  const windows = [page('monitor.usage', 'Usage'), page('store', 'Store'), page('monitor.sensors', 'Sensors')].map((one) =>
    one.key === 'store' ? { ...one, page: 'store' as const } : one,
  );
  const { container, rerender } = render(around(Shell, windows));
  const buttons = () => [...container.querySelectorAll('[part~="taskbar.task"]')].map((button) => button.textContent);
  expect(buttons()).toEqual(['Monitor 2', 'Store']);
  const group = screen.getByRole('button', { name: 'Monitor, 2 windows' });
  expect(group.dataset).toMatchObject({ group: 'true', tasks: 'page:monitor.usage page:monitor.sensors' });
  fireEvent.keyDown(group, { key: 'Enter' });
  fireEvent.click(await screen.findByRole('menuitem', { name: 'Sensors' }));
  expect(workspace.toggle).toHaveBeenCalledWith('monitor.sensors');
  rerender(around(Shell, windows.slice(0, 2)));
  expect(buttons()).toEqual(['Usage', 'Store']);
  wide.mockRestore();
});

test('a window behind others calls until somebody looks at it', () => {
  world.top = 'page:store';
  const Shell = shellOf();
  const windows = [page('monitor', 'Monitor'), page('store', 'Store')];
  const { rerender } = render(around(Shell, windows));
  act(() => {
    callFor('page:monitor');
    callFor('page:store');
  });
  const flashes = (name: string) => screen.getByRole('button', { name }).dataset.flash;
  expect([flashes('Monitor'), flashes('Store')]).toEqual(['true', undefined]);
  world.top = 'page:monitor';
  rerender(around(Shell, [...windows]));
  expect(flashes('Monitor')).toBeUndefined();
});

test('the desktop button brings back only what it put away', () => {
  const Shell = shellOf();
  const { rerender } = render(around(Shell, [page('monitor', 'Monitor'), page('store', 'Store', true)]));
  press('Desktop');
  expect(workspace.minimise.mock.calls).toEqual([['monitor']]);
  rerender(around(Shell, [page('monitor', 'Monitor', true), page('store', 'Store', true)]));
  press('Desktop');
  expect(workspace.focus.mock.calls).toEqual([['monitor']]);
});

test('a small screen lists the windows behind one button', () => {
  world.width = 390;
  render(around(shellOf(), [page('monitor', 'Monitor')]));
  expect(screen.queryByRole('button', { name: 'Monitor' })).toBeNull();
  expect(screen.getByRole('button', { name: 'Open windows, 1' })).toBeTruthy();
});

test('a theme with a start button and no menu of its own gets one that reaches every page and logs out', () => {
  const logOut = vi.fn(async () => undefined);
  render(around(shellOf(), none, logOut));
  press('Go');
  press('Store');
  expect(world.press).toHaveBeenCalledWith('open-page', 'store');
  expect(screen.queryByRole('navigation', { name: 'Start' })).toBeNull();
  press('Go');
  press('Log out');
  expect(logOut).toHaveBeenCalledOnce();
});

test('Escape closes the menu and gives the keyboard back', () => {
  render(around(shellOf()));
  press('Go');
  expect(document.activeElement?.closest('[part~="start.menu"]')).toBeTruthy();
  fireEvent.keyDown(document.activeElement as Element, { key: 'Escape' });
  expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Go' }));
});

test('a theme that offers no way to log out gets one from Orbis', () => {
  const logOut = vi.fn(async () => undefined);
  render(around(shellOf('<slot name="windows"/><part name="taskbar"><part name="search.field"/><slot name="tray"/></part>'), none, logOut));
  press('Log out');
  expect(logOut).toHaveBeenCalledOnce();
  cleanup();
  render(around(shellOf(bar, '<part name="start.item" action="power">Off</part>')));
  expect(screen.queryByRole('button', { name: 'Log out' })).toBeNull();
});

test('bars that break are replaced by plain ones, now or later, and the place of the windows stays', () => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const Shell = shellOf();
  const { container, rerender } = render(around(Shell));
  world.broken = true;
  act(() => rerender(around(Shell, [page('monitor', 'Monitor')])));
  expect(screen.queryByRole('button', { name: 'Go' })).toBeNull();
  expect(screen.getByRole('button', { name: 'Open Store' })).toBeTruthy();
  expect(container.querySelectorAll('[data-window-area]')).toHaveLength(1);
});

test('the menu stays inside the screen, above a bar at the bottom and below one at the top', () => {
  const view = { width: 1000, height: 800 };
  expect(menuPlace({ left: 900, right: 950, top: 760, bottom: 800 }, { width: 300 }, view)).toEqual({ left: 700, bottom: 40, maxHeight: 756 });
  expect(menuPlace({ left: 0, right: 50, top: 0, bottom: 30 }, { width: 1200 }, view)).toEqual({ left: 0, top: 30, maxHeight: 766 });
});

const clock =
  '<slot name="windows"/><part name="taskbar"><part name="taskbar.start">Go</part><part name="tray"><slot name="tray"/><part name="tray.clock">{clock.time}</part></part></part>';
test('the clock opens a calendar with today in it, and another month on request', async () => {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date(2026, 11, 26, 12) });
  render(around(shellOf(clock)));
  press('10:42');
  const days = () => [...document.querySelectorAll('[part="calendar.day"]')];
  expect(document.querySelectorAll('[part="calendar.weekday"]')).toHaveLength(7);
  expect(days()).toHaveLength(42);
  expect(days().filter((day) => !day.hasAttribute('data-outside'))).toHaveLength(31);
  expect(days().filter((day) => day.getAttribute('data-today') === 'true')).toEqual([document.querySelector('[aria-current="date"]')]);
  expect(document.querySelector('[data-today]')?.textContent).toBe('26');
  press('Next month');
  expect(document.querySelector('[part="popover.title"]')?.textContent).toContain('2027');
  expect(document.querySelector('[data-today]')).toBeNull();
  fireEvent.keyDown(screen.getByRole('button', { name: 'Next month' }), { key: 'Escape' });
  expect(document.querySelector('[part="calendar"]')).toBeNull();
  expect(document.activeElement?.textContent).toBe('10:42');
  vi.useRealTimers();
});

test('a month begins on the first day of the week', () => {
  expect(monthWeeks(2026, 11, 1)[0]?.map((day) => day.getDate())).toEqual([30, 1, 2, 3, 4, 5, 6]);
  expect(monthWeeks(2026, 11, 7)[0]?.map((day) => day.getDate())).toEqual([29, 30, 1, 2, 3, 4, 5]);
  expect(monthWeeks(2026, 1, 7)[0]?.[0]?.getDate()).toBe(1);
});

test('messages come up at the tray or in the box of the theme, and go back to their place without it', () => {
  const { dataset, style } = document.documentElement;
  const view = render(around(shellOf(clock)));
  expect(dataset.notices).toBeUndefined();
  view.rerender(around(shellOf(clock, undefined, true)));
  expect(dataset.notices).toBe('corner');
  expect(style.getPropertyValue('--notices-width')).toBe('1280px');
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({ left: 10, top: 20, width: 300, height: 90 } as DOMRect);
  view.rerender(around(shellOf(`<div class="log"><slot name="messages"/></div>${clock}`)));
  expect(dataset.notices).toBe('box');
  expect(style.getPropertyValue('--notices-inset')).toBe(`20px ${window.innerWidth - 310}px auto auto`);
  view.rerender(around(undefined));
  expect(dataset.notices).toBeUndefined();
  expect(style.getPropertyValue('--notices-inset')).toBe('');
});

const iconsOf = (bin: string) => `<part name="desktop.icons"><part name="desktop.icon" action="open-page" target="home">Home</part>${bin}
<repeat items="pinned"><part name="desktop.icon"><part name="desktop.icon.label">{title}</part></part></repeat></part><slot name="windows"/>
<part name="taskbar"><part name="taskbar.start">Go</part></part>`;
const withBin = iconsOf('<part name="desktop.icon" action="open-page" target="bin">Bin</part>');
const installed = ['films', 'maps'].map((name, at) => ({ info: { urn: `${name}:s` }, app: { status: 'running', createdAt: 10 + at } }));
const names = () => [...document.querySelectorAll('[data-icon]')].map((icon) => icon.getAttribute('data-icon'));

test('a new app stands on a desktop with a bin, and no other desktop changes', () => {
  client.setQueryData(getInstalledAppsOptions().queryKey, { installed } as never);
  world.icons = { since: 10 };
  const plain = render(around(shellOf(iconsOf(''))));
  expect(names()).toEqual(['page:home', 'app:films:s']);
  plain.unmount();
  render(around(shellOf(withBin)));
  expect(names()).toEqual(['page:home', 'page:bin', 'app:films:s', 'app:maps:s']);
  expect(document.querySelector<HTMLElement>('[data-icon="app:maps:s"]')?.style.order).toBe('1');
});

test('an icon goes into the bin when it is dropped there, and asks first with the Delete key', () => {
  world.icons = { since: 10, places: { 'app:maps:s': [1, 4] } };
  render(around(shellOf(withBin)));
  const icon = document.querySelector('[data-icon="app:maps:s"]') as HTMLElement;
  const bin = document.querySelector('[data-icon="page:bin"]') as HTMLElement;
  const home = document.querySelector('[data-icon="page:home"]') as HTMLElement;
  for (const each of [icon, home]) Object.assign(each, { setPointerCapture: () => undefined, hasPointerCapture: () => false });
  document.elementFromPoint = () => bin;
  const drag = (from: HTMLElement, end: () => void) => {
    fireEvent.pointerDown(from, { button: 0, isPrimary: true, clientX: 10, clientY: 10 });
    fireEvent.blur(home);
    fireEvent.pointerMove(window, { clientX: 90, clientY: 90 });
    end();
    fireEvent.click(from, { detail: 1 });
  };
  drag(icon, () => {
    expect(document.querySelector('.shell-dragged')).not.toBeNull();
    expect(bin.dataset.state).toBe('active');
    fireEvent.keyDown(window, { key: 'Escape' });
  });
  expect(document.querySelector('.shell-dragged')).toBeNull();
  expect(world.discard).not.toHaveBeenCalled();
  drag(home, () => fireEvent.pointerUp(window, { clientX: 90, clientY: 90 }));
  expect(world.discard).not.toHaveBeenCalled();
  drag(icon, () => fireEvent.pointerUp(window, { clientX: 90, clientY: 90 }));
  expect(world.discard).toHaveBeenCalledWith(['app:maps:s']);
  expect(bin.dataset.state).toBeUndefined();
  expect(icon.style.cursor).toBe('');
  expect(world.press).not.toHaveBeenCalledWith('open-app', expect.anything());
  fireEvent.keyDown(icon, { key: 'Delete' });
  expect(world.press).toHaveBeenCalledWith('delete-icon', 'app:maps:s');
});

test('an entry of the open bin can be carried to the desktop, and only there', () => {
  client.setQueryData(getInstalledAppsOptions().queryKey, {
    installed: installed.map((one) => ({ ...one, info: { ...one.info, name: 'maps', categories: [] } })),
  } as never);
  world.icons = { since: 10, removed: { 'app:maps:s': { at: 5, made: 11 } } };
  render(around(shellOf(withBin)));
  const bin = document.createElement('section');
  bin.dataset.window = 'page:bin';
  bin.innerHTML = '<div part="list.item" data-removed="app:maps:s"><b>maps</b></div>';
  document.body.append(bin);
  const entry = bin.firstElementChild as HTMLElement;
  Object.assign(entry, { setPointerCapture: () => undefined, hasPointerCapture: () => false });
  const bare = document.createElement('div');
  bare.setAttribute('part', 'desktop');
  document.body.append(bare);
  const carry = (over: Element, end: () => void, pointerType = 'mouse') => {
    document.elementFromPoint = () => over;
    fireEvent.pointerDown(entry.firstElementChild as Element, { button: 0, isPrimary: true, clientX: 10, clientY: 10, pointerType });
    fireEvent.pointerMove(window, { clientX: 300, clientY: 200, pointerType });
    end();
  };
  const letGo = () => fireEvent.pointerUp(window, { clientX: 300, clientY: 200 });
  const copy = () => document.querySelector('.shell-dragged [part="desktop.icon"][data-dragging="true"]')?.textContent;
  carry(bare, () => {
    expect(copy()).toBe('maps');
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(copy()).toBeUndefined();
    letGo();
  });
  carry(entry, letGo);
  carry(document.querySelector('[data-icon="page:bin"]') as Element, letGo);
  carry(document.querySelector('[part="taskbar"]') as Element, letGo);
  carry(bare, letGo, 'touch');
  expect(world.takeBack).not.toHaveBeenCalled();
  carry(bare, letGo);
  expect(world.takeBack).toHaveBeenCalledWith(['app:maps:s'], { x: 300, y: 200 });
  expect(copy()).toBeUndefined();
  bin.remove();
  bare.remove();
});
