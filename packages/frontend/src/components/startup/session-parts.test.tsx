import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeAll, expect, it, vi } from 'vitest';
import { RecoveryScene } from '@/components/recovery-progress/recovery-scene';
import { AuthLayout } from '@/components/layouts/auth/layout';
import { AppWindow } from '@/desktop/app-window';
import type { AppWindowMode } from '@/desktop/app-window-layout';
import { ConfirmationDialog, confirmDiscard, resolveConfirmation } from '@/desktop/confirmation';
import { SystemToolbar } from '@/desktop/system-toolbar';
import { WallpaperLayer } from '@/desktop/wallpaper-layer';
import { ConfirmDialog } from '@/modules/app/components/dialogs/confirm-dialog';
import { LoginForm } from '@/modules/auth/components/login-form';
import { TotpForm } from '@/modules/auth/components/totp-form/totp-form';
import ResetPasswordPage from '@/modules/auth/pages/reset-password-page';
import { SentinelShutdown } from '@/modules/settings/containers/sentinel-shutdown';
import { expectStates, part, parts } from '@/tests/theme-parts';
import { StartupSurface } from './startup-surface';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/desktop/preferences', async (load) => {
  const module = await load<typeof import('@/desktop/preferences')>();
  const display = () => ({ preferences: module.defaultDesktopPreferences, resolvedMode: 'dark', update: () => undefined });
  return { ...module, useDesktopDisplay: display, useDesktopPreferences: display };
});
vi.mock('@/desktop/wallpaper', () => ({ DesktopWallpaper: () => null }));
vi.mock('@/desktop/motion-preferences', () => ({ useReducedMotion: () => true, useReducedTransparency: () => true }));

beforeAll(() => {
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener() {}, removeEventListener() {} }));
  vi.stubGlobal('fetch', () => Promise.reject(new Error('Tests are offline.')));
});
afterEach(cleanup);

const nothing = () => undefined;
const within = (children: ReactNode) => (
  <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
    <MemoryRouter>{children}</MemoryRouter>
  </QueryClientProvider>
);

it('login with its picture, title, text and form', () => {
  const page = (loading: boolean, error?: string) =>
    within(
      <AuthLayout>
        <LoginForm
          onSubmit={nothing}
          loading={loading}
          loginType="account"
          onPasskey={nothing}
          warmPasskey={nothing}
          passkeyAvailable
          error={error}
          onEdit={nothing}
        />
      </AuthLayout>,
    );
  const view = render(page(false));
  const login = part('login');
  expect(login.contains(part('card'))).toBe(true);
  expect(part('login.picture', login).classList.contains('orbis-logo')).toBe(true);
  expect(part('login.title', login).textContent).toContain('AUTH_LOGIN_TITLE');
  expect(part('login.text', login).textContent).toBeTruthy();
  expectStates('login.form', part('login.form'));
  expect(parts('field', part('login.form'))).toHaveLength(2);
  expect(part('link').textContent).toBe('AUTH_FORM_FORGOT');
  view.rerender(page(true));
  expectStates('login.form', part('login.form'), 'busy');
  view.rerender(page(false, 'Wrong password'));
  expectStates('notice', part('notice'), 'error');
  expect(part('notice.icon').tagName).toBe('svg');
  expect(part('notice.text').textContent).toBe('Wrong password');
});

it('does not call the first setup a sign-in page', () => {
  render(within(<AuthLayout setup>Setup</AuthLayout>));
  expect(parts('login')).toHaveLength(0);
  expect(parts('card')).toHaveLength(1);
});

it('login.form of the second step and the help for a lost password', () => {
  const step = (loading: boolean) => <TotpForm onSubmit={nothing} loading={loading} onEdit={nothing} onBack={nothing} />;
  const view = render(step(false));
  expectStates('login.form', part('login.form'));
  expect(part('login.title').textContent).toBe('AUTH_TOTP_TITLE');
  expect(parts('field')).toHaveLength(6);
  view.rerender(step(true));
  expectStates('login.form', part('login.form'), 'busy');
  expectStates('status', part('status'), 'busy');
  view.unmount();
  render(within(<ResetPasswordPage />));
  expect(part('code').textContent).toBe('orbis reset-password');
});

it('startup and shutdown with their icon, title and text', () => {
  const view = render(<StartupSurface appearance={null} attention label="Loading" />);
  expect(part('startup').contains(part('startup.icon'))).toBe(true);
  expect(part('startup.title').textContent).toContain('Loading');
  expect(part('startup.text').textContent).toBeTruthy();
  view.rerender(<StartupSurface appearance={null} loggingOff attention />);
  expect(parts('startup')).toHaveLength(0);
  expect(part('shutdown').contains(part('shutdown.icon'))).toBe(true);
  expect(part('shutdown.title').textContent).toContain('Logging off');
  expect(part('shutdown.text').textContent).toBe('Closing this session safely.');
});

it('shutdown for a restart or update, and for turning off', () => {
  const view = render(<RecoveryScene title="Restarting" status="Waiting" detail="Orbis reconnects." active />);
  expect(parts('dialog')).toHaveLength(0);
  expect(parts('dialog.backdrop')).toHaveLength(0);
  const cover = part('shutdown');
  expect(part('shutdown.icon', cover).tagName).toBe('svg');
  expect(part('shutdown.title', cover).textContent).toBe('Restarting');
  expect(parts('shutdown.text', cover).map((text) => text.textContent)).toEqual(['Waiting', 'Orbis reconnects.']);
  expect(parts('progress', cover)).toHaveLength(1);
  view.unmount();
  render(<SentinelShutdown host />);
  expect(part('shutdown.icon', part('shutdown')).tagName).toBe('svg');
  expect(part('shutdown.title').textContent).toBe('Shutting down the server');
});

it('wallpaper', () => {
  render(<WallpaperLayer choice={{ preset: 'frost', wallpaper: 'frost', wallpaperMode: 'preset' } as never} />);
  expect(part('wallpaper').getAttribute('aria-hidden')).toBe('true');
});

it('tray', () => {
  render(<SystemToolbar actions={{} as never}>Update</SystemToolbar>);
  expect(part('tray').textContent).toBe('Update');
});

it('asks before unsaved changes are lost with a question', () => {
  render(within(<ConfirmationDialog />));
  act(() => void confirmDiscard('The changes are lost.'));
  expect(part('question.title').textContent).toBe('Discard unsaved changes?');
  expect(part('question.text').textContent).toBe('The changes are lost.');
  expectStates('question', part('question'), 'danger');
  act(() => resolveConfirmation(false));
  expect(parts('question')).toHaveLength(0);
});

it('asks to confirm with a question', () => {
  render(
    <ConfirmDialog title="Delete?" submitLabel="Delete" intent="danger" isOpen onClose={nothing} onConfirm={nothing}>
      It is gone for good.
    </ConfirmDialog>,
  );
  expectStates('question', part('question'), 'danger');
  const [cancel, confirm] = parts('button', part('question.actions'));
  expect(cancel?.textContent).toBe('Cancel');
  expectStates('button', confirm as HTMLElement, 'danger');
});

const appWindow = (props: { active?: boolean; mode?: AppWindowMode; launchUrl?: string }) =>
  within(
    <AppWindow
      item={{
        request: { urn: 'one:store', name: 'One', launchUrl: props.launchUrl ?? 'http://one.test:8080' },
        section: '/apps',
        mode: props.mode ?? 'floating',
        status: 'visible',
      }}
      area={{ x: 0, y: 0, width: 1200, height: 800 }}
      ratio={0.5}
      active={props.active ?? true}
      desktop
      serverName="Home"
      trayReady
      trayTarget={nothing}
      trayElement={nothing}
      onPlace={nothing}
      onDetachChange={nothing}
      onFocus={nothing}
      onMinimize={nothing}
      onMinimized={nothing}
      onClose={nothing}
      onRemoved={nothing}
      onTab={nothing}
      onSave={nothing}
    />,
  );

it('window with its title, icon, label, controls, body and corners', () => {
  const view = render(appWindow({}));
  expectStates('window', part('window'), 'active');
  expectStates('window.title', part('window.title'), 'active');
  expect(part('window.icon', part('window.title')).tagName).toBe('IMG');
  expect(part('window.label', part('window.title')).textContent).toBe('One');
  const controls = part('window.controls');
  expect(part('window.button.minimise', controls).getAttribute('aria-label')).toBe('Minimize app window');
  expectStates('window.button.minimise', part('window.button.minimise'), 'active');
  expectStates('window.button.maximise', part('window.button.maximise', controls), 'active');
  expectStates('window.button.close', part('window.button.close', controls), 'active');
  expect(part('window.body').querySelector('.app-window-document')).toBeTruthy();
  expect(parts('window.resize')).toHaveLength(8);

  const [corner] = parts('window.resize');
  if (!corner) throw new Error('The corners are missing.');
  fireEvent.keyDown(corner, { key: 'Enter' });
  expectStates('window', part('window'), 'active');
  fireEvent.keyDown(corner, { key: 'Escape' });

  view.rerender(appWindow({ active: false }));
  for (const name of ['window', 'window.title', 'window.button.minimise', 'window.button.maximise', 'window.button.close'] as const)
    expectStates(name, part(name));
  view.rerender(appWindow({ mode: 'maximized' }));
  expectStates('window', part('window'), 'active', 'maximised');
  expectStates('window.button.maximise', part('window.button.maximise'), 'active', 'maximised');
  expect(parts('window.resize')).toHaveLength(0);
});

it('window is moving while the title bar is dragged', () => {
  render(appWindow({}));
  const title = part('window.title');
  title.setPointerCapture = nothing;
  title.releasePointerCapture = nothing;
  title.hasPointerCapture = () => true;
  fireEvent.pointerDown(title, { button: 0, pointerId: 1, isPrimary: true, clientX: 10, clientY: 10 });
  fireEvent.pointerMove(title, { pointerId: 1, isPrimary: true, clientX: 60, clientY: 60 });
  expectStates('window', part('window'), 'active', 'moving');
  fireEvent.pointerUp(title, { pointerId: 1, isPrimary: true, clientX: 60, clientY: 60 });
  expectStates('window', part('window'), 'active');
});

it('popover for the help of an app window, and a notice where the app cannot open', () => {
  const view = render(appWindow({}));
  fireEvent.click(screen.getByRole('button', { name: 'Page not working?' }));
  expect(part('popover.title', part('popover')).textContent).toBe('Connection options');
  expect(part('popover.body').textContent).toBeTruthy();
  expect(part('checkbox', part('form.row')).getAttribute('type')).toBe('checkbox');
  view.unmount();
  render(appWindow({ launchUrl: window.location.origin }));
  expectStates('notice', part('notice'), 'warning');
  expect(part('notice.icon', part('notice')).tagName).toBe('svg');
  expect(part('notice.title').textContent).toBeTruthy();
  expect(part('notice.text').textContent).toBeTruthy();
});
