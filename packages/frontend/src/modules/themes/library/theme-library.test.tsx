import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { setLook, type Look } from '../active-look';
import type { InstalledTheme } from './themes-api';
import { ThemeSetting } from './theme-setting';
import { ThemeStore } from './theme-store';

const { answers, asked, user, update, tryLook, returnToOrbis } = vi.hoisted(() => ({
  answers: new Map<string, (init?: RequestInit) => Response>(),
  asked: [] as string[],
  user: { id: 7, operator: true },
  update: vi.fn(),
  tryLook: vi.fn(async (_choice: unknown) => true),
  returnToOrbis: vi.fn(async () => true),
}));
vi.mock('@/context/app-context', () => ({ useAppContext: () => ({ user }) }));
vi.mock('@/desktop/preferences', () => ({ useDesktopPreferences: () => ({ preferences: {}, update }) }));
vi.mock('@/desktop/window-visibility', () => ({ useWindowVisible: () => true }));
vi.mock('../loader/theme-loader', () => ({ tryLook, returnToOrbis, followChoice: async () => undefined }));
vi.mock('@/lib/dashboard-session-transport', () => ({
  dashboardFetch: async (url: string, init?: RequestInit) => {
    const call = `${init?.method ?? 'GET'} ${url}`;
    asked.push(call);
    return answers.get(call)?.(init) ?? Response.json({});
  },
}));

const hills: InstalledTheme = {
  id: 'hills',
  digest: 'a'.repeat(64),
  name: 'Hills',
  version: '1.0.0',
  schemes: [],
  screenshots: [],
  bytes: 1,
  source: 'file',
  withdrawn: null,
  problem: null,
  look: { id: 'hills', name: 'Hills', version: '1.0.0', api: 1, url: '/look.json' },
  update: null,
};
const installed = (...themes: InstalledTheme[]) =>
  answers.set('GET /api/themes', () => Response.json({ manage: user.operator, problem: null, themes }));
const show = (page: React.ReactNode) =>
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <MemoryRouter>{page}</MemoryRouter>
    </QueryClientProvider>,
  );
const press = (name: string) => fireEvent.click(screen.getByRole('button', { name }));

beforeEach(() => {
  answers.set('GET /api/themes/catalogue', () => Response.json({ available: false, problem: null, themes: [] }));
  answers.set('GET /api/themes/sign-in', () => Response.json({ theme: null, mode: null, scheme: null, look: null }));
});
afterEach(() => {
  cleanup();
  act(() => setLook(null));
  answers.clear();
  asked.length = 0;
  user.operator = true;
  tryLook.mockReset().mockResolvedValue(true);
  returnToOrbis.mockReset().mockResolvedValue(true);
});

test('refresh checks the store again and shows the download requirements', async () => {
  installed();
  answers.set('GET /api/themes/catalogue', () => Response.json({ available: true, themes: [] }));
  answers.set('GET /api/themes/catalogue?refresh=1', () =>
    Response.json({
      available: true,
      themes: [{ id: 'hills', name: 'Hills', newest: { version: '1.0.0', engine: '1.2', orbis: '1.0.1', bytes: 2048 } }],
    }),
  );
  show(<ThemeStore />);
  await screen.findByText('No themes in the store yet.');
  press('Refresh');
  expect(await screen.findByText('2.0 KB · Needs theme engine 1.2 · Orbis 1.0.1')).toBeTruthy();
});

test.each(['Install', 'Update'])('%s submits the shown package and refreshes a changed offer', async (action) => {
  const offer = { version: '1.1.0', sha256: 'b'.repeat(64) };
  const next = { version: '2.0.0', sha256: 'c'.repeat(64) };
  let shown = offer;
  let submitted: unknown;
  answers.set('GET /api/themes', () =>
    Response.json({ manage: true, themes: action === 'Install' ? [] : [{ ...hills, source: 'catalogue', update: shown }] }),
  );
  answers.set('GET /api/themes/catalogue', () =>
    Response.json({ available: true, themes: [{ id: 'hills', name: 'Hills', installed: action === 'Update' ? '1.0.0' : null, newest: shown }] }),
  );
  answers.set('POST /api/themes/catalogue/hills', (init) => {
    submitted = JSON.parse(String(init?.body));
    shown = next;
    return Response.json({ message: 'The offer changed.' }, { status: 409 });
  });
  show(<ThemeStore />);
  fireEvent.click(await screen.findByRole('button', { name: action }));
  expect(await screen.findByText('The offer changed.')).toBeTruthy();
  expect(submitted).toEqual(offer);
  expect(await screen.findByText(/Version 2\.0\.0/)).toBeTruthy();
});

test('a theme that cannot be shown leaves everything as it is and says why', async () => {
  installed(hills);
  tryLook.mockRejectedValue(new Error('Its files could not be read.'));
  show(<ThemeStore />);
  await screen.findByText('Hills');
  press('Use');
  expect(await screen.findByText('Its files could not be read.')).toBeTruthy();
  expect(screen.getByText('Using Default.')).toBeTruthy();
});

test('a member chooses, and changes nothing for others', async () => {
  user.operator = false;
  installed(hills);
  show(<ThemeStore />);
  await screen.findByText('Hills');
  expect(screen.getAllByRole('button').map((button) => button.textContent)).toEqual(['Use']);
  expect(asked).toEqual(['GET /api/themes']);
});

test('a theme with a problem gives its reason and cannot be used', async () => {
  installed({ ...hills, look: null, problem: 'Its files are damaged.' }, { ...hills, id: 'lake', name: 'Lake', withdrawn: 'Too slow.' });
  show(<ThemeStore />);
  expect(await screen.findByText('Its files are damaged.')).toBeTruthy();
  expect(screen.getByText('Switched off: Too slow.')).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Use' })).toBeNull();
  expect(screen.getAllByRole('button', { name: 'Allow again' })).toHaveLength(1);
});

test('a withdrawn theme still on screen offers a safe way back', async () => {
  installed({ ...hills, look: null, withdrawn: 'Too slow.' });
  setLook({ id: 'hills', windows: false, categories: 'cards', theme: { name: 'Hills', scheme: null } } as Look);
  show(<ThemeStore />);
  await screen.findByText('Withdrawn. Too slow. Select “Use Default” to switch now.');
  expect(screen.getByRole('button', { name: 'Use Default' })).toBeTruthy();
});

test('removing the theme on the screen waits for unsaved work', async () => {
  installed(hills);
  returnToOrbis.mockResolvedValue(false);
  setLook({ id: 'hills', windows: false, categories: 'cards', theme: { name: 'Hills', scheme: null } } as Look);
  show(<ThemeStore />);
  await screen.findByText('In use');
  press('Remove');
  fireEvent.click((await screen.findAllByRole('button', { name: 'Remove' })).at(-1) as HTMLElement);
  await waitFor(() => expect(returnToOrbis).toHaveBeenCalledOnce());
  expect(asked.some((call) => call.startsWith('DELETE'))).toBe(false);
});

test('without a list Settings still offers Default and says what is wrong', async () => {
  answers.set('GET /api/themes', () => Response.json({ message: 'The list is damaged.' }, { status: 503 }));
  show(<ThemeSetting />);
  expect(await screen.findByText('The installed themes could not be read.')).toBeTruthy();
  expect(screen.getByRole('button', { name: /Theme/ }).textContent).toContain('Default');
});

test('operators choose what the Turn off box of a theme acts on, and only while a theme draws one', async () => {
  installed(hills);
  const control = () => screen.queryByRole('button', { name: /Turn off and Restart control/ });
  const wear = (power?: () => null) =>
    act(() => setLook({ id: 'hills', windows: false, categories: 'cards', theme: { name: 'Hills', scheme: null, power } } as unknown as Look));
  show(<ThemeSetting />);
  expect(control()).toBeNull();
  wear();
  expect(control()).toBeNull();
  wear(() => null);
  expect(control()?.textContent).toContain('Orbis');
  fireEvent.keyDown(control() as HTMLElement, { key: 'ArrowDown' });
  fireEvent.click(await screen.findByRole('menuitemradio', { name: 'This server' }));
  expect(update).toHaveBeenCalledWith({ powerControl: 'server' });
  cleanup();
  user.operator = false;
  show(<ThemeSetting />);
  expect(control()).toBeNull();
});
