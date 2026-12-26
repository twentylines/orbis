import { checkTemplate } from '@runtipi/common/schemas/theme/template';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { createMemoryRouter } from 'react-router';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { setLook, type ThemeOfLook } from '../active-look';
import { PageWindow } from '../workspace/page-window';
import type { PageWindow as WindowState, PageWorkspace } from '../workspace/page-workspace';
import { PageBar } from '../templates/page-parts';
import { createWindowFrame } from './window-frame';

const world = vi.hoisted(() => ({ broken: false }));
vi.mock('@/desktop/preferences', () => ({ useDesktopPreferences: () => ({ preferences: { serverName: 'Attic' } }) }));
vi.mock('@/desktop/window-stack', () => ({
  firstWindowDepth: 10,
  topWindow: () => 'page:settings.security',
  useTopWindow: () => 'page:settings.security',
  useWindowDepth: () => 0,
}));
vi.mock('@/desktop/app-launcher', () => ({ useOpenApps: () => ({ apps: [] }) }));
vi.mock('../templates/page-arrangement', () => ({ useFormat: () => String }));
vi.mock('../templates/theme-scope', () => ({
  useThemeScope: (_: unknown, { values }: { values: Record<string, string> }) => {
    if (world.broken) throw new Error('A value nobody expected');
    return { types: { values: { 'window.title': 'text', 'window.icon': 'image', 'window.address': 'text' }, lists: {} }, values, lists: {} };
  },
}));
vi.mock('@/modules/widgets/template-actions', async () => ({
  ShellActionsContext: (await import('react')).createContext({}),
  useTemplateActions: () => ({ press: () => undefined, question: null }),
}));

const template = `<part name="window.title"><part name="window.label">{window.title}</part><part name="window.controls"/></part>
<part name="window.menubar"/><part name="window.toolbar"/><part name="window.address"/><slot name="page"/><part name="window.status"/>`;
const workspace = { used: vi.fn(), placed: vi.fn(), drafts: () => ({}), minimise: vi.fn(), maximise: vi.fn(), close: vi.fn(), openPage: vi.fn() };
const useTheme = (source: string, windows?: ThemeOfLook['windows']) => {
  const { nodes, messages } = checkTemplate(source, 'window');
  expect(messages).toEqual([]);
  const window = createWindowFrame({ nodes, asset: () => undefined, icons: {} });
  setLook({
    id: 'hills',
    windows: true,
    categories: 'windows',
    theme: { identity: 'hills@1', pages: {}, window, windows } as unknown as ThemeOfLook,
  });
};
const client = new QueryClient();
const open = (more: Partial<WindowState> = {}, keys: string[] = ['here'], page: ReactNode = <input aria-label="Name of the server" />) => {
  const router = createMemoryRouter([{ path: '/settings', element: page }], {
    initialEntries: ['/settings?tab=security'],
  });
  const navigate = vi.spyOn(router, 'navigate').mockResolvedValue(undefined);
  const at = keys.indexOf('here');
  const item = {
    key: 'settings.security',
    page: 'settings',
    category: 'security',
    title: 'Security',
    instance: '1',
    order: 0,
    minimised: false,
    maximised: false,
    unsaved: false,
    handle: { router, keyAt: (delta: number) => keys[at + delta] },
    ...more,
  } as unknown as WindowState;
  const draw = (next: Partial<WindowState> = {}) => (
    <QueryClientProvider client={client}>
      <PageWindow
        window={{ ...item, ...next }}
        workspace={workspace as unknown as PageWorkspace}
        area={{ x: 0, y: 0, width: 1280, height: 700 }}
        categories="windows"
      />
    </QueryClientProvider>
  );
  return { ...render(draw()), draw, navigate };
};

beforeEach(() => {
  world.broken = false;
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
  act(() => setLook(null));
  vi.clearAllMocks();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

test('the frame of a theme names the window, says where the page is, and has every button', () => {
  useTheme(template);
  const { container, rerender, draw } = open();
  expect(screen.getByRole('region', { name: 'Security' })).toBeTruthy();
  expect(container.querySelector('[part~="window.address"]')?.textContent).toBe('Settings › Security');
  expect(container.querySelector('[part~="window.status"]')?.textContent).toBe('ReadyAttic');
  rerender(draw({ unsaved: true }));
  expect(screen.getByRole('region', { name: 'Security (unsaved changes)' })).toBeTruthy();
  expect(container.querySelector('[part~="window.status"]')?.textContent).toBe('Changes not savedAttic');
  fireEvent.click(screen.getByRole('button', { name: 'Close Security' }));
  expect(workspace.close).toHaveBeenCalledWith('settings.security');
});

test('the address uses the names of the theme', () => {
  useTheme(template, { settings: { title: 'Control Panel' }, 'settings.security': { title: 'User Accounts' } });
  const { container } = open();
  expect(container.querySelector('[part~="window.address"]')?.textContent).toBe('Control Panel › User Accounts');
});

test('back and forward are open only where this window has been', () => {
  useTheme(template);
  const { navigate } = open({}, ['before', 'here']);
  expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Forward' }).disabled).toBe(true);
  fireEvent.click(screen.getByRole('button', { name: 'Back' }));
  expect(navigate).toHaveBeenCalledWith(-1);
});

test('a menu bar the page brings stands where the theme has its own, and comes back to the page when the frame breaks', () => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  useTheme(template);
  const page = (
    <PageBar bar="menubar">
      <div part="window.menubar">File</div>
    </PageBar>
  );
  const { container, rerender, draw } = open({}, ['here'], page);
  const menus = () => container.querySelectorAll('[part~="window.menubar"]');
  expect(menus()).toHaveLength(1);
  expect(menus()[0]?.textContent).toBe('File');
  expect(menus()[0]?.compareDocumentPosition(container.querySelector('[part~="window.toolbar"]') as Element)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
  expect(menus()[0]?.closest('[part~="window.body"]')).toBeNull();
  world.broken = true;
  rerender(draw({ unsaved: true }));
  expect(menus()).toHaveLength(1);
  expect(menus()[0]?.closest('[part~="window.body"]')).not.toBeNull();
});

test('a frame without a label still gives the window its name', () => {
  useTheme('<part name="window.title"><part name="window.controls"/></part><slot name="page"/>');
  open();
  expect(screen.getByRole('region', { name: 'Security' })).toBeTruthy();
});

test('a frame that breaks takes nothing with it that somebody typed', () => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  useTheme(template);
  const { container, rerender, draw } = open();
  const field = screen.getByRole<HTMLInputElement>('textbox', { name: 'Name of the server' });
  fireEvent.change(field, { target: { value: 'Cellar' } });
  world.broken = true;
  rerender(draw({ unsaved: true }));
  expect(container.querySelector('[part~="window.menubar"]')).toBeNull();
  expect(screen.getByRole('button', { name: 'Close Security' })).toBeTruthy();
  expect(screen.getByRole('textbox', { name: 'Name of the server' })).toBe(field);
  expect(field.value).toBe('Cellar');
});
