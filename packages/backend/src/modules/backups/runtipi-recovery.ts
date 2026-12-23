import { sha256Hex } from '@/common/values';
import { absent } from '@/common/read-private-file';
import { syncDirectory } from '@/common/sync-directory';
import fs from 'node:fs';
import path from 'node:path';
import { type } from 'arktype';
import { assertNoRestoreMounts } from './restore-mounts';

const directorySchema = type({ destination: 'string', staged: 'string', original: 'string', destinationExisted: 'boolean' });
export const runtipiRecoverySchema = type({
  id: 'number.integer > 0',
  urn: 'string',
  restore: type({ phase: "'prepared' | 'recovered' | 'committed'", directories: directorySchema.array().exactlyLength(3) }).or('null'),
  migration: type({ backupFilename: 'string', migrationIds: 'string[]' }).or('null'),
});
type Record = typeof runtipiRecoverySchema.infer;
/** What Runtipi 4.13 had not finished with an app when Orbis took over. */
export type RuntipiRecovery = Record & { unreadable?: true };
type Directory = typeof directorySchema.infer;

/** The Compose project in which Runtipi ran the migrations of an app. */
export const getMigrationProjectName = (appUrn: string) => `runtipi-migration-${sha256Hex(appUrn).slice(0, 16)}`;

const exists = async (file: string) => {
  const found = await fs.promises.lstat(file).catch(absent);
  if (found && !found.isDirectory()) throw new Error(`${file} is not a regular directory. Nothing was changed.`);
  if (found) await assertNoRestoreMounts(file);
  return Boolean(found);
};

async function requireOwnPaths(directories: Directory[], destinations: string[]) {
  if (new Set(directories.map(({ destination }) => destination)).size !== destinations.length)
    throw new Error('The unfinished Runtipi restore names other directories. Nothing was changed.');
  for (const { destination, staged, original } of directories) {
    const parent = path.dirname(destination);
    const prefix = path.join(parent, `.${path.basename(destination)}.restore-`);
    if (!destinations.includes(destination) || !staged.startsWith(prefix) || !/^[A-Za-z0-9]{6}$/.test(staged.slice(prefix.length)))
      throw new Error('The unfinished Runtipi restore names other directories. Nothing was changed.');
    if (original !== `${staged}.previous` || (await fs.promises.realpath(parent)) !== parent)
      throw new Error('The unfinished Runtipi restore names other directories. Nothing was changed.');
  }
}

/** Puts back what a restore moved away before it could finish. Repeating it changes nothing. */
export async function undoRuntipiRestore({ directories }: NonNullable<Record['restore']>, destinations: string[]) {
  await requireOwnPaths(directories, destinations);
  const found = await Promise.all(
    directories.map(async (directory) => ({
      ...directory,
      hasStaged: await exists(directory.staged),
      hasOriginal: await exists(directory.original),
      hasDestination: await exists(directory.destination),
    })),
  );
  // No interruption leaves an app without its directory and without the original, or an original of nothing.
  const unclear = found.filter(({ destinationExisted, hasStaged, hasOriginal, hasDestination }) =>
    hasOriginal ? !destinationExisted || (hasStaged && hasDestination) : destinationExisted && !hasDestination,
  );
  if (unclear.length) {
    const copies = unclear.flatMap(({ destination, staged, original }) => [destination, staged, original]).join(', ');
    throw new Error(
      `Runtipi did not finish a restore, and it is unclear which copy is the right one. Nothing was changed. Restore a backup of the app or uninstall it. Look at: ${copies}`,
    );
  }
  for (const { destination, staged, original, destinationExisted, hasStaged, hasOriginal, hasDestination } of found.reverse()) {
    if (hasDestination && !hasStaged && (hasOriginal || !destinationExisted)) await fs.promises.rename(destination, staged);
    if (hasOriginal) await fs.promises.rename(original, destination);
  }
  for (const { destination, destinationExisted } of directories) {
    if (destinationExisted && !(await exists(destination))) throw new Error(`${destination} could not be put back.`);
    await syncDirectory(path.dirname(destination));
  }
}

/** Every directory that is removed must have been replaced by the one that the app uses. */
export async function removeRuntipiLeftovers({ phase, directories }: NonNullable<Record['restore']>, destinations: string[]) {
  await requireOwnPaths(directories, destinations);
  for (const { destination, staged, original, destinationExisted } of directories) {
    const leftover = phase === 'committed' ? original : staged;
    if (!(await exists(leftover))) continue;
    if ((phase === 'committed' || destinationExisted) && !(await exists(destination)))
      throw new Error(`${destination} is missing. ${leftover} was kept.`);
    await fs.promises.rm(leftover, { recursive: true });
  }
}
