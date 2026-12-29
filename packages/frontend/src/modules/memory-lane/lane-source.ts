import type { BackupCredentials } from '../system-backups/backup-api';
import type { GoBack, HistoryCheck, HistoryDesk, HistoryFolder, HistorySpot, searchMoment, TakenFile } from '../history/history-api';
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
  proof: { restore: boolean; files: boolean; code: boolean; stop?: boolean };
  /** Set for the history of a paired server. Its apps can be put back from here, everything else on that server itself. */
  server?: { id: string; name: string; url: string };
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
  /** How the desktop was arranged in a moment that holds Orbis. */
  readDesk?: (moment: string) => Promise<HistoryDesk>;
  /** The address of a wallpaper of that time. */
  wallpaper: (moment: string, hash: string) => string;
  search?: typeof searchMoment;
  readFolder: (spot: HistorySpot, signal?: AbortSignal) => Promise<HistoryFolder>;
  takeOut?: (
    spot: HistorySpot,
    options: { credentials?: BackupCredentials; signal: AbortSignal; onProgress: (taken: TakenFile) => void; onError: (message: string) => void },
  ) => Promise<unknown>;
};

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
