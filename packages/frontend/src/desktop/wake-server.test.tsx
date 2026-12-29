import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import toast from 'react-hot-toast';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ClusterContext } from './cluster-context';
import { heardFrom, orderPower, usePowerOrders } from './server-power';
import { serverState } from './server-state';
import { WakeServer } from './wake-server';

const send = vi.hoisted(() => vi.fn());
vi.mock('@/lib/dashboard-session-transport', () => ({ dashboardFetch: send }));
const themed = vi.hoisted(() => vi.fn(() => false));
vi.mock('@/modules/themes/theme-box', () => ({ useThemed: themed }));
const user = vi.hoisted(() => ({ operator: true }));
vi.mock('@/context/app-context', () => ({ useAppContext: () => ({ user }) }));

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  send.mockImplementation(async (_url: string, init: RequestInit) =>
    Response.json(String(init.body).includes('restart-plan') ? { planId: 'reviewed' } : { accepted: true }),
  );
});
afterEach(() => {
  cleanup();
  act(() => usePowerOrders.setState({}, true));
  send.mockReset();
  themed.mockReturnValue(false);
  user.operator = true;
  vi.useRealTimers();
});

const label = (away?: { suspended?: boolean; quietFor?: number }) => serverState({ offline: away, order: usePowerOrders.getState().attic }).label;
const card = (suspended: boolean, role = 'admin') => (
  <ClusterContext.Provider value={{ data: { role, servers: [] } } as never}>
    <WakeServer id="attic" name="Attic" suspended={suspended} />
  </ClusterContext.Provider>
);
const asked = () => send.mock.calls.map(([url, init]) => [url, init.body && JSON.parse(init.body)]);

it('wakes a suspended server with one press, and goes when it is back', async () => {
  const view = render(card(true));
  const button = view.getByRole('button', { name: 'Wake Attic' });
  fireEvent.click(button);
  fireEvent.click(button);
  expect(view.getByRole('button', { name: 'Waking Attic' }).getAttribute('aria-busy')).toBe('true');
  await waitFor(() => expect(asked()).toEqual([['/api/cluster/servers/attic/wake', undefined]]));
  act(() => heardFrom('attic', { suspended: true }));
  expect(label({ suspended: true })).toBe('Waking');
  view.rerender(card(false));
  act(() => heardFrom('attic'));
  expect(label()).toBe('Online');
  await act(() => vi.advanceTimersByTimeAsync(500));
  expect(view.queryByRole('button')).toBeNull();
});

it('offers itself again when the server cannot be woken', async () => {
  const error = vi.spyOn(toast, 'error').mockReturnValue('');
  send.mockResolvedValue(Response.json({ message: 'Cannot reach the paired server.' }, { status: 503 }));
  const view = render(card(true));
  fireEvent.click(view.getByRole('button', { name: 'Wake Attic' }));
  await waitFor(() => expect(error).toHaveBeenCalledWith('Cannot reach the paired server.'));
  expect(view.getByRole('button', { name: 'Wake Attic' }).getAttribute('data-state')).toBe('asleep');
});

it('is only there for an operator of a server in charge', () => {
  expect(render(card(false)).queryByRole('button')).toBeNull();
  expect(render(card(true, 'member')).queryByRole('button')).toBeNull();
  user.operator = false;
  expect(render(card(true)).queryByRole('button')).toBeNull();
});

it('is an ordinary button in a theme', () => {
  themed.mockReturnValue(true);
  const button = render(card(true)).getByRole('button', { name: 'Wake Attic' }) as HTMLButtonElement;
  expect(button.textContent).toBe('Wake');
  fireEvent.click(button);
  expect([button.textContent, button.disabled]).toEqual(['Wake', true]);
});

it('follows a restart from the way down until the server is back', async () => {
  await orderPower('attic', 'restart');
  expect(asked().map(([, body]) => body)).toEqual([
    { action: 'restart-plan', payload: {} },
    { action: 'restart-apply', payload: { planId: 'reviewed' } },
  ]);
  heardFrom('attic');
  expect(label()).toBe('Restarting');
  heardFrom('attic', { quietFor: 1 } as never);
  expect(label({ quietFor: 1 })).toBe('Restarting');
  heardFrom('attic');
  expect(label()).toBe('Online');
});

it('says offline as soon as a server that was shut down is gone, and suspended once it sleeps', async () => {
  await orderPower('attic', 'poweroff');
  expect(label()).toBe('Shutting down');
  heardFrom('attic', {});
  expect(label({ quietFor: 1 })).toBe('Offline');
  await orderPower('attic', 'suspend');
  expect(label()).toBe('Suspending');
  heardFrom('attic', { suspended: true });
  expect(label({ suspended: true })).toBe('Suspended');
});

it('does not claim for ever that a server restarts which never went', async () => {
  await orderPower('attic', 'restart');
  await vi.advanceTimersByTimeAsync(2 * 60_000 + 1);
  expect(label()).toBe('Online');
});

it('keeps an order that failed to itself', async () => {
  send.mockResolvedValue(Response.json({ message: 'Paired server: Unsupported cluster command.' }, { status: 503 }));
  await expect(orderPower('attic', 'suspend')).rejects.toThrow('newer Orbis');
  expect(label()).toBe('Online');
});
