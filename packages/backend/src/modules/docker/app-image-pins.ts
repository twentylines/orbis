import { IMAGE_ID, SHA256, isRecord, sha256Hex, canonicalJson } from '@/common/values';
import { absent, isPrivateDirectory, readPrivateFile, isMissing } from '@/common/read-private-file';
import { writePrivateFile } from '@/common/write-private-file';
import { assertPackageLinks, portablePackageLink } from '../app-stores/app-package-links';
import { randomUUID } from 'node:crypto';
import type { Stats } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { APP_GENERATED_COMPOSE_FILENAME } from '@/common/constants';
import { syncDirectory } from '@/common/sync-directory';

const fail = () => new Error('Retained app image pins could not be verified.');
const service = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/;
const maximum = 128 * 1024;
async function directorySafe(directory: string, create: boolean) {
  const parents: string[] = [];
  for (let current = directory; ; current = path.dirname(current)) {
    parents.unshift(current);
    if (path.dirname(current) === current) break;
  }
  for (const current of parents) {
    let stat: Stats;
    try {
      stat = await fs.lstat(current);
    } catch (error) {
      if (!isMissing(error)) throw error;
      if (!create) return false;
      await fs.mkdir(current, { mode: 0o700 });
      stat = await fs.lstat(current);
    }
    if (!stat.isDirectory() || (current === directory && !isPrivateDirectory(stat))) throw fail();
  }
  return true;
}

async function read(file: string) {
  if (!(await directorySafe(path.dirname(file), false))) return null;
  return (await readPrivateFile(file, { maximum, exact: true, fail }).catch(absent))?.bytes ?? null;
}
const keys = (value: Record<string, unknown>, expected: string[]) => Object.keys(value).sort().join('\0') === expected.sort().join('\0');
export type AppImagePinSource = { appUrn: string; project: string; sourceSha256: string };
export type AppImagePins = AppImagePinSource & { version: 1; pointId: string; services: Record<string, string> };
export type AppImagePinInput = Pick<AppImagePins, 'version' | 'pointId' | 'sourceSha256' | 'services'>;

export function appImagePinSourceSha256(source: unknown, userCompose: string | null) {
  if (!isRecord(source) || (userCompose !== null && typeof userCompose !== 'string')) throw fail();
  const canonical = canonicalJson({ source, userCompose });
  if (Buffer.byteLength(canonical) > 2 * 1024 * 1024) throw fail();
  return sha256Hex(canonical);
}

function validate(value: unknown): AppImagePins {
  if (
    !isRecord(value) ||
    !keys(value, ['version', 'pointId', 'appUrn', 'project', 'sourceSha256', 'services']) ||
    value.version !== 1 ||
    typeof value.pointId !== 'string' ||
    !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(value.pointId) ||
    typeof value.appUrn !== 'string' ||
    !/^[a-z0-9][a-z0-9._-]{0,127}:[a-z0-9][a-z0-9._-]{0,127}$/.test(value.appUrn) ||
    value.project !== value.appUrn.replace(':', '_') ||
    typeof value.sourceSha256 !== 'string' ||
    !SHA256.test(value.sourceSha256) ||
    !isRecord(value.services) ||
    Object.keys(value.services).length < 1 ||
    Object.keys(value.services).length > 256 ||
    Object.entries(value.services).some(([name, image]) => !service.test(name) || typeof image !== 'string' || !IMAGE_ID.test(image))
  )
    throw fail();
  return value as AppImagePins;
}

function location(directory: string, appUrn: string) {
  if (!path.isAbsolute(directory) || path.normalize(directory) !== directory) throw fail();
  return path.join(directory, `${sha256Hex(appUrn)}.json`);
}

export async function readAppImagePins(
  directory: string,
  source: Pick<AppImagePinSource, 'appUrn' | 'project'> & Partial<Pick<AppImagePinSource, 'sourceSha256'>>,
): Promise<{ pins: AppImagePins; path: string } | null> {
  const file = location(directory, source.appUrn);
  const bytes = await read(file);
  if (!bytes) return null;
  const pins = decodeAppImagePins(bytes);
  if (
    pins.appUrn !== source.appUrn ||
    pins.project !== source.project ||
    (source.sourceSha256 !== undefined && pins.sourceSha256 !== source.sourceSha256)
  )
    throw fail();
  return { pins, path: file };
}

export function decodeAppImagePins(bytes: Uint8Array): AppImagePins {
  if (!(bytes instanceof Uint8Array) || !bytes.length || bytes.length > maximum) throw fail();
  const raw: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  if (
    !isRecord(raw) ||
    !keys(raw, ['x-orbis-image-pin', 'services']) ||
    !isRecord(raw['x-orbis-image-pin']) ||
    !keys(raw['x-orbis-image-pin'], ['version', 'pointId', 'appUrn', 'project', 'sourceSha256']) ||
    !isRecord(raw.services)
  )
    throw fail();
  const images = Object.fromEntries(
    Object.entries(raw.services).map(([name, value]) => {
      if (!isRecord(value) || !keys(value, ['image', 'pull_policy']) || value.pull_policy !== 'never') throw fail();
      return [name, value.image];
    }),
  );
  return validate({ ...raw['x-orbis-image-pin'], services: images });
}

export function encodeAppImagePins(source: AppImagePinSource, input: AppImagePinInput) {
  const pins = validate({ ...input, appUrn: source.appUrn, project: source.project });
  if (source.sourceSha256 !== undefined && pins.sourceSha256 !== source.sourceSha256) throw fail();
  const { services, ...metadata } = pins;
  const data = JSON.stringify({
    'x-orbis-image-pin': metadata,
    services: Object.fromEntries(
      Object.entries(services)
        .sort()
        .map(([name, image]) => [name, { image, pull_policy: 'never' }]),
    ),
  });
  if (Buffer.byteLength(data) > maximum) throw fail();
  return { pins, data: Buffer.from(data) };
}

export async function writeAppImagePins(directory: string, source: AppImagePinSource, input: AppImagePinInput) {
  const { pins, data } = encodeAppImagePins(source, input);
  const file = location(directory, source.appUrn);
  await directorySafe(directory, true);
  await writePrivateFile(file, data);
  return { pins, path: file };
}

export async function removeAppImagePins(directory: string, appUrn: string) {
  const file = location(directory, appUrn);
  if (!(await directorySafe(directory, false))) return;
  try {
    const stat = await fs.lstat(file);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.uid !== process.geteuid?.() || (stat.mode & 0o077) !== 0) throw fail();
    await fs.unlink(file);
    await syncDirectory(directory);
  } catch (error) {
    if (!isMissing(error)) throw error;
  }
}

/** Called only after reset inventory and app identity are rechecked under the app mutex. */
export async function discardAppImagePinUpdate(directory: string, appUrn: string, metadata: string, env: string) {
  const guard = await updateGuard(directory, appUrn);
  if (!guard) return;
  const { staging, swap } = stagedPaths(directory, guard.id, metadata);
  if (await directorySafe(staging, false)) {
    const journal = await readUpdateJournal(staging, guard);
    if (
      !isRecord(journal) ||
      journal.version !== guard.version ||
      journal.id !== guard.id ||
      journal.phase !== guard.phase ||
      journal.appUrn !== appUrn ||
      journal.metadata !== metadata ||
      journal.env !== env
    )
      throw recovery();
    if (guard.version === 2) {
      if (!sameDirectory(await fs.lstat(staging), journal.stagingIdentity)) throw recovery();
      if (journal.swapIdentity && (await directorySafe(swap, false))) {
        const parent = path.dirname(metadata);
        if (!sameDirectory(await fs.lstat(parent), journal.metadataParent) || !sameDirectory(await fs.lstat(swap), journal.swapIdentity))
          throw recovery();
        await fs.rm(swap, { recursive: true });
        await syncDirectory(parent);
      }
    }
    await fs.rm(staging, { recursive: true });
    await syncDirectory(directory);
  }
  await requireAppImagePinUpdate(directory, appUrn, guard.id);
  await fs.unlink(updatePath(directory, appUrn));
  await syncDirectory(directory);
}

const isDirectory = async (directory: string) => (await fs.lstat(directory).catch(absent))?.isDirectory() === true;

/** The staged updates of an app. An unreadable guard names none, but every staging folder says for which request it was made. */
async function stagedUpdateIds(directory: string, appUrn: string, requestId?: string) {
  const guard = await updateGuard(directory, appUrn).catch(() => undefined);
  if (guard !== undefined) return guard && (!requestId || (guard.version === 2 && guard.requestId === requestId)) ? [guard.id] : [];
  if (!requestId) return [];
  const found: string[] = [];
  for (const name of await fs.readdir(directory)) {
    const id = /^update-([a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12})$/.exec(name)?.[1];
    if (!id) continue;
    const journal = path.join(directory, name, 'journal.json');
    const owner = await readOwned(journal, 4 * 1024 * 1024, 0o077)
      .then((bytes): unknown => JSON.parse(bytes.toString()))
      .catch(() => null);
    if (isRecord(owner) && owner.appUrn === appUrn && owner.id === id && owner.requestId === requestId) found.push(id);
  }
  return found.length === 1 ? found : [];
}

/** The folder of the one update that waits for a decision. Leftovers of another update must never pass for it. */
export async function stagedUpdate(directory: string, appUrn: string, requestId?: string) {
  const guard = await updateGuard(directory, appUrn).catch(() => undefined);
  if (guard === undefined && !requestId) return;
  const [id] = await stagedUpdateIds(directory, appUrn, requestId);
  return id ? { id, staging: stagedPaths(directory, id).staging } : undefined;
}

/** Puts the files of an update that nobody continues in one place, however far it got. `back` takes the version from before, `keep` what the app uses now.
 * Only looks at what is on the disk, so it can be repeated after every cut and does not need the journal. Says which version the app has then. */
export async function placeUpdateFiles(directory: string, id: string, metadata: string, env: string, choice: 'back' | 'keep') {
  const staged = stagedPaths(directory, id, metadata);
  // Earlier releases kept both versions next to the journal.
  const swap = (await isDirectory(staged.swap)) ? staged.swap : staged.staging;
  const previous = path.join(swap, 'previous-live');
  const target = path.join(swap, 'target');
  const move = async (from: string, to: string) => {
    await fs.rename(from, to);
    await syncDirectory(path.dirname(metadata));
    await syncDirectory(swap);
  };
  const live = await isDirectory(metadata);
  const staying = await isDirectory(target);
  if (await isDirectory(previous)) {
    if (choice === 'back' || !(live || staying)) {
      if (live) await move(metadata, staying ? path.join(swap, `replaced-${randomUUID()}`) : target);
      await move(previous, metadata);
    } else if (!live) await move(target, metadata);
  }
  if (!(await isDirectory(metadata))) throw new Error('The folder of this app is missing. Restore a backup of it, or uninstall it.');
  const version = (await isDirectory(previous)) ? 'new' : 'before';
  const settings = await readOwned(version === 'new' ? staged.env : path.join(staged.staging, 'app.env'), 1024 * 1024, 0o077).catch(absent);
  if (settings) {
    const info = await fs.lstat(env).catch(absent);
    await writePrivateFile(env, settings, { mode: info ? info.mode & 0o777 : 0o600, gid: info?.gid });
  }
  return version;
}

const backupNote = 'backup-before';
export async function noteUpdateBackup(staging: string, filename: string) {
  await writePrivateFile(path.join(staging, backupNote), filename);
}

export async function readBackupNote(staging: string) {
  return (await readOwned(path.join(staging, backupNote), 1024, 0o077).catch(absent))?.toString() ?? null;
}

/** Going back takes several steps, and a cut in between must go on with them instead of deciding again. */
export type GoingBack = {
  backup: string | null;
  wanted: 'running' | 'stopped';
  automatic?: boolean;
  snapshot?: string;
  phase: 'stopping' | 'restored' | 'starting' | 'resuming';
  live: { dev: number; ino: number } | null;
  /** The images from before the update, by service. */
  images: Record<string, string> | null;
  containers: { id: string; active: boolean; paused: boolean; restart: { Name: string; MaximumRetryCount?: number } }[];
};
const goingBackNote = 'going-back.json';
export const noteGoingBack = (staging: string, value: GoingBack) => writePrivateJson(path.join(staging, goingBackNote), value);
export async function readGoingBack(staging: string): Promise<GoingBack | null> {
  const bytes = await readOwned(path.join(staging, goingBackNote), 1024 * 1024, 0o077).catch(absent);
  return bytes ? JSON.parse(bytes.toString()) : null;
}
export async function forgetGoingBack(staging: string) {
  await fs.rm(path.join(staging, goingBackNote), { force: true });
  await syncDirectory(staging);
}

/** Only once no worker can continue it, and its files are in place or the app itself is removed.
 * The guard goes first: from then on nothing can take the leftovers for an update that still has to be decided. */
export async function discardStagedUpdate(directory: string, appUrn: string, metadata: string, requestId?: string) {
  if (!(await directorySafe(directory, false))) return;
  const ids = await stagedUpdateIds(directory, appUrn, requestId);
  if (requestId && !ids.length && (await updateGuard(directory, appUrn))) throw recovery();
  await fs.rm(updatePath(directory, appUrn), { force: true });
  await syncDirectory(directory);
  for (const id of ids) {
    const { staging, swap } = stagedPaths(directory, id, metadata);
    if (await directorySafe(swap, false)) {
      await fs.rm(swap, { recursive: true });
      await syncDirectory(path.dirname(metadata));
    }
    if (await directorySafe(staging, false)) await fs.rm(staging, { recursive: true });
  }
  await syncDirectory(directory);
}

export type PulledUpdateImages = { activationSha256: string; imageIds: Record<string, string> };
const validPulledImages = ({ activationSha256, imageIds }: PulledUpdateImages) =>
  SHA256.test(activationSha256) &&
  Object.keys(imageIds).length > 0 &&
  Object.keys(imageIds).length <= 256 &&
  Object.entries(imageIds).every(([name, image]) => service.test(name) && IMAGE_ID.test(image));
export type MetadataEntry = {
  name: string;
  directory: boolean;
  mode: number;
  uid: number;
  gid: number;
  sha256?: string;
  bytes?: number;
  symlink?: string;
};
export type MetadataState = { entries: MetadataEntry[]; envSha256: string | null; envMode: number | null; envGid: number | null };
const recovery = () => new Error('An update of this app is not finished, and all its files were kept. Open the app to choose how to go on.');
const updatePath = (directory: string, appUrn: string) => location(directory, appUrn).replace(/\.json$/, '.update.json');

function stagedPaths(directory: string, id: string, metadata?: string) {
  const staging = path.join(directory, `update-${id}`);
  const swap = metadata ? path.join(path.dirname(metadata), `.orbis-update-${id}`) : staging;
  const target = path.join(swap, 'target');
  return { staging, swap, target, compose: path.join(target, APP_GENERATED_COMPOSE_FILENAME), env: path.join(staging, 'target.env') };
}

const sameDirectory = (actual: Stats, expected: unknown) =>
  isRecord(expected) && actual.isDirectory() && !actual.isSymbolicLink() && actual.dev === expected.dev && actual.ino === expected.ino;
const directoryIdentity = ({ dev, ino }: Stats) => ({ dev, ino });

async function requireVacantUpdatePath(file: string) {
  try {
    await fs.lstat(file);
  } catch (error) {
    if (isMissing(error)) return;
    throw error;
  }
  throw recovery();
}

async function writePrivateJson(file: string, value: unknown) {
  const encoded = JSON.stringify(value);
  if (Buffer.byteLength(encoded) > 4 * 1024 * 1024) throw recovery();
  await writePrivateFile(file, encoded);
}

const readOwned = async (file: string, maximum: number, forbidden = 0) =>
  (await readPrivateFile(file, { maximum, forbidden, exact: true, fail: recovery })).bytes;

async function noSymlinkParents(directory: string) {
  if (!path.isAbsolute(directory) || path.normalize(directory) !== directory) throw recovery();
  for (let current = directory; ; current = path.dirname(current)) {
    const stat = await fs.lstat(current);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw recovery();
    if (path.dirname(current) === current) break;
  }
}

async function metadataState(metadata: string, env: string, copyTo?: string, options?: { omitGenerated: true }): Promise<MetadataState> {
  await noSymlinkParents(metadata);
  await noSymlinkParents(path.dirname(env));
  const entries: MetadataEntry[] = [];
  let total = 0;
  const visit = async (name: string) => {
    if (options?.omitGenerated && name === APP_GENERATED_COMPOSE_FILENAME) return;
    if (entries.length >= 4096 || Buffer.byteLength(name) > 512) throw recovery();
    const source = path.join(metadata, name);
    const stat = await fs.lstat(source);
    if (stat.uid !== process.geteuid?.() || (!stat.isSymbolicLink() && !stat.isDirectory() && !stat.isFile())) throw recovery();
    const entry: MetadataEntry = { name, directory: stat.isDirectory(), mode: stat.mode & 0o777, uid: stat.uid, gid: stat.gid };
    entries.push(entry);
    const destination = copyTo ? path.join(copyTo, 'metadata', name) : null;
    if (stat.isDirectory()) {
      if (destination) await fs.mkdir(destination, { mode: 0o700 });
      for (const child of (await fs.readdir(source)).sort()) await visit(name ? path.join(name, child) : child);
    } else if (stat.isSymbolicLink()) {
      const link = await fs.readlink(source);
      const after = await fs.lstat(source);
      if (
        !portablePackageLink(link) ||
        ['dev', 'ino', 'uid', 'gid', 'mode', 'mtimeMs', 'ctimeMs'].some((key) => Reflect.get(stat, key) !== Reflect.get(after, key))
      )
        throw recovery();
      entry.symlink = link;
      entry.bytes = Buffer.byteLength(link);
      entry.sha256 = sha256Hex(link);
      total += entry.bytes;
      if (total > 64 * 1024 * 1024) throw recovery();
      if (destination) await fs.symlink(link, destination);
    } else {
      const bytes = await readOwned(source, 8 * 1024 * 1024);
      total += bytes.length;
      if (total > 64 * 1024 * 1024) throw recovery();
      entry.sha256 = sha256Hex(bytes);
      entry.bytes = bytes.length;
      if (destination) await fs.writeFile(destination, bytes, { mode: 0o600, flag: 'wx' });
    }
  };
  await visit('');
  assertPackageLinks(entries);
  let envBytes: Buffer | null;
  let envMode: number | null = null;
  let envGid: number | null = null;
  try {
    envBytes = await readOwned(env, 1024 * 1024);
    const stat = await fs.lstat(env);
    envMode = stat.mode & 0o777;
    envGid = stat.gid;
  } catch (error) {
    if (!isMissing(error)) throw error;
    envBytes = null;
  }
  if (copyTo && envBytes !== null) await fs.writeFile(path.join(copyTo, 'app.env'), envBytes, { mode: 0o600, flag: 'wx' });
  return { entries, envSha256: envBytes === null ? null : sha256Hex(envBytes), envMode, envGid };
}

export type AppImageUpdateGuard =
  | { version: 1; appUrn: string; id: string; phase: string }
  | { version: 2; appUrn: string; id: string; phase: string; requestId: string; revision: number; journalSha256: string };

async function updateGuard(directory: string, appUrn: string): Promise<AppImageUpdateGuard | null> {
  if (!(await directorySafe(directory, false))) return null;
  try {
    const guard: unknown = JSON.parse((await readOwned(updatePath(directory, appUrn), 4 * 1024 * 1024, 0o077)).toString());
    if (
      !isRecord(guard) ||
      !keys(
        guard,
        guard.version === 2 ? ['version', 'appUrn', 'id', 'phase', 'requestId', 'revision', 'journalSha256'] : ['version', 'appUrn', 'id', 'phase'],
      ) ||
      (guard.version !== 1 && guard.version !== 2) ||
      guard.appUrn !== appUrn ||
      typeof guard.id !== 'string' ||
      !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(guard.id) ||
      ![
        'staged',
        'target-ready',
        'switching',
        'prepared',
        'activation-attempted',
        'committing',
        ...(guard.version === 2 ? ['rolling-back', 'rolled-back', 'commit-verified'] : []),
      ].includes(String(guard.phase)) ||
      (guard.version === 2 &&
        (typeof guard.requestId !== 'string' ||
          !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(guard.requestId) ||
          !Number.isSafeInteger(guard.revision) ||
          Number(guard.revision) < 0 ||
          typeof guard.journalSha256 !== 'string' ||
          !SHA256.test(guard.journalSha256)))
    )
      throw recovery();
    return guard as AppImageUpdateGuard;
  } catch (error) {
    if (isMissing(error)) return null;
    throw error;
  }
}

export async function requireAppImagePinUpdate(directory: string, appUrn: string, transactionId?: string) {
  const guard = await updateGuard(directory, appUrn);
  if (guard ? guard.id !== transactionId : transactionId !== undefined) throw recovery();
  return guard;
}

async function readUpdateJournal(staging: string, guard: AppImageUpdateGuard) {
  const file = path.join(staging, 'journal.json');
  const bytes = await readOwned(file, 4 * 1024 * 1024, 0o077);
  if (guard.version === 2 && sha256Hex(bytes) !== guard.journalSha256) throw recovery();
  const value: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  if (guard.version === 2 && (!isRecord(value) || value.version !== 2 || value.requestId !== guard.requestId || value.revision !== guard.revision))
    throw recovery();
  return value;
}

/** Internal file primitives shared with request-bound staged updates; no execution or recovery authority. */
export const appUpdateStorage = {
  directorySafe,
  stagedPaths,
  sameDirectory,
  directoryIdentity,
  updatePath,
  updateGuard,
  requireVacantUpdatePath,
  syncDirectory,
  writePrivateJson,
  readOwned,
  noSymlinkParents,
  metadataState,
  validPulledImages,
};

export async function readStagedAppUpdate(directory: string, appUrn: string, id: string) {
  const guard = await requireAppImagePinUpdate(directory, appUrn, id);
  if (guard?.phase !== 'target-ready') throw recovery();
  let paths = stagedPaths(directory, id);
  if (!(await directorySafe(paths.staging, false))) throw recovery();
  const journal = await readUpdateJournal(paths.staging, guard);
  if (!isRecord(journal) || journal.id !== id || journal.appUrn !== appUrn || journal.phase !== guard.phase || !journal.prepared) throw recovery();
  if (guard.version === 2 && journal.swapIdentity !== undefined) {
    if (typeof journal.metadata !== 'string' || !path.isAbsolute(journal.metadata) || path.normalize(journal.metadata) !== journal.metadata)
      throw recovery();
    paths = stagedPaths(directory, id, journal.metadata);
    if (
      !(await directorySafe(paths.swap, false)) ||
      !sameDirectory(await fs.lstat(path.dirname(journal.metadata)), journal.metadataParent) ||
      !sameDirectory(await fs.lstat(paths.swap), journal.swapIdentity)
    )
      throw recovery();
  }
  if (
    !sameDirectory(await fs.lstat(paths.target), journal.targetIdentity) ||
    JSON.stringify(await metadataState(paths.target, paths.env)) !== JSON.stringify(journal.prepared)
  )
    throw recovery();
  return paths;
}

export async function requireStagedAppUpdateActivation(directory: string, appUrn: string, id: string, binding: PulledUpdateImages) {
  const guard = await requireAppImagePinUpdate(directory, appUrn, id);
  if (guard?.phase !== 'activation-attempted') throw recovery();
  const { staging } = stagedPaths(directory, id);
  if (!(await directorySafe(staging, false))) throw recovery();
  const journal = await readUpdateJournal(staging, guard);
  if (
    !isRecord(journal) ||
    journal.id !== id ||
    journal.appUrn !== appUrn ||
    journal.phase !== guard.phase ||
    JSON.stringify(journal.pulledImages) !== JSON.stringify(binding)
  )
    throw recovery();
}

export const STAGED_UPDATE_DEFAULT_PLATFORM = 'x-orbis-update-default-platform';

export async function withOverrideSnapshot<T>(
  snapshot: string,
  inputs: { compose: string | null; env: string | null },
  fail: () => Error,
  use: (paths: { compose?: string; env?: string; platform: string }) => Promise<T>,
) {
  if (Buffer.byteLength(inputs.compose ?? '') > 2 * 1024 * 1024 || Buffer.byteLength(inputs.env ?? '') > 1024 * 1024) throw fail();
  await fs.mkdir(snapshot, { mode: 0o700 });
  const owned = directoryIdentity(await fs.lstat(snapshot));
  const removeSnapshot = async () => {
    if (!sameDirectory(await fs.lstat(snapshot), owned)) throw fail();
    await fs.rm(snapshot, { recursive: true });
  };
  let result: T;
  try {
    const save = async (name: string, content: string) => {
      const file = path.join(snapshot, name);
      await fs.writeFile(file, content, { flag: 'wx', mode: 0o600 });
      return file;
    };
    result = await use({
      compose: inputs.compose ? await save('compose.yml', inputs.compose) : undefined,
      env: inputs.env ? await save('app.env', inputs.env) : undefined,
      platform: await save('platform.yml', `${STAGED_UPDATE_DEFAULT_PLATFORM}: "\${DOCKER_DEFAULT_PLATFORM:-}"\n`),
    });
  } catch (error) {
    await removeSnapshot().catch(() => undefined);
    throw error;
  }
  await removeSnapshot();
  return result;
}

export async function withStagedUpdateOverrides<T>(
  directory: string,
  appUrn: string,
  id: string,
  inputs: { compose: string | null; env: string | null },
  use: (paths: { compose?: string; env?: string; platform: string }) => Promise<T>,
) {
  const { staging } = await readStagedAppUpdate(directory, appUrn, id);
  return withOverrideSnapshot(path.join(staging, 'user-overrides'), inputs, recovery, use);
}
