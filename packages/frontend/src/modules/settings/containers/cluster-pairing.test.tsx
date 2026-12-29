import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ClusterPairingRequest } from '@runtipi/common/schemas/cluster';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { PairingRequests, PairServer } from './cluster-pairing';

const { asked, lists, found } = vi.hoisted(() => ({
  asked: [] as [string, unknown][],
  lists: { incoming: [] as unknown[], outgoing: [] as unknown[] },
  found: { servers: [] as unknown[] },
}));
vi.mock('@/context/app-context', () => ({ useAppContext: () => ({ user: { id: 1, operator: true } }) }));
vi.mock('@/desktop/window-visibility', () => ({ useWindowVisible: () => true }));
vi.mock('@/components/nearby-servers/nearby-servers', () => ({
  NearbyServers: ({
    action,
    tailnet = [],
    onSelect,
  }: {
    action: string;
    tailnet?: { name: string; url: string }[];
    onSelect: (url: string) => void;
  }) => (
    <>
      <button type="button" onClick={() => onSelect('http://192.168.1.40')}>
        {action}
      </button>
      {tailnet.map(({ name, url }) => (
        <button key={url} type="button" onClick={() => onSelect(url)}>
          {name}
        </button>
      ))}
    </>
  ),
}));
vi.mock('@/desktop/cluster', () => ({
  clusterRequest: async (path: string, method = 'GET', body?: unknown) => {
    if (method === 'GET') return path.endsWith('tailnet') ? found : { version: 2, ...lists };
    asked.push([path, body]);
    const step = path.split('/').pop();
    if ((body as { url?: string }).url?.includes('100.')) {
      lists.outgoing = [{ ...request, ask: 'password' }];
      return lists.outgoing[0];
    }
    if (step === 'unlock') {
      const { password, totpCode } = body as { password: string; totpCode?: string };
      if (password !== 'right') throw new Error('Wrong password.');
      lists.outgoing = [{ ...request, ask: 'code', ...(totpCode ? { status: 'complete' } : {}) }];
      return lists.outgoing[0];
    }
    const next = { ...request, status: step === 'approve' ? 'approved' : step === 'cancel' ? 'cancelled' : request.status };
    lists[path.includes('incoming') ? 'incoming' : 'outgoing'] = [next];
    return next;
  },
}));
const request: ClusterPairingRequest = {
  id: 'one',
  url: 'http://192.168.1.30',
  name: 'Atlas',
  clusterName: 'Home',
  digits: '482913',
  expiresAt: Date.now() + 300_000,
  status: 'awaiting-approval',
  message: 'Waiting for the other server.',
};
const show = (page: React.ReactNode) =>
  render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>{page}</QueryClientProvider>);
const press = (name: string) => fireEvent.click(screen.getByRole('button', { name }));
afterEach(() => {
  cleanup();
  asked.length = 0;
  lists.incoming = [];
  lists.outgoing = [];
  found.servers = [];
});

test('asks a server by its plain address, compares the number and tells when both agreed', async () => {
  const onPaired = vi.fn();
  show(<PairServer onClose={() => undefined} onPaired={onPaired} />);
  fireEvent.change(screen.getByLabelText('Address of the other server'), { target: { value: '192.168.1.30' } });
  press('Connect');
  expect(await screen.findByRole('img', { name: 'Number 4 8 2 9 1 3' })).toBeTruthy();
  press('Numbers match');
  expect(await screen.findByText(/Approve it there/)).toBeTruthy();
  expect(asked).toEqual([
    ['/pairing/requests', { url: 'http://192.168.1.30', confirmRequest: true }],
    ['/pairing/requests/outgoing/one/approve', { digits: '482913' }],
  ]);
  expect(onPaired).not.toHaveBeenCalled();
  lists.outgoing = [{ ...request, status: 'complete' }];
  await waitFor(() => expect(onPaired).toHaveBeenCalledWith('Atlas'), { timeout: 4000 });
});

test('pairs with a server found on the network in one press', async () => {
  show(<PairServer onClose={() => undefined} onPaired={() => undefined} />);
  press('Pair');
  expect(await screen.findByRole('img', { name: 'Number 4 8 2 9 1 3' })).toBeTruthy();
  expect(asked).toEqual([['/pairing/requests', { url: 'http://192.168.1.40', confirmRequest: true }]]);
});

test('a server on Tailscale needs its password and the code of its owner, and no number', async () => {
  found.servers = [{ id: 'one', name: 'Atlas', url: 'http://100.70.0.2' }];
  const onPaired = vi.fn();
  show(<PairServer onClose={() => undefined} onPaired={onPaired} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Atlas' }));
  const password = await screen.findByLabelText('Your password on Atlas');
  expect(screen.queryByRole('img', { name: /^Number/ })).toBeNull();
  fireEvent.change(password, { target: { value: 'wrong' } });
  press('Pair');
  expect(await screen.findByText('Wrong password.')).toBeTruthy();
  fireEvent.change(password, { target: { value: 'right' } });
  expect(screen.queryByText('Wrong password.')).toBeNull();
  press('Pair');
  fireEvent.change(await screen.findByLabelText('Authentication code of Atlas'), { target: { value: '123456' } });
  press('Pair');
  await waitFor(() => expect(onPaired).toHaveBeenCalledWith('Atlas'));
  expect(asked.at(-1)).toEqual(['/pairing/requests/outgoing/one/unlock', { password: 'right', totpCode: '123456' }]);
});

test('a refusal says why and offers another try', async () => {
  lists.outgoing = [request];
  show(<PairServer onClose={() => undefined} onPaired={() => undefined} />);
  await screen.findByRole('button', { name: 'Numbers match' });
  press('Numbers match');
  await screen.findByText(/Approve it there/);
  lists.outgoing = [{ ...request, status: 'rejected', message: 'Pairing refused.' }];
  expect(await screen.findByText('Pairing refused.', {}, { timeout: 4000 })).toBeTruthy();
  press('Try again');
  expect(await screen.findByLabelText('Address of the other server')).toBeTruthy();
});

test('the asked server needs its own password, and declining needs none', async () => {
  lists.incoming = [request];
  show(<PairingRequests onPaired={() => undefined} />);
  expect(await screen.findByText('Atlas')).toBeTruthy();
  press('Approve');
  expect(await screen.findByText('Type your password.')).toBeTruthy();
  expect(asked).toEqual([]);
  fireEvent.change(screen.getByLabelText('Your password on this server'), { target: { value: 'secret' } });
  press('Approve');
  expect(await screen.findByText('Waiting for Atlas')).toBeTruthy();
  expect(asked).toEqual([['/pairing/requests/incoming/one/approve', { digits: '482913', password: 'secret' }]]);
  press('Cancel');
  await waitFor(() => expect(asked).toHaveLength(2));
  expect(asked[1]).toEqual(['/pairing/requests/incoming/one/cancel', {}]);
});

test('another request never takes the place of the one whose password is being typed', async () => {
  const other = { ...request, id: 'two', name: 'Borealis', digits: '111222' };
  lists.incoming = [request, other];
  show(<PairingRequests onPaired={() => undefined} />);
  fireEvent.change(await screen.findByLabelText('Your password on this server'), { target: { value: 'pass' } });
  lists.incoming = [other, request];
  await new Promise((resolve) => setTimeout(resolve, 2500));
  expect(screen.getByText('Atlas')).toBeTruthy();
  lists.incoming = [{ ...request, status: 'cancelled' }, other];
  expect(await screen.findByText('Borealis', {}, { timeout: 4000 })).toBeTruthy();
  expect((screen.getByLabelText('Your password on this server') as HTMLInputElement).value).toBe('');
  press('Approve');
  expect(await screen.findByText('Type your password.')).toBeTruthy();
  expect(asked).toEqual([]);
}, 12_000);
