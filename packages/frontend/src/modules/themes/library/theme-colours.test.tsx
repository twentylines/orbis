import { palettesFrom } from '@runtipi/common/schemas/colour-palette';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { type Look, setLook } from '../active-look';
import { ThemeColourSetting } from './theme-colours';
import type { InstalledTheme } from './themes-api';

const { sent, wearLook, followChoice, server } = vi.hoisted(() => ({
  sent: [] as { call: string; body: unknown }[],
  wearLook: vi.fn(async (_choice: unknown) => true),
  followChoice: vi.fn(async () => undefined),
  server: { answer: (_call: string, _body: unknown): unknown => ({}) },
}));
vi.mock('@/context/app-context', () => ({ useAppContext: () => ({ user: { id: 7, operator: true } }) }));
vi.mock('@/desktop/preferences', () => ({ useDesktopPreferences: () => ({ preferences: {}, resolvedMode: 'light' }) }));
vi.mock('@/desktop/window-visibility', () => ({ useWindowVisible: () => true }));
vi.mock('../loader/theme-loader', () => ({ wearLook, followChoice }));
vi.mock('@/lib/dashboard-session-transport', () => ({
  dashboardFetch: async (url: string, init?: RequestInit) => {
    const call = `${init?.method ?? 'GET'} ${url}`;
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    if (init?.method && init.method !== 'GET') sent.push({ call, body });
    const value = server.answer(call, body);
    return value instanceof Response ? value : Response.json(value);
  },
}));

const theme = (id: string, digest = 'a') =>
  ({
    id,
    digest: digest.repeat(64),
    name: id === 'hills' ? 'Hills' : 'Hills copy',
    version: '1.0.0',
    schemes: [],
    source: 'file',
    withdrawn: null,
    look: { id, url: '/look' },
  }) as unknown as InstalledTheme;
const look = (id: string) => setLook({ id, theme: { name: 'Hills', scheme: 'sage', decides: new Set(['palette']) } } as unknown as Look);
const show = (one: InstalledTheme) =>
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <ThemeColourSetting theme={one} scheme="sage" />
    </QueryClientProvider>,
  );
afterEach(() => {
  cleanup();
  act(() => setLook(null));
  sent.length = 0;
  vi.clearAllMocks();
});

test('a theme gets a copy with the colours on the screen, and the copy is put on', async () => {
  look('hills');
  server.answer = (call) =>
    call.endsWith('/copy') ? { id: 'hills-copy', name: 'Hills copy' } : { manage: true, themes: [theme('hills'), theme('hills-copy')] };
  show(theme('hills'));
  fireEvent.click(screen.getByRole('button', { name: 'Make an editable copy' }));
  await waitFor(() => expect(wearLook).toHaveBeenCalledWith(expect.objectContaining({ theme: 'hills-copy', scheme: null })));
  expect(sent).toEqual([{ call: 'POST /api/themes/hills/copy', body: { scheme: 'sage' } }]);
});

test('the colours of a copy are edited in the same editor, and many changes are sent as one', async () => {
  look('hills-copy');
  const palettes = palettesFrom('#316ac5');
  server.answer = () => ({ digest: 'a', isCopy: true, hasColours: true, modes: ['light'], palettes, usual: palettes });
  show(theme('hills-copy'));
  fireEvent.click(await screen.findByRole('button', { name: 'Main colour' }));
  expect(screen.queryByRole('button', { name: 'Dark' })).toBeNull();
  const field = screen.getByRole('textbox');
  for (const value of ['#7a3cff', '#7a3c00']) {
    fireEvent.change(field, { target: { value } });
    fireEvent.blur(field);
  }
  await waitFor(() => expect(followChoice).toHaveBeenCalled());
  expect(sent).toEqual([
    { call: 'PUT /api/themes/hills-copy/colours', body: { colours: { light: { accent: '#7a3c00' }, dark: { accent: '#7a3c00' } } } },
  ]);
});

test('a refused change says why and shows the saved colours again', async () => {
  look('hills-copy');
  const palettes = palettesFrom('#316ac5');
  server.answer = (call) =>
    call.startsWith('PUT')
      ? Response.json({ message: 'All themes together may take 95 MB.' }, { status: 409 })
      : { digest: 'a', isCopy: true, hasColours: true, modes: ['light'], palettes, usual: palettes };
  show(theme('hills-copy'));
  fireEvent.click(await screen.findByRole('button', { name: 'Main colour' }));
  const field = screen.getByRole<HTMLInputElement>('textbox');
  fireEvent.change(field, { target: { value: '#7a3cff' } });
  fireEvent.blur(field);
  expect((await screen.findByRole('alert')).textContent).toBe('All themes together may take 95 MB.');
  await waitFor(() => expect(screen.getByRole<HTMLInputElement>('textbox').value.toLowerCase()).toBe(palettes.light.accent));
});
