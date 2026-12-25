import { randomBytes, timingSafeEqual } from 'node:crypto';

/** Host sends this along when it asks whether somebody may open an app. Nobody else learns it. */
export const doorKey = randomBytes(24).toString('hex');

export const isDoorKey = (value: unknown) =>
  typeof value === 'string' && value.length === doorKey.length && timingSafeEqual(Buffer.from(value), Buffer.from(doorKey));
