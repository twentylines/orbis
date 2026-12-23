import { isRecord } from '@/common/values';
import { readHostSocket } from './host-socket';

type Group = '/v1/telemetry' | '/v1/processes' | '/v1/sensors' | '/v1/drives';

/** Reads one group of host readings. Any failure becomes the group's own "unavailable" answer. */
export const readHostGroup = <T>(
  group: Group,
  parse: (value: unknown) => T,
  unavailable: (reason?: string) => T,
  purpose: string,
  updatePurpose = purpose,
) =>
  readHostSocket(process.env.ORBIS_HOST_SOCKET, group, parse, (reason) => {
    if (reason === 'missing') return unavailable(`Connect the Orbis host service to ${purpose}.`);
    return unavailable(reason === 'older' ? `Update the Orbis host service to ${updatePurpose}.` : undefined);
  }).catch(() => unavailable());

type Cached<T> = { expiresAt: number; result: T };

/** Several readers share one request, and its answer until `freshUntil`. */
export function cachedReading<T>(request: () => Promise<T>, freshUntil: (result: T, startedAt: number) => number) {
  let cached: Cached<T> | undefined;
  let pending: Promise<T> | undefined;
  return {
    read(reuse: (cached: Cached<T>) => T = ({ result }) => result): Promise<T> {
      if (cached && cached.expiresAt > Date.now()) return Promise.resolve(reuse(cached));
      const startedAt = Date.now();
      pending ??= request()
        .then((result) => {
          cached = { expiresAt: freshUntil(result, startedAt), result };
          return result;
        })
        .finally(() => {
          pending = undefined;
        });
      return pending;
    },
  };
}

export function hostRecord(value: unknown) {
  if (!isRecord(value)) throw new Error('Invalid host reading');
  return value;
}

export function hostCount(value: unknown, maximum = Number.MAX_SAFE_INTEGER): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0 || value > maximum) throw new Error('Invalid host count');
  return value;
}

export function hostName(value: unknown, maximum: number): string {
  if (
    typeof value !== 'string' ||
    !value.length ||
    Array.from(value).length > maximum ||
    Array.from(value).some((character) => character !== ' ' && /[\p{C}\p{Z}]/u.test(character))
  )
    throw new Error('Invalid host label');
  return value;
}

export function hostSampledAt(sampledAt: unknown, now: number) {
  const timestamp =
    typeof sampledAt === 'string' && sampledAt.length <= 40 && /^\d{4}-\d{2}-\d{2}T/.test(sampledAt) ? Date.parse(sampledAt) : Number.NaN;
  if (typeof sampledAt !== 'string' || !Number.isFinite(timestamp) || timestamp > now + 5000) throw new Error('Invalid host timestamp');
  return { sampledAt, timestamp };
}
