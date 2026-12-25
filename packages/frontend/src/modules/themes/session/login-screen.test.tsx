import { checkTemplate } from '@runtipi/common/schemas/theme/template';
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { AuthLayout } from '@/components/layouts/auth/layout';
import { setLook, type ThemeOfLook } from '../active-look';
import { createLoginScreen } from './login-screen';

vi.mock('@/desktop/preferences', () => ({
  readCachedDesktopPreferences: () => ({ appearance: { timeFormat: '24h' } }),
  useDesktopDisplay: () => ({ preferences: { serverName: 'Attic', appearance: {}, preset: 'frost' }, resolvedMode: 'light' }),
}));
vi.mock('@/desktop/appearance-cache', () => ({ desktopMaterialForMode: () => ({ transparency: 'solid' }) }));
vi.mock('@/desktop/wallpaper-presets', () => ({ resolveWallpaperKey: () => 'none' }));
vi.mock('@/desktop/wallpaper', () => ({ DesktopWallpaper: () => null }));

const useLogin = (login: ThemeOfLook['login']) =>
  setLook({ id: 'hills', windows: false, categories: 'cards', theme: { identity: 'hills@1', login } as unknown as ThemeOfLook });
const form = <input aria-label="Password" />;
afterEach(() => {
  cleanup();
  act(() => setLook(null));
  vi.restoreAllMocks();
});

test('a theme draws the page around the form of Orbis', () => {
  const { nodes, messages } = checkTemplate('<h2>Welcome to {server.name}</h2><slot name="form"/>', 'login');
  expect(messages).toEqual([]);
  useLogin(createLoginScreen(nodes, () => undefined));
  const { container } = render(<AuthLayout>{form}</AuthLayout>);
  expect(screen.getByRole('heading').textContent).toBe('Welcome to Attic');
  expect(screen.getByLabelText('Password')).toBeTruthy();
  expect(container.querySelector('.card')).toBeNull();
});

test('nobody is locked out by a page that breaks', () => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  useLogin(() => {
    throw new Error('A value nobody expected');
  });
  const { container } = render(<AuthLayout>{form}</AuthLayout>);
  expect(container.querySelector('.card')?.contains(screen.getByLabelText('Password'))).toBe(true);
});

test('creating the first account always looks like Orbis', () => {
  useLogin(() => <p>Hills</p>);
  render(<AuthLayout setup>{form}</AuthLayout>);
  expect(screen.queryByText('Hills')).toBeNull();
  expect(screen.getByLabelText('Password')).toBeTruthy();
});
