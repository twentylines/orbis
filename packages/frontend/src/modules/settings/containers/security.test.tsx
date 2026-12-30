import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { LockdownCard, LockdownSettings } from '../components/lockdown/lockdown';
import { RemoteAccess } from '../components/remote-access/remote-access';
import { LockedDevicesCard } from '../components/signed-in-devices/signed-in-devices';

vi.mock('@/context/app-context', () => ({ useAppContext: () => ({ user: { id: 1, operator: true, totpEnabled: false } }) }));
vi.mock('@/desktop/window-visibility', () => ({ useWindowVisible: () => true }));

const id = '0f8fad5b-d9cb-469f-a165-70867728950e';
const locked = [
  { id, agent: 'Mozilla/5.0 (Windows NT 10.0) Firefox/140.0', address: '192.168.1.23', mac: 'a4:83:e7:12:9f:c0', lockedAt: Date.now(), tries: 12 },
];
let sent: string[];
let lockdown: { enabled: boolean; devices: number; keepSignedIn: boolean; since: number | null };
let ssh: { available: boolean; enabled?: boolean; user?: string | null; address?: string | null };
beforeEach(() => {
  sent = [];
  lockdown = { enabled: false, devices: 3, keepSignedIn: true, since: null };
  ssh = { available: true, enabled: false, user: null, address: null };
  vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const request = new Request(new URL(String(input), 'http://orbis.test'), init);
    const body = await request.text();
    sent.push(`${request.method} ${new URL(request.url).pathname} ${body}`.trim());
    if (request.url.endsWith('/ssh')) {
      const { enabled, password } = JSON.parse(body || '{}');
      if (password === 'wrong') return Response.json({ message: 'The account password is incorrect.', reason: 'password' }, { status: 403 });
      if (body) ssh = { ...ssh, enabled };
      return Response.json(ssh);
    }
    if (request.url.endsWith('/lockdown')) {
      if (body) lockdown = { ...lockdown, ...JSON.parse(body) };
      if (request.method === 'DELETE') lockdown.since = null;
      return Response.json(lockdown);
    }
    return Response.json({ days: 1, devices: [], locked: request.method === 'DELETE' ? [] : locked });
  });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});
const show = (card: React.ReactNode) =>
  render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>{card}</QueryClientProvider>);

it('shows a locked device and lets it in again', async () => {
  const view = show(<LockedDevicesCard />);
  const button = await view.findByRole('button', { name: 'Unlock Firefox on Windows' });
  expect(view.getByText('192.168.1.23, A4:83:E7:12:9F:C0')).toBeTruthy();
  expect(view.getByText('12 wrong tries, Now')).toBeTruthy();
  fireEvent.click(button);
  await waitFor(() => expect(view.queryByText('Locked devices')).toBeNull());
  expect(sent.at(-1)).toBe(`DELETE /api/auth/devices/locked/${id}`);
});

it('asks for the password before SSH is turned on, and not before it is turned off', async () => {
  const view = show(<RemoteAccess />);
  fireEvent.click(await view.findByRole('switch', { name: 'SSH' }));
  const field = await view.findByLabelText('Current password');
  expect(sent).toEqual(['GET /api/host-updates/ssh']);
  fireEvent.change(field, { target: { value: 'wrong' } });
  fireEvent.click(view.getByRole('button', { name: 'Turn on' }));
  await view.findByText('The account password is incorrect.');
  fireEvent.change(field, { target: { value: 'right' } });
  fireEvent.click(view.getByRole('button', { name: 'Turn on' }));
  await waitFor(() => expect(ssh.enabled).toBe(true));
  await waitFor(() => expect(view.queryByLabelText('Current password')).toBeNull());
  fireEvent.click(view.getByRole('switch', { name: 'SSH' }));
  await waitFor(() => expect(ssh.enabled).toBe(false));
  expect(sent.at(-1)).toBe('POST /api/host-updates/ssh {"enabled":false}');
});

it('shows nothing where there is no SSH service', async () => {
  ssh = { available: false };
  const view = show(<RemoteAccess />);
  await waitFor(() => expect(sent).toHaveLength(1));
  expect(view.container.textContent).toBe('');
});

it('turns lockdown mode on, chooses who stays signed in and ends a lockdown', async () => {
  lockdown.since = Date.now();
  const view = show(
    <>
      <LockdownCard />
      <LockdownSettings />
    </>,
  );
  fireEvent.click(await view.findByRole('switch', { name: 'Lock down after failed sign-ins' }));
  const keep = await view.findByRole('switch', { name: 'Keep signed-in devices' });
  expect(view.getByText('3 locked devices')).toBeTruthy();
  await waitFor(() => expect(keep.hasAttribute('disabled')).toBe(false));
  fireEvent.click(keep);
  await waitFor(() => expect(lockdown).toMatchObject({ enabled: true, devices: 3, keepSignedIn: false }));
  await view.findByText(/Only orbis unlock on the server ends it/);
  fireEvent.click(view.getByRole('button', { name: 'End lockdown' }));
  await waitFor(() => expect(view.queryByText('Nobody can sign in')).toBeNull());
  expect(sent.at(-1)).toBe('DELETE /api/auth/lockdown');
});
