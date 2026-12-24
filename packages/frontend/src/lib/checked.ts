import './validation-runtime';
import { type } from 'arktype';
import { SHA256, UUID_V4 } from './identifiers';

export const uuidV4 = type(UUID_V4);
export const sha256 = type(SHA256);
export const safeCount = 'number.integer >= 0 & number <= 9007199254740991' as const;

/** The value in the shape the schema promises, or the given failure. */
export function checked<T>(schema: (value: unknown) => T | type.errors, value: unknown, failure: string): T {
  const result = schema(value);
  if (result instanceof type.errors) throw new Error(failure);
  return result;
}
