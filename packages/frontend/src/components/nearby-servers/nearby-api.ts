import { checked } from '@/lib/checked';
import { requestJson } from '@/lib/dashboard-json';
import { type } from 'arktype';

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
export const nearbyFallback = 'Nearby discovery is unavailable. Enter the server address manually.';

export function nearbyAddress(value: string) {
  const parts = value.split('.');
  const [a, b] = parts.map(Number);
  if (
    parts.length !== 4 ||
    parts.some((part) => !/^\d{1,3}$/.test(part) || Number(part) > 255) ||
    parts.map(Number).join('.') !== value ||
    !(a === 10 || (a === 172 && b !== undefined && b >= 16 && b <= 31) || (a === 192 && b === 168))
  )
    throw new Error('Invalid nearby private address.');
  return value;
}

export function nearbyOrigin(value: string) {
  const url = new URL(value);
  if (
    value.length > 240 ||
    url.protocol !== 'https:' ||
    url.username ||
    url.password ||
    url.pathname !== '/' ||
    url.search ||
    url.hash ||
    url.port === '0'
  )
    throw new Error('Invalid nearby HTTPS address.');
  return url.origin;
}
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
