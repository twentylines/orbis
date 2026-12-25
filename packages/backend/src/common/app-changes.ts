import { KeyedQueue } from './keyed-queue';
import { isMissing } from '@/common/read-private-file';
import fs from 'node:fs';
import path from 'node:path';
import { ConflictException, Logger } from '@nestjs/common';
import { APP_DATA_DIR, DATA_DIR } from './constants';
import { validateAppUrn } from './helpers/app-helpers';

type Change = { small: boolean; install: boolean; stop: boolean };

const small = new Set(['start', 'stop', 'restart']);
const holdFile = path.join(DATA_DIR, 'state', 'app-hold.json');
const missingNote = path.join(APP_DATA_DIR, '.orbis-disk-missing');
const directory = path.join(DATA_DIR, 'state', 'app-changes');
const marker = (appUrn: string) => path.join(directory, validateAppUrn(appUrn));
const admitted = new Map<string, Set<Change>>();
const turns = new KeyedQueue();
let cleared: Promise<void> | undefined;

export const pause = (milliseconds: number) => new Promise<void>((resolve) => void setTimeout(resolve, milliseconds).unref());

export class AppHeldException extends ConflictException {}

/** Nothing from an earlier process is still running, so its markers must not keep a backup waiting. */
export function forgetAppChanges() {
  cleared ??= fs.promises.rm(directory, { recursive: true, force: true }).catch((error) => {
    cleared = undefined;
    throw error;
  });
  return cleared;
}

/** In the last part of a move the server itself stops and starts the apps, so what Docker shows of them says nothing. */
export async function appsAreMoved() {
  try {
    const hold = JSON.parse(await fs.promises.readFile(holdFile, 'utf8'));
    return hold.move === 'still' && hold.until > Date.now();
  } catch {
    return false;
  }
}

/** The server puts an empty folder with a note in the place of a disk that is not there, and an app must not begin anew in it. */
async function diskMissing() {
  try {
    const place = (await fs.promises.readFile(missingNote, 'utf8')).trim();
    return `The disk with the data of the apps is not there. It belongs at ${place}. Connect it again, and the apps start by themselves.`;
  } catch (error) {
    return isMissing(error) ? undefined : 'The disk with the data of the apps does not answer. Connect it again, and the apps start by themselves.';
  }
}

/** While the server makes a backup it says which apps have to stay as they are, and until when at the latest. */
async function heldBecause(appUrn: string, change: Change) {
  const missing = change.stop ? undefined : await diskMissing();
  if (missing) return missing;
  let hold: { until?: unknown; all?: unknown; waiting?: string[]; app?: unknown; move?: unknown };
  try {
    hold = JSON.parse(await fs.promises.readFile(holdFile, 'utf8'));
    if (typeof hold?.until !== 'number') throw new Error('The hold has no end.');
    if (hold.waiting !== undefined && !Array.isArray(hold.waiting)) throw new Error('The hold does not name its apps.');
  } catch (error) {
    if (isMissing(error)) return;
    return `Orbis cannot tell whether a backup is copying this app, because ${holdFile} is unreadable. Nothing was changed.`;
  }
  if ((hold.until as number) <= Date.now()) return;
  if (hold.move === 'still') return 'The app data is being moved and this moment needs all apps to stay as they are. Try again in a few minutes.';
  if (hold.move)
    return change.small ? undefined : 'The app data is being moved to another folder. This app can be changed again when that is finished.';
  if (hold.app === appUrn) return 'This app is being copied for a backup. Try again in a moment.';
  // The backup knows every app that it still has to copy, so none may be added meanwhile.
  if (!change.small && (hold.all || (change.install ? hold.waiting?.length : hold.waiting?.includes(appUrn))))
    return 'A backup of this server is running. This app can be changed again as soon as it was copied.';
}

/** Tells the server that this app is changing. A backup copies it only once every change was left again. */
export function enterAppChange(appUrn: string, command: string): Promise<() => Promise<void>> {
  const change = { small: small.has(command), install: command === 'install', stop: command === 'stop' };
  return turns.run(appUrn, async () => {
    await forgetAppChanges();
    const changes = admitted.get(appUrn) ?? new Set<Change>();
    if (!changes.size) {
      await fs.promises.mkdir(directory, { recursive: true, mode: 0o700 });
      await fs.promises.writeFile(marker(appUrn), '');
    }
    // The server still waits for a change that is already admitted, so what belongs to it may continue.
    if (![...changes].some((other) => change.small || !other.small)) {
      const reason = await heldBecause(appUrn, change);
      if (reason) {
        if (!changes.size) await fs.promises.rm(marker(appUrn), { force: true });
        throw new AppHeldException(reason);
      }
    }
    admitted.set(appUrn, changes.add(change));
    return () =>
      turns
        .run(appUrn, async () => {
          if (!changes.delete(change) || changes.size) return;
          admitted.delete(appUrn);
          await fs.promises.rm(marker(appUrn), { force: true });
        })
        .catch((error) => new Logger('Apps').error(`The marker of ${appUrn} could not be removed: ${String(error)}`));
  });
}

/** Only a command that nobody waits for any more can meet a hold here. */
export async function waitForAppChange(appUrn: string, command: string) {
  for (;;) {
    try {
      return await enterAppChange(appUrn, command);
    } catch (error) {
      if (!(error instanceof AppHeldException)) throw error;
      await pause(1000);
    }
  }
}

/** The app keeps its marker until the work and what it announces as `finished` are over. */
export async function withAppChange<T>(appUrn: string, work: () => Promise<T>, command = 'update') {
  const leave = await enterAppChange(appUrn, command);
  let finished: unknown;
  try {
    const result = await work();
    finished = (result as { finished?: unknown } | undefined)?.finished;
    return result;
  } finally {
    const left = Promise.resolve(finished)
      .catch((error) => new Logger('Apps').error(`The outcome of ${appUrn} could not be recorded: ${String(error)}`))
      .then(leave);
    if (!finished) await left;
  }
}
