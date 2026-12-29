export const nearbyUnavailableCodes = ['host-unavailable', 'unsupported', 'https-required', 'interface-unavailable'] as const;
export type NearbyUnavailableCode = (typeof nearbyUnavailableCodes)[number];
export function nearbyUnavailableCode(value: unknown): NearbyUnavailableCode | undefined {
  return nearbyUnavailableCodes.find((code) => code === value);
}
export function nearbyUnavailableMessage(code?: NearbyUnavailableCode) {
  if (code === 'unsupported') return 'This installation cannot do this yet.';
  if (code === 'https-required') return 'This needs HTTPS.';
  if (code === 'interface-unavailable') return 'No local network was found.';
  return 'Nearby discovery is not running on this server.';
}
