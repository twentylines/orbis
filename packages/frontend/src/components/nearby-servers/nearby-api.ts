import { checked } from '@/lib/checked';
import { requestJson } from '@/lib/dashboard-json';
import { type } from 'arktype';
import { nearbyAddress, nearbyFallback, nearbyOrigin } from './nearby-address';

export { nearbyFallback, nearbyOrigin };

const nic = type({ id: /^[A-Za-z0-9_.-]{1,15}$/, address: 'string <= 15', prefixLength: '8 <= number.integer <= 30' });
const offer = {
  id: /^[a-f0-9]{32}$/,
  address: 'string',
  port: '1 <= number.integer <= 65535',
  expiresAt: type('string').narrow((value) => Number.isFinite(Date.parse(value))),
  verified: 'false',
} as const;
const candidate = type({ ...offer, 'kind?': "'https'", origin: 'string' });
const addressHint = type({ '+': 'reject', ...offer, kind: "'address'" });
const availableInterfaces = type({ available: 'true', interfaces: nic.array().atMostLength(32) });
const availableCandidates = type({ available: 'true', candidates: candidate.or(addressHint).array().atMostLength(16) });
export type NearbyCandidate = typeof candidate.infer | typeof addressHint.infer;
export type NearbyInterface = typeof nic.infer;
export function parseNearby(value: unknown, kind: 'interfaces' | 'scan') {
  if (value && typeof value === 'object' && 'available' in value && value.available === false) return { available: false as const };
  if (kind === 'interfaces') return checked(availableInterfaces, value, nearbyFallback);
  const result = checked(availableCandidates, value, nearbyFallback);
  return {
    ...result,
    candidates: result.candidates.map((item) =>
      item.kind === 'address' ? { ...item, address: nearbyAddress(item.address) } : { ...item, origin: nearbyOrigin(item.origin) },
    ),
  };
}

function request(action: 'interfaces' | 'scan', body?: object, signal?: AbortSignal) {
  return requestJson(`/api/nearby-discovery/${action}`, { body, signal, refused: () => new Error(nearbyFallback) });
}
export async function nearbyInterfaces(signal?: AbortSignal) {
  return parseNearby(await request('interfaces', undefined, signal), 'interfaces');
}
export async function scanNearby(selected: string, signal?: AbortSignal) {
  return parseNearby(await request('scan', { interface: selected }, signal), 'scan');
}
