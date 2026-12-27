import isEmail from 'validator/lib/isEmail.js';
import { isNewBareUsername } from '@runtipi/common/schemas';

export function normalizeNewUsername(input: string): string | null {
  const value = input.trim().toLowerCase();
  if (value.length > 254) return null;
  if (isEmail(value)) return value;
  if (!isNewBareUsername(value)) return null;
  return value;
}
