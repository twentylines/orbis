import { createContext, useContext } from 'react';
import type { BackupCredentials } from '../system-backups/backup-api';
import type { GoBack, HistoryCheck, HistoryFolder, HistorySpot, searchMoment, TakenFile } from '../history/history-api';
import type { History } from './lane-model';

/**
 * Everything Memory Lane reads and does. Settings fill it from the signed-in session; first setup can fill it from its own.
 * Nothing in the lane reaches past it.
 */
export type LaneSource = {
  history: History | undefined;
  /** Why there is no history to show, in plain words. */
  problem: string | null;
  operator: boolean;
  /** The account confirms with its password before going back or taking a file out. */
  proof: { restore: boolean; files: boolean; code: boolean };
  serverName: string;
  appName: (urn: string) => string;
  appIcon: (urn: string) => string;
  /** The apps installed now, for the present when there is no desktop to show. */
  present: readonly string[];
  check: (target: { moment: string; path?: string; app?: string }) => Promise<HistoryCheck>;
  goBack: (request: GoBack) => Promise<unknown>;
  addMoment: () => Promise<History>;
  /** Stops a run that adds a moment. */
  cancel: (id: string) => Promise<unknown>;
  /** Stops a put back while it can still be stopped. */
  cancelRestore: (id: string, credentials?: BackupCredentials) => Promise<unknown>;
  search?: typeof searchMoment;
  readFolder: (spot: HistorySpot, signal?: AbortSignal) => Promise<HistoryFolder>;
  takeOut: (
    spot: HistorySpot,
    options: { credentials?: BackupCredentials; signal: AbortSignal; onProgress: (taken: TakenFile) => void; onError: (message: string) => void },
  ) => Promise<unknown>;
};

export const LaneSourceContext = createContext<LaneSource | null>(null);

export function useLaneSource() {
  const source = useContext(LaneSourceContext);
  if (!source) throw new Error('Memory Lane needs a source.');
  return source;
}

/** The name an app had, also after it was removed. */
export function nameFromUrn(urn: string) {
  const id = urn.split(':')[0] ?? urn;
  return id
    .split(/[-_]+/)
    .filter(Boolean)
    .map((word) => word[0]?.toUpperCase() + word.slice(1))
    .join(' ');
}

export const appIconPath = (urn: string) => `/api/marketplace/apps/${encodeURIComponent(urn)}/image`;
