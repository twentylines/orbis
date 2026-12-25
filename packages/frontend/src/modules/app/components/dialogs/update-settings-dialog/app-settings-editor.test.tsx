import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { AppInfo } from '@/types/app.types';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { AppSettingsEditor } from './app-settings-editor';

const api = vi.hoisted(() => ({
  operator: true,
  config: vi.fn(),
  schedule: vi.fn(),
  read: vi.fn(),
  saved: vi.fn(),
  error: vi.fn(),
}));
vi.mock('@/context/app-context', () => ({ useAppContext: () => ({ user: { operator: api.operator }, userSettings: { maxBackups: 3 } }) }));
vi.mock('@/desktop/preferences', () => ({ useDesktopPreferences: () => ({ preferences: { appearance: { timeFormat: '24h' } } }) }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('react-hot-toast', () => ({ default: { success: vi.fn(), error: api.error } }));
vi.mock('@/api-client/@tanstack/react-query.gen', () => ({
  getRandomPortMutation: () => ({}),
  updateAppSettingsMutation: () => ({ mutationFn: api.config }),
  getAppQueryKey: () => ['app'],
}));
vi.mock('@/desktop/automatic-updates-api', () => ({
  appUpdateScheduleOptions: (urn: string) => ({ queryKey: ['schedule', urn], queryFn: api.read }),
  saveAppUpdateSchedule: api.schedule,
}));

const info = { urn: 'speed:store', form_fields: [{ env_variable: 'TITLE', label: 'Title', type: 'text', required: true }] } as AppInfo;
const data = { available: true, shared: { time: '03:00', timezone: 'UTC' }, rule: { mode: 'disabled' } };
afterEach(() => {
  vi.unstubAllGlobals();
});
beforeEach(() => {
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  vi.resetAllMocks();
  api.operator = true;
  api.read.mockResolvedValue(data);
  api.schedule.mockImplementation(async (_, rule) => ({ ...data, rule }));
});

async function editor(title = 'Speed') {
  render(
    <QueryClientProvider client={new QueryClient()}>
      <AppSettingsEditor info={info} config={{ TITLE: title }} onSaved={api.saved} />
    </QueryClientProvider>,
  );
  const mode = await screen.findByRole('button', { name: 'Update schedule' });
  const save = screen.getByRole('button', { name: 'Save' });
  expect(save).toBeDisabled();
  const change = async (name: string) => {
    await userEvent.click(mode);
    await userEvent.click(await screen.findByRole('menuitemradio', { name }));
  };
  return { save, change, input: screen.getByLabelText(/Title/) };
}

it('explains why the last automatic update needs a decision', async () => {
  const message = 'This update requests new access. Open the app page and review the update before continuing.';
  api.read.mockResolvedValue({ ...data, rule: { mode: 'global' }, lastAttempt: { state: 'deferred', message } });
  await editor();
  expect(screen.getByText(message)).toBeVisible();
});

it('saves only a changed schedule, even when an untouched required app field is blank', async () => {
  const { save, change } = await editor('');
  await change('Shared schedule');
  await change('Disabled');
  expect(save).toBeDisabled();
  await change('Shared schedule');
  await userEvent.click(save);
  await waitFor(() => expect(api.saved).toHaveBeenCalledOnce());
  expect(api.schedule).toHaveBeenCalledWith(info.urn, { mode: 'global' });
  expect(api.config).not.toHaveBeenCalled();
});

it('validates app edits before writing either change and retries only the failed config', async () => {
  const { input, save, change } = await editor();
  await change('Shared schedule');
  await userEvent.clear(input);
  await userEvent.click(save);
  expect(await screen.findByText('APP_INSTALL_FORM_ERROR_REQUIRED')).toBeVisible();
  expect(api.schedule).not.toHaveBeenCalled();
  await userEvent.type(input, 'Revised');
  api.config.mockRejectedValueOnce(new Error('Try again'));
  await userEvent.click(save);
  await waitFor(() => expect(api.error).toHaveBeenCalledWith('Schedule saved. Try again'));
  expect(api.saved).not.toHaveBeenCalled();
  await userEvent.click(save);
  await waitFor(() => expect(api.saved).toHaveBeenCalledOnce());
  expect(api.config).toHaveBeenCalledTimes(2);
  expect(api.schedule).toHaveBeenCalledOnce();
});

it('keeps both edits available if the schedule request fails', async () => {
  const { input, save, change } = await editor();
  await userEvent.type(input, ' test');
  await change('Custom time');
  api.schedule.mockRejectedValueOnce(new Error('Schedule unavailable'));
  await userEvent.click(save);
  expect(await screen.findByRole('alert')).toHaveTextContent('Schedule unavailable');
  expect(api.saved).not.toHaveBeenCalled();
  expect(api.config).not.toHaveBeenCalled();
  await userEvent.click(save);
  await waitFor(() => expect(api.saved).toHaveBeenCalledOnce());
  expect(api.schedule).toHaveBeenCalledWith(info.urn, { mode: 'custom', time: '03:00' });
  expect(api.config.mock.calls[0]?.[0].body.TITLE).toBe('Speed test');
});

it('saves configuration alone without a schedule write', async () => {
  const { input, save } = await editor();
  await userEvent.type(input, ' test');
  await userEvent.click(save);
  await waitFor(() => expect(api.saved).toHaveBeenCalledOnce());
  expect(api.schedule).not.toHaveBeenCalled();
  expect(api.config).toHaveBeenCalledOnce();
});

it('blocks both writes while a custom update time is incomplete', async () => {
  const { input, save, change } = await editor();
  await userEvent.type(input, ' test');
  await change('Custom time');
  await userEvent.clear(screen.getByLabelText(/Update time hour/));
  expect(save).toBeDisabled();
  expect(api.schedule).not.toHaveBeenCalled();
  expect(api.config).not.toHaveBeenCalled();
});

it('uses the window header Save and skips schedule access for non-operators', async () => {
  api.operator = false;
  const header = document.body.appendChild(document.createElement('header'));
  try {
    render(
      <QueryClientProvider client={new QueryClient()}>
        <AppSettingsEditor info={info} config={{ TITLE: 'Speed' }} onSaved={api.saved} saveTarget={header} />
      </QueryClientProvider>,
    );
    const save = screen.getByRole('button', { name: 'Save' });
    expect(header).toContainElement(save);
    expect(screen.queryByText('Automatic updates')).not.toBeInTheDocument();
    await userEvent.type(screen.getByLabelText(/Title/), ' test');
    await userEvent.click(save);
    await waitFor(() => expect(api.saved).toHaveBeenCalledOnce());
    expect(api.read).not.toHaveBeenCalled();
    expect(api.schedule).not.toHaveBeenCalled();
    expect(api.config).toHaveBeenCalledOnce();
  } finally {
    header.remove();
  }
});
