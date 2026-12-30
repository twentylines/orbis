import { fromAny } from '@total-typescript/shoehorn';
import { mock } from 'vitest-mock-extended';
import type { CacheService } from '@/core/cache/cache.service';
import type { LoggerService } from '@/core/logger/logger.service';
import { SessionManager } from '../session.manager';
import { SignInGuard } from '../sign-in-guard';

/** Keeps what is written for as long as it was asked to. */
export function keptCache() {
  const kept = new Map<string, { value: string; until: number }>();
  const cache = fromAny<CacheService, unknown>({
    set: (key: string, value: string, seconds: number) => void kept.set(key, { value, until: Date.now() + seconds * 1000 }),
    get: (key: string) => ((kept.get(key)?.until ?? 0) > Date.now() ? kept.get(key)?.value : undefined),
    del: (key: string) => void kept.delete(key),
    getByPrefix: async (prefix: string) => [...kept].filter(([key]) => key.startsWith(prefix)).map(([key, { value: val }]) => ({ key, val })),
  });
  return { kept, cache };
}

export const newGuard = (cache = keptCache().cache, jwtSecret = 'fixture-secret', dataDir = '/nonexistent') =>
  new SignInGuard(
    cache,
    fromAny({ get: (key: string) => (key === 'jwtSecret' ? jwtSecret : { dataDir }) }),
    mock<LoggerService>(),
    new SessionManager(cache),
  );
