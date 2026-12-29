import { createHash } from 'node:crypto';

export const SHA256 = /^[a-f0-9]{64}$/;
export const IMAGE_ID = /^sha256:[a-f0-9]{64}$/;
export const UUID_V4 = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;

export const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
export const sameJson = (left: unknown, right: unknown) => JSON.stringify(left) === JSON.stringify(right);
export const sha256Hex = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');

export const canonicalJson = (value: unknown) =>
  JSON.stringify(value, (_key, child) =>
    isRecord(child) ? Object.fromEntries(Object.entries(child).sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))) : child,
  );

/** Makes the value when it is first asked for, and keeps it. */
export function once<T>(make: () => T) {
  let made: { value: T } | undefined;
  return () => {
    made ??= { value: make() };
    return made.value;
  };
}
