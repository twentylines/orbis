import { checked, safeCount as count, uuidV4 as uuid } from '@/lib/checked';
import { requestJson } from '@/lib/dashboard-json';
import { widgetSizes } from '@runtipi/common/schemas/theme/basics';
import { type } from 'arktype';
import { type BackupCredentials, backupRefusal, downloadBackup } from '../system-backups/backup-api';

const time = 'number.integer > 0';
const urn = 'string <= 511';
const percent = type('number >= 0 & number <= 100').or('null');
const work = {
  id: uuid,
  message: 'string <= 1024',
  percent,
  createdAt: time,
  updatedAt: time,
  notes: 'string[]',
  status: "'running' | 'succeeded' | 'failed' | 'cancelled'",
} as const;

const scheduleSchema = type({
  every: "'never' | 'day' | 'week'",
  /** Counted from Sunday. */
  day: '0 <= number.integer <= 6',
  hour: '0 <= number.integer <= 23',
  minute: '0 <= number.integer <= 59',
});
const momentSchema = type({
  id: uuid,
  at: time,
  why: "'hand' | 'schedule' | 'update' | 'before' | string",
  /** It holds Orbis and every app, so the whole server can go back to it. */
  whole: 'boolean',
  /** How much space it needed. Moments share everything that did not change. */
  addedBytes: type(count).or('null'),
  apps: type({ urn, complete: 'boolean', 'bytes?': type(count).or('null') }).array(),
});
export const historySchema = type({ available: 'false' }).or({
  available: 'true',
  problem: 'string | null',
  /** There is a history, and this server has lost its recovery key. */
  locked: 'boolean',
  /** Without a folder it is next to Orbis. On the same disk it does not survive that disk. */
  place: { folder: 'string | null', state: "'ready' | 'away' | 'wrong' | 'full' | null", sameDisk: 'boolean', freeBytes: type(count).or('null') },
  /** Whether somebody wrote the recovery key down, or null while there is none. */
  keySaved: 'boolean | null',
  schedule: scheduleSchema,
  'zone?': type({ name: 'string | null', offsetMinutes: '-1440 <= number.integer <= 1440' }).or('null'),
  next: type(time).or('null'),
  /** An older Host does not say what it is saving. */
  run: type({
    ...work,
    addedBytes: count,
    'step?': 'string <= 64',
    'app?': type(urn).or('null'),
    'doneBytes?': count,
    'totalBytes?': type(count).or('null'),
  }).or('null'),
  moments: momentSchema.array(),
  restore: type({
    id: uuid,
    moment: uuid,
    'path?': 'string',
    'safetyMoment?': type(uuid).or('null'),
    app: type(urn).or('null'),
    status: "'running' | 'succeeded' | 'rolled-back'",
    message: 'string <= 1024',
    'step?': 'string <= 64',
    'undoing?': 'boolean',
    percent,
    canCancel: 'boolean',
    updatedAt: time,
  }).or('null'),
});
const takenSchema = type({ ...work, name: 'string', bytes: count });
const folderSchema = type({
  items: type({ name: 'string', kind: "'folder' | 'file' | 'link'", size: count, changed: 'number.integer' }).array(),
  more: 'boolean',
});
const resultsSchema = type({
  items: type({
    name: 'string',
    kind: "'file'",
    app: type(urn).or('null'),
    path: '1 <= string <= 4096',
    size: count,
    changed: 'number.integer',
  }).array(),
  more: 'boolean',
});
const checkSchema = type({
  /** Going back names this review, so the server goes back to exactly what was checked. */
  reviewId: uuid,
  moment: uuid,
  'path?': 'string',
  app: type(urn).or('null'),
  /** After this it has to be checked again. */
  until: time,
  version: 'string',
  installedVersion: 'string',
  bytes: count,
  /** `replaces` is false for an app that is not here now, which gets its data back. */
  apps: type({ urn, at: time, bytes: count, complete: 'boolean', empty: 'boolean', replaces: 'boolean' }).array(),
  /** Apps that were added later. They and their data would be gone. */
  gone: type(urn).array(),
  'withoutSafety?': 'boolean',
  /** What the moment does not include. */
  notes: 'string[]',
});
const deskSchema = type({
  /** Null when the moment does not say how the desktop was arranged. */
  preferences: 'unknown',
  widgets: { widgets: type({ key: 'string', widget: 'string', size: type.enumerated(...widgetSizes) }).array(), 'order?': 'string[]' },
});
const keySchema = type({ key: 'string > 0' });

export type HistorySnapshot = typeof historySchema.infer;
export type HistoryMoment = typeof momentSchema.infer;
export type HistorySchedule = typeof scheduleSchema.infer;
export type HistoryCheck = typeof checkSchema.infer;
export type HistoryResults = typeof resultsSchema.infer;
export type HistoryFolder = typeof folderSchema.infer;
export type HistoryDesk = typeof deskSchema.infer;
export type TakenFile = typeof takenSchema.infer;
/** A place in a moment. Without an app it belongs to Orbis itself, where only media can be opened. */
export type HistorySpot = { moment: string; app?: string; path: string };

async function ask<T>(schema: (value: unknown) => T | type.errors, path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  return checkedAnswer(schema, `/api/system-backups/history${path}`, body, signal);
}
async function checkedAnswer<T>(schema: (value: unknown) => T | type.errors, path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  const answer = await requestJson(path, {
    body,
    signal,
    refused: backupRefusal,
    unreadable: 'The server response could not be read. Refresh and try again.',
  });
  return checked(schema, answer, 'The server returned an unsupported history. Refresh Orbis and try again.');
}

export const readHistory = (signal?: AbortSignal) => ask(historySchema, '', undefined, signal);
export const addMoment = () => ask(historySchema, '', {});
/** For a run that adds a moment, or a file that is being taken out. */
export const cancelHistoryWork = (id: string) => ask(historySchema, `/${id}/cancel`, {});
export const chooseSchedule = (schedule: HistorySchedule) => ask(historySchema, '/schedule', schedule);
export const forgetMoment = (moment: string, credentials?: BackupCredentials) => ask(historySchema, '/forget', { moment, credentials });
/** What going back would replace, or why it is refused. The server only goes back after this. */
export const checkMoment = (moment: string, app?: string, path?: string) => ask(checkSchema, '/check', { moment, app, path });
export type GoBack = {
  moment: string;
  /** Without an app the whole server goes back. */
  app?: string;
  /** One file or folder of the app. */
  path?: string;
  reviewId: string;
  /** Only after the person agreed, when the review said there is no safety copy. */
  acceptWithoutSafety?: true;
  credentials?: BackupCredentials;
};
export const goBack = ({ moment, app, path, reviewId, acceptWithoutSafety, credentials }: GoBack) =>
  ask(historySchema, '/back', {
    moment,
    app,
    path,
    reviewId,
    ...(acceptWithoutSafety ? { acceptWithoutSafety } : {}),
    confirmation: 'replace',
    credentials,
  });
/** Stops a put back while it can still be stopped; the server then goes back to how it was. */
export const cancelRestore = async (id: string, credentials?: BackupCredentials) => {
  await requestJson(`/api/system-backups/restores/${encodeURIComponent(id)}/cancel`, {
    body: credentials ?? {},
    refused: backupRefusal,
    unreadable: 'The server response could not be read. Refresh and try again.',
  });
};
export const readRecoveryKey = async (credentials: BackupCredentials) => (await ask(keySchema, '/key', credentials)).key;
/** `end` is the last group of the key, which shows that it was really written down. */
export const confirmRecoveryKey = (end: string) => ask(historySchema, '/key/saved', { end });
export const unlockHistory = (key: string, credentials: BackupCredentials) => ask(historySchema, '/unlock', { key, credentials });
/** Keeps the history in this folder from now on, or next to Orbis with `null`. The one from before stays where it is. */
/** `acceptSameDisk` only after the person agreed to keep moments on the drive Orbis runs from. */
export const moveHistory = (folder: string | null, credentials: BackupCredentials, acceptSameDisk = false) =>
  ask(historySchema, '/place', { folder, credentials, ...(acceptSameDisk ? { acceptSameDisk: true } : {}) });
/** Puts a history that nobody can open aside. Nothing is deleted. */
export const beginNewHistory = (credentials: BackupCredentials) => ask(historySchema, '/new', credentials);
export const searchMoment = (moment: string, name: string, signal: AbortSignal) =>
  ask(resultsSchema, '/search', { moment, name, limit: 100 }, AbortSignal.any([signal, AbortSignal.timeout(15_000)]));
export const readFolder = (spot: HistorySpot, signal?: AbortSignal) => ask(folderSchema, '/browse', spot, signal);
/** How the desktop of this account was arranged in a moment that holds Orbis. */
export const readDesk = (moment: string, signal?: AbortSignal) => ask(deskSchema, `/${moment}/desk`, undefined, signal);
export const deskWallpaper = (moment: string, hash: string) => `/api/system-backups/history/${moment}/wallpaper/${hash}`;

const pause = (signal: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason);
    const stop = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', stop);
      resolve();
    }, 700);
    signal.addEventListener('abort', stop, { once: true });
  });

/** Gets a file, or a folder as an archive, and lets the browser save it. Aborting ends the work on the server as well. */
export async function takeOut(
  spot: HistorySpot,
  options: { credentials?: BackupCredentials; signal: AbortSignal; onProgress: (taken: TakenFile) => void; onError: (message: string) => void },
) {
  const { credentials, signal, onProgress, onError } = options;
  let taken = await ask(takenSchema, '/take', { ...spot, credentials });
  try {
    while (taken.status === 'running') {
      onProgress(taken);
      await pause(signal);
      taken = await ask(takenSchema, `/taken/${taken.id}`, undefined, signal);
    }
    signal.throwIfAborted();
  } catch (error) {
    if (signal.aborted) await cancelHistoryWork(taken.id).catch(() => undefined);
    throw error;
  }
  if (taken.status !== 'succeeded') throw new Error(taken.message);
  onProgress(taken);
  return downloadBackup(taken.id, {}, onError, 'history');
}

/** The history of a paired server. Its files, its recovery key and its place are only changed on that server. */
export function pairedHistory(server: string) {
  const path = `/api/cluster/servers/${encodeURIComponent(server)}/memory-lane`;
  const work = <T>(schema: (value: unknown) => T | type.errors, work: string, body?: object, signal?: AbortSignal) =>
    checkedAnswer(schema, path, { work, ...(body && { body }) }, signal);
  return {
    read: (signal?: AbortSignal) => work(historySchema, 'read', undefined, signal),
    add: () => work(historySchema, 'start'),
    cancel: (id: string) => work(historySchema, 'cancel', { id }),
    schedule: (schedule: HistorySchedule) => work(historySchema, 'schedule', schedule),
    check: (moment: string, app?: string, path?: string) => work(checkSchema, 'check', { moment, app, path }),
    search: (moment: string, name: string, signal: AbortSignal) => work(resultsSchema, 'search', { moment, name, limit: 100 }, signal),
    readFolder: (spot: HistorySpot, signal?: AbortSignal) => work(folderSchema, 'browse', spot, signal),
    goBack: ({ acceptWithoutSafety, ...asked }: GoBack) =>
      checkedAnswer(historySchema, `${path}/back`, { ...asked, ...(acceptWithoutSafety && { acceptWithoutSafety }), confirmation: 'replace' }),
    desk: (moment: string, signal?: AbortSignal) => work(deskSchema, 'desk', { moment }, signal),
    wallpaper: (moment: string, hash: string) => `${path}/${moment}/wallpaper/${hash}`,
    cancelRestore: async (id: string) => {
      await work(type('unknown'), 'stop', { id });
    },
  };
}
