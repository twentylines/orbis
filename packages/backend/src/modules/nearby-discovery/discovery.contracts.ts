import { isRecord } from '@/common/values';
import { isIP } from 'node:net';
import { BadRequestException } from '@nestjs/common';
import { type } from 'arktype';
import { privateTransferAddress, transferOrigin } from '../host-transfer/transfer-transport';

export const discoveryUnavailable = () => ({
  available: false as const,
  reason: 'Nearby discovery is unavailable. Enter the server address manually.',
});

const port = type('1 <= number.integer <= 65535');
const interfaceId = type(/^[A-Za-z0-9_.-]{1,15}$/);
const lanAddress = type('string').narrow((value) => isIP(value) === 4 && privateTransferAddress(value));
const expiresAt = type('string <= 40').narrow((value) => Number.isFinite(Date.parse(value)));
const origin = type('string').pipe.try((value) => {
  const url = transferOrigin(value);
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (url.protocol !== 'https:' || url.origin.length > 240 || url.port === '0' || (isIP(host) && !privateTransferAddress(host)))
    throw new Error('Invalid discovery origin');
  return url.origin;
});

const lanInterface = type({
  '+': 'delete',
  id: interfaceId,
  address: lanAddress,
  index: 'number.integer >= 1',
  prefixLength: '8 <= number.integer <= 30',
  preferred: 'boolean = false',
}).pipe(({ index: _index, ...item }) => item);
const candidate = type({ id: /^[a-f0-9]{32}$/, address: lanAddress, port, expiresAt, verified: 'false' });
const addressCandidate = type({ '...': candidate, '+': 'reject', kind: "'address'" });
const httpsCandidate = type({ '...': candidate, '+': 'delete', 'kind?': "'https'", origin })
  .narrow((item) => {
    const url = new URL(item.origin);
    return Number(url.port || 443) === item.port && (!isIP(url.hostname) || url.hostname === item.address);
  })
  .pipe(({ kind: _kind, ...item }) => item);
const addressSharing = type({
  '+': 'delete',
  kind: "'address'",
  address: lanAddress,
  port,
  interface: interfaceId,
  expiresAt,
  'origin?': 'undefined',
});
const httpsSharing = type({ '+': 'delete', 'kind?': "'https'", origin, interface: interfaceId, expiresAt }).pipe(
  ({ kind: _kind, ...sharing }) => sharing,
);

const contracts = {
  interfaces: type({ '+': 'delete', available: 'true', interfaces: lanInterface.array().atMostLength(32) }),
  scan: type({ '+': 'delete', available: 'true', candidates: addressCandidate.or(httpsCandidate).array().atMostLength(16) }),
  status: type({
    '+': 'delete',
    available: 'true',
    policyVersion: '1',
    enabled: 'boolean',
    'hintVersion?': '2',
    sharing: type('null').or(addressSharing).or(httpsSharing),
  }).narrow(({ enabled, hintVersion, sharing }) => !sharing || (enabled && (hintVersion === 2 || !('kind' in sharing)))),
};

export function discoveryBody(value: unknown, keys: string[]) {
  if (!isRecord(value)) throw new BadRequestException('Provide the nearby discovery fields.');
  if (Object.keys(value).some((key) => !keys.includes(key))) throw new BadRequestException('Provide only the nearby discovery fields.');
  return value as Record<string, unknown>;
}
export function discoveryInterface(value: unknown) {
  if (!interfaceId.allows(value)) throw new BadRequestException('Choose one private LAN interface.');
  return value;
}
export function discoveryResponse<Kind extends keyof typeof contracts>(value: unknown, kind: Kind) {
  if ((value as { available?: unknown } | null)?.available !== true) return discoveryUnavailable();
  return contracts[kind].assert(value) as (typeof contracts)[Kind]['infer'];
}
