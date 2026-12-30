import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, it, vi } from 'vitest';
import { agentClients } from './agent-clients';
import { OrbisIntegration } from './orbis-integration';

const request = vi.hoisted(() => vi.fn<(url: string, init?: RequestInit) => Promise<Response>>());
vi.mock('@/lib/dashboard-session-transport', () => ({ dashboardFetch: request }));
vi.mock('@/desktop/window-visibility', () => ({ useWindowVisible: () => true }));
vi.mock('@/context/app-context', () => ({ useAppContext: () => ({ user: { totpEnabled: false } }) }));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => (key === 'AUTH_ERROR_INVALID_PASSWORD' ? 'Wrong password' : key) }),
}));

const app = {
  id: 'one',
  name: 'Laptop',
  access: 'view',
  rights: [] as string[],
  createdAt: 0,
  expiresAt: Date.now() + 1e9,
  lastUsedAt: null,
  active: true,
};
const show = () =>
  render(
    <QueryClientProvider client={new QueryClient()}>
      <OrbisIntegration />
    </QueryClientProvider>,
  );
const sent = (method: string) => request.mock.calls.filter(([, init]) => init?.method === method);

afterEach(() => request.mockReset());

it('connects an AI app, shows its key once and offers ready setup lines', async () => {
  let connected = false;
  request.mockImplementation(async (_url, init) => {
    if (init?.method !== 'POST') return Response.json({ apps: connected ? [app] : [] });
    if (!String(init.body).includes('"right"')) return Response.json({ message: 'AUTH_ERROR_INVALID_PASSWORD' }, { status: 400 });
    connected = true;
    return Response.json({ id: 'one', key: 'orbis_secret', expiresAt: 1 });
  });
  show();
  expect(await screen.findByText('No AI app is connected.')).toBeInTheDocument();
  await userEvent.click(screen.getByRole('button', { name: 'Connect an AI app' }));
  const dialog = await screen.findByRole('dialog');
  await userEvent.type(within(dialog).getByLabelText('Name'), 'Laptop');
  const password = within(dialog).getByLabelText('Your Orbis password');
  await userEvent.type(password, 'wrong');
  await userEvent.click(within(dialog).getByRole('button', { name: 'Connect' }));
  expect(await within(dialog).findByText('Wrong password')).toBeInTheDocument();
  await userEvent.clear(password);
  await userEvent.type(password, 'right');
  await userEvent.click(within(dialog).getByRole('button', { name: 'Connect' }));
  expect(await within(dialog).findByText(/claude mcp add .*orbis_secret/)).toBeInTheDocument();
  expect(JSON.parse(String(sent('POST').at(-1)?.[1]?.body))).toEqual({ name: 'Laptop', access: 'manage', days: 90, password: 'right' });
  await userEvent.click(within(dialog).getByRole('button', { name: 'Done' }));
  await waitFor(() => expect(screen.queryByText(/orbis_secret/)).not.toBeInTheDocument());
  expect(await screen.findByText(/View only\. Not used yet/)).toBeInTheDocument();
});

it('removes an AI app only after a confirmation', async () => {
  request.mockImplementation(async (_url, init) => Response.json(init?.method === 'DELETE' ? { removed: true } : { apps: [app] }));
  show();
  await userEvent.click(await screen.findByRole('button', { name: 'Permissions of Laptop' }));
  await userEvent.click(within(await screen.findByRole('dialog', { name: 'Laptop' })).getByRole('button', { name: 'Remove' }));
  expect(sent('DELETE')).toHaveLength(0);
  await userEvent.click(within(await screen.findByRole('dialog', { name: 'Remove Laptop?' })).getByRole('button', { name: 'Remove' }));
  await waitFor(() => expect(sent('DELETE').map(([url]) => url)).toEqual(['/api/agent-access/one']));
});

it('allows more only with the password and takes it back at once', async () => {
  const full = { ...app, access: 'full' };
  request.mockImplementation(async (_url, init) => {
    if (init?.method !== 'PUT') return Response.json({ apps: [full] });
    const { appOperations, password } = JSON.parse(String(init.body));
    if (appOperations && password !== 'right') return Response.json({ message: 'AUTH_ERROR_INVALID_PASSWORD' }, { status: 400 });
    full.rights = appOperations ? ['app-operations'] : [];
    return Response.json({ appOperations });
  });
  show();
  await userEvent.click(await screen.findByRole('button', { name: 'Permissions of Laptop' }));
  const dialog = await screen.findByRole('dialog', { name: 'Laptop' });
  const one = () => within(dialog).getByRole('switch', { name: 'Work inside apps' });
  await userEvent.click(one());
  expect(sent('PUT')).toHaveLength(0);
  const password = within(dialog).getByLabelText('Your Orbis password');
  await userEvent.type(password, 'wrong');
  await userEvent.click(within(dialog).getByRole('button', { name: 'Allow' }));
  expect(await within(dialog).findByText('Wrong password')).toBeInTheDocument();
  await userEvent.clear(password);
  await userEvent.type(password, 'right');
  await userEvent.click(within(dialog).getByRole('button', { name: 'Allow' }));
  await waitFor(() => expect(within(dialog).queryByLabelText('Your Orbis password')).not.toBeInTheDocument());
  expect(one()).toBeChecked();
  await userEvent.click(one());
  await waitFor(() => expect(one()).not.toBeChecked());
  expect(sent('PUT').map(([url, init]) => [url, JSON.parse(String(init?.body))])).toEqual([
    ['/api/agent-access/one/rights', { appOperations: true, password: 'wrong' }],
    ['/api/agent-access/one/rights', { appOperations: true, password: 'right' }],
    ['/api/agent-access/one/rights', { appOperations: false }],
  ]);
});

it.each([
  ['view', ['Read and download files']],
  ['manage', ['Publish themes', 'Read and download files']],
])('offers work on the server only with full control, not with %s', async (access, offered) => {
  request.mockImplementation(async () => Response.json({ apps: [{ ...app, access }] }));
  show();
  await userEvent.click(await screen.findByRole('button', { name: 'Permissions of Laptop' }));
  expect(
    within(await screen.findByRole('dialog'))
      .getAllByRole('switch')
      .map((one) => (one as HTMLButtonElement).labels[0]?.textContent),
  ).toEqual(offered);
});

it('names the server orbis in every setup', () => {
  for (const { setup } of Object.values(agentClients)) {
    const text = setup('http://server/api/mcp', 'KEY');
    expect(text).toContain('http://server/api/mcp');
    expect(text).toContain('Bearer KEY');
    expect(text).not.toMatch(/runtipi/i);
  }
});
