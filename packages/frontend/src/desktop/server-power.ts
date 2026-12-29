import { create } from 'zustand';
import { clusterRequest } from './cluster';

export type PowerAction = 'wake' | 'suspend' | 'restart' | 'poweroff';
export type PowerOrder = { action: PowerAction /** It was away since then. */; left?: boolean; at: number };

/** How long a server may take before its card says how it really is. */
const patience: Record<PowerAction, number> = { wake: 3 * 60_000, suspend: 90_000, restart: 8 * 60_000, poweroff: 5 * 60_000 };
/** A server that still answers after this never went. */
const unmoved = 2 * 60_000;

export const usePowerOrders = create<Record<string, PowerOrder>>(() => ({}));

const end = (id: string, order: PowerOrder) =>
  usePowerOrders.setState((orders) => {
    if (orders[id]?.at !== order.at) return orders;
    const { [id]: _, ...rest } = orders;
    return rest;
  }, true);

function begin(id: string, action: PowerAction) {
  const order = { action, at: performance.now() };
  usePowerOrders.setState({ [id]: order });
  setTimeout(() => end(id, order), patience[action]);
  setTimeout(() => {
    const now = usePowerOrders.getState()[id];
    if ((action === 'restart' || action === 'poweroff') && now?.at === order.at && !now.left) end(id, now);
  }, unmoved);
  return order;
}

/** Every answer of a server says whether it did what it was asked for. */
export function heardFrom(id: string, away?: { suspended?: boolean }) {
  const order = usePowerOrders.getState()[id];
  if (!order) return;
  const { action, left } = order;
  if (action === 'wake' ? !away : action === 'suspend' ? away?.suspended : !away && left) end(id, order);
  else if (away && !left) usePowerOrders.setState({ [id]: { ...order, left: true } });
}

const server = (id: string) => `/servers/${encodeURIComponent(id)}`;
const command = <T>(id: string, action: string, payload: object = {}) => clusterRequest<T>(`${server(id)}/command`, 'POST', { action, payload });

export async function orderPower(id: string, action: PowerAction) {
  const order = action === 'wake' ? begin(id, action) : undefined;
  try {
    if (action === 'wake') await clusterRequest(`${server(id)}/wake`, 'POST');
    else if (action === 'restart') await command(id, 'restart-apply', { planId: (await command<{ planId: string }>(id, 'restart-plan')).planId });
    else await command(id, 'power', { action });
  } catch (error) {
    if (order) end(id, order);
    if (error instanceof Error && error.message.endsWith('Unsupported cluster command.'))
      throw new Error('That server needs a newer Orbis for this.');
    throw error;
  }
  if (!order) begin(id, action);
}
