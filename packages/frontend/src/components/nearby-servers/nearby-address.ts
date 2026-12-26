export const nearbyFallback = 'Other servers cannot be searched for right now. Type the address.';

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
