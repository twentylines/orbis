import { cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createAppQueryClient } from '@/lib/query-client';
import type { AppInfo } from '@/types/app.types';
import { InstallForm } from './install-form';

vi.mock('@/context/app-context', () => ({ useAppContext: () => ({ userSettings: {} }) }));
vi.mock('react-i18next', async (original) => ({
  ...(await original<typeof import('react-i18next')>()),
  useTranslation: () => ({ t: (key: string) => key }),
}));

const settings = { guestDashboard: false, localDomain: 'lan', internalIp: '10.0.0.2', domain: 'example.com', maxBackups: 5 };
const info = {
  urn: 'app:store',
  name: 'App',
  port: 8096,
  dynamic_config: true,
  exposable: true,
  force_expose: false,
  form_fields: [
    { type: 'text', label: 'Owner', env_variable: 'OWNER', required: true },
    { type: 'email', label: 'Contact', env_variable: 'CONTACT' },
  ],
} as unknown as AppInfo;
const submitted = vi.fn();
const show = (more: Partial<AppInfo> = {}) => {
  const app = { ...info, ...more };
  return render(
    <QueryClientProvider client={createAppQueryClient()}>
      <InstallForm compact info={app} formFields={app.form_fields} formId="install" targetSettings={settings} onSubmit={submitted} />
    </QueryClientProvider>,
  );
};
const send = (view: ReturnType<typeof show>) => fireEvent.submit(view.container.querySelector('form') as HTMLFormElement);

beforeEach(() => {
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  submitted.mockReset();
});

it('asks only for what the app needs and still sends every other answer', async () => {
  const view = show();
  const options = view.getByRole('button', { name: /^Options/ });
  expect(options.getAttribute('aria-expanded')).toBe('false');
  expect(options.textContent).toContain('8096');
  expect(view.getByLabelText(/^Owner/).closest('[inert]')).toBeNull();
  expect(view.getByLabelText('Contact').closest('[inert]')).not.toBeNull();
  fireEvent.change(view.getByLabelText(/^Owner/), { target: { value: 'me' } });
  send(view);
  await waitFor(() => expect(submitted).toHaveBeenCalled());
  expect(submitted.mock.calls[0]?.[0]).toMatchObject({ OWNER: 'me', openPort: true, forcePull: false });
});

it('opens the options when something in them is wrong', async () => {
  const view = show();
  fireEvent.change(view.getByLabelText(/^Owner/), { target: { value: 'me' } });
  fireEvent.change(view.getByLabelText('Contact'), { target: { value: 'nobody' } });
  send(view);
  await waitFor(() => expect(view.getByRole('button', { name: /^Options/ }).getAttribute('aria-expanded')).toBe('true'));
  expect(document.activeElement).toBe(view.getByLabelText('Contact'));
  expect(submitted).not.toHaveBeenCalled();
});

it('keeps the options closed when only a visible answer is missing', async () => {
  const view = show();
  send(view);
  await view.findByText('APP_INSTALL_FORM_ERROR_REQUIRED');
  expect(view.getByRole('button', { name: /^Options/ }).getAttribute('aria-expanded')).toBe('false');
});

it('asks for the domain at once when the app needs a public one', () => {
  const view = show({ force_expose: true });
  expect(view.getByLabelText('APP_INSTALL_FORM_DOMAIN_NAME').closest('[inert]')).toBeNull();
});
