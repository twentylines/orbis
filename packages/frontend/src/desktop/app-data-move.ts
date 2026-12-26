import { queryOptions } from '@tanstack/react-query';
import { hostRequest } from './core-update-api';

export type AppDataMove = {
  id: string;
  state: 'changing' | 'undoing' | 'complete' | 'undone';
  step: string;
  percent: number | null;
  reason: string | null;
  notes: string[];
  failed: { app: string; reason: string }[];
  from: string;
  to: string;
  started: number | null;
  changed: number;
};
export type AppDataStatus = {
  folder: string;
  path: string;
  home: string;
  split: string | null;
  missing: { path: string; reason?: string; replaced: boolean; copyId: string | null; since: number | null; fallbackId: string } | null;
  move: AppDataMove | null;
  old: { path: string; bytes: number; since: number; removing: boolean; reason: string | null }[];
};
export type AppDataReview = { from: string; to: string; disk: string | null; free: number; notes: string[] };

export const appDataMoveActive = (move: AppDataMove | null | undefined) => move?.state === 'changing' || move?.state === 'undoing';

const steps: Record<string, string> = {
  prepare: 'Preparing the move',
  copy: 'Copying the app data',
  compare: 'Comparing the copy',
  again: 'Copying what changed since',
  stop: 'Stopping the apps',
  rest: 'Copying the last changes',
  switch: 'Changing to the new folder',
  apps: 'Starting the apps',
  start: 'Starting Orbis',
  check: 'Checking Orbis',
};
export const appDataMoveStep = (move: AppDataMove) =>
  move.state === 'undoing' ? 'Returning to the current folder' : (steps[move.step] ?? 'Moving the app data');

export function appDataOptions(userId: number, enabled = true) {
  return queryOptions({
    queryKey: ['orbis-app-data', userId] as const,
    queryFn: ({ signal }) => hostRequest<AppDataStatus>('app-data', undefined, signal),
    enabled,
    retry: false,
    staleTime: 1500,
    // Orbis itself restarts near the end, so a failed read is no reason to stop looking.
    refetchInterval: ({ state: { data, error } }) =>
      appDataMoveActive(data?.move) || data?.old.some((copy) => copy.removing)
        ? error
          ? 3000
          : 1500
        : data?.missing || data?.move?.failed.length
          ? 5000
          : false,
    refetchIntervalInBackground: false,
  });
}
