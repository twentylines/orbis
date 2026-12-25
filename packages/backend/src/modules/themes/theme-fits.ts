import { orbisVersionOrder } from '@runtipi/common/schemas/orbis-release-channel';
import { contractVersion } from '@runtipi/common/schemas/theme/registry';
import type { Release } from './theme-catalogue-schema';

export type Fit = { state: 'works' | 'different' | 'blocked' | 'newer'; reasons: string[] };

/** What this Orbis makes of a version before it is downloaded. */
export const fits = ({ api, orbis }: Pick<Release, 'api' | 'orbis'>): Fit =>
  api > contractVersion || (orbis !== undefined && orbisVersionOrder(orbis, process.env.ORBIS_VERSION ?? '') === 1)
    ? { state: 'newer', reasons: ['It needs a newer Orbis. Update Orbis first.'] }
    : { state: 'works', reasons: [] };

export const isUsable = (state: Fit['state']) => state === 'works' || state === 'different';
