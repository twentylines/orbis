import { queryOptions } from '@tanstack/react-query';
import { hostRequest } from './core-update-api';

export type HostPackage = {
  name: string;
  installedVersion: string;
  candidateVersion: string;
  downloadBytes: number | null;
  security: boolean;
  ready?: boolean;
  sources: Array<{ origin: string | null; archive: string | null; site: string | null; trusted: boolean }>;
};
export type HostPackageInventory = {
  manager?: 'apt' | 'packagekit';
  setupPackages?: string[];
  fullUpgradeOnly?: boolean;
  available: boolean;
  reason?: string;
  operatingSystem?: string;
  checkedAt?: string;
  indexesUpdatedAt?: string | null;
  rebootRequired?: boolean;
  packageCount?: number;
  readiness?: 'available' | 'unavailable';
  readyPackageCount?: number;
  deferredPackageCount?: number;
  truncated?: boolean;
  packages?: HostPackage[];
};

export function hostPackageInventoryOptions() {
  return queryOptions({
    queryKey: ['orbis-host-packages'],
    queryFn: ({ signal }) => hostRequest<HostPackageInventory>('packages', undefined, signal),
    staleTime: 60_000,
    gcTime: 30 * 60_000,
    refetchOnWindowFocus: false,
    retry: false,
  });
}
