import { orbisVersionOrder } from '@runtipi/common/schemas/orbis-release-channel';
import { isNewer, readEngine } from '@runtipi/common/schemas/theme/registry';
import type { Release } from './theme-catalogue-schema';

export type Fit = { state: 'works' | 'different' | 'blocked' | 'newer'; reasons: string[] };

/** What this Orbis makes of a version before it is downloaded. */
export function fits(release: Pick<Release, 'api' | 'engine' | 'orbis'>): Fit {
  const engine = readEngine(release.engine ?? release.api);
  if (!engine) return { state: 'blocked', reasons: ['The theme has an invalid engine version. Choose another version.'] };
  return isNewer(engine) || (release.orbis !== undefined && orbisVersionOrder(release.orbis, process.env.ORBIS_VERSION ?? '') === 1)
    ? { state: 'newer', reasons: ['It needs a newer Orbis. Update Orbis first.'] }
    : { state: 'works', reasons: [] };
}

export const isUsable = (state: Fit['state']) => state === 'works' || state === 'different';
