import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useAppContext } from '@/context/app-context';
import { useUserContext } from '@/context/user-context';
import { useWindowVisible } from '@/desktop/window-visibility';
import { sendJson } from '@/lib/dashboard-json';
import { holds } from '@/lib/holds';
import { useAutosavedToggle } from '@/modules/settings/hooks/use-autosaved-toggle';
import { nearbyAddress, nearbyFallback, nearbyOrigin } from './nearby-address';
import { nearbyUnavailableCode, nearbyUnavailableMessage, type NearbyUnavailableCode } from './nearby-visibility-reason';

type Lease = { interface: string; origin: string; expiresAt: string };
type AddressLease = { kind: 'address'; interface: string; address: string; port: number; expiresAt: string };
type Status = { available: true; policyVersion: 1; hintVersion?: 2; enabled: boolean; sharing: Lease | AddressLease | null };
const isText = (value: unknown) => typeof value === 'string';
const isStatus = (value: unknown) =>
  holds<Status>(value, {
    available: (available) => available === true,
    policyVersion: (version) => version === 1,
    hintVersion: (version) => version === undefined || version === 2,
    enabled: (enabled) => typeof enabled === 'boolean',
    sharing: (sharing) =>
      sharing === null ||
      holds<Lease>(sharing, { interface: isText, origin: isText, expiresAt: isText }) ||
      holds<AddressLease>(sharing, {
        kind: (kind) => kind === 'address',
        interface: isText,
        address: isText,
        port: (port) => typeof port === 'number',
        expiresAt: isText,
      }),
  });
export type NearbyVisibilityState = { available: false; sharing: null; reasonCode?: NearbyUnavailableCode } | Status;
export async function readNearbyVisibility(signal?: AbortSignal): Promise<NearbyVisibilityState> {
  const response = await sendJson('/api/nearby-discovery', { signal, timeout: 20_000 });
  if (response.status === 404) return { available: false, sharing: null, reasonCode: 'unsupported' };
  if (!response.ok) throw new Error(nearbyUnavailableMessage());
  let raw: unknown;
  try {
    raw = await response.json();
  } catch {
    throw new Error(nearbyUnavailableMessage());
  }
  if (raw && typeof raw === 'object' && 'available' in raw && raw.available === false) {
    const reasonCode = nearbyUnavailableCode('reasonCode' in raw ? raw.reasonCode : undefined);
    return { available: false, sharing: null, ...(reasonCode ? { reasonCode } : {}) };
  }
  if (
    !isStatus(raw) ||
    (!raw.enabled && raw.sharing !== null) ||
    (raw.sharing && (!/^[A-Za-z0-9_.-]{1,15}$/.test(raw.sharing.interface) || !Number.isFinite(Date.parse(raw.sharing.expiresAt))))
  )
    throw new Error(nearbyFallback);
  if (!raw.sharing) return raw;
  if ('kind' in raw.sharing) {
    if (raw.hintVersion !== 2 || !Number.isInteger(raw.sharing.port) || raw.sharing.port < 1 || raw.sharing.port > 65535)
      throw new Error(nearbyFallback);
    return { ...raw, sharing: { ...raw.sharing, address: nearbyAddress(raw.sharing.address) } };
  }
  return { ...raw, sharing: { ...raw.sharing, origin: nearbyOrigin(raw.sharing.origin) } };
}
export async function setNearbyVisibility(enabled: boolean, signal?: AbortSignal) {
  const response = await sendJson('/api/nearby-discovery/policy', { body: { enabled }, signal, timeout: 20_000 });
  if (!response.ok) throw new Error('Nearby discovery could not be saved. Refresh its status before trying again.');
  const current = await readNearbyVisibility(signal);
  if (!current.available || current.enabled !== enabled || (enabled && !current.sharing))
    throw new Error('Nearby discovery could not be confirmed. Refresh its status before trying again.');
  return current;
}

export const nearbyVisibilityKey = (userId: number) => ['nearby-discovery-policy', userId] as const;

export function useNearbyVisibilityToggle(enabled: boolean, disabled = false) {
  const { user } = useAppContext();
  const { sessionAbortSignal } = useUserContext();
  const visible = useWindowVisible();
  const client = useQueryClient();
  const queryKey = nearbyVisibilityKey(user.id);
  const allowed = enabled && visible && user.operator === true && !disabled;
  const status = useQuery({
    queryKey,
    enabled: allowed,
    retry: false,
    queryFn: ({ signal }) => readNearbyVisibility(AbortSignal.any([signal, sessionAbortSignal])),
  });
  const state = status.data;
  const toggle = useAutosavedToggle({
    id: 'nearby-discovery',
    scope: 'nearby-discovery-policy',
    saved: state?.available ? state.enabled : false,
    disabled: !allowed || !state?.available,
    readError: status.isError ? status.error.message : undefined,
    save: async (checked, signal) => {
      const saved = await setNearbyVisibility(checked, signal);
      await client.cancelQueries({ queryKey, exact: true });
      signal.throwIfAborted();
      client.setQueryData(queryKey, saved);
    },
  });
  return { toggle, status, allowed };
}
