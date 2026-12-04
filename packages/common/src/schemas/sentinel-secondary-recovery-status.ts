const unavailableStates = [
  'local-only',
  'disconnected',
  'companion-changed',
  'device-key-expired',
  'relay-inactive',
  'check-recovery-setup',
] as const;

export type SentinelSecondaryRecoveryStatus =
  | { state: (typeof unavailableStates)[number]; url: null }
  | { state: 'available-on-tailnet'; url: string };

const label = '[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?';
const portal = new RegExp(`^https://${label}\\.${label}\\.ts\\.net:([1-9][0-9]{0,4})/sentinel/recovery/(?![\\s\\S])`);

export function parseSentinelSecondaryRecoveryStatus(value: unknown): SentinelSecondaryRecoveryStatus | null {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length !== 2) return null;
  if (!Object.hasOwn(value, 'state') || !Object.hasOwn(value, 'url')) return null;
  const { state, url } = value as Record<string, unknown>;
  if (state === 'available-on-tailnet' && typeof url === 'string') {
    const port = portal.exec(url)?.[1];
    if (port && port !== '443' && Number(port) <= 65535) return { state, url };
  }
  const unavailable = unavailableStates.find((candidate) => candidate === state);
  return unavailable && url === null ? { state: unavailable, url } : null;
}
