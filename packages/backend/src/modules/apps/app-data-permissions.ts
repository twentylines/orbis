import fs from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import { absent } from '@/common/read-private-file';
import { isRecord } from '@/common/values';

/** Databases such as PostgreSQL only use a folder that belongs to the user their container runs as. */
export function containerOwner(user: unknown) {
  const [, uid, gid] = /^(\d{1,9})(?::(\d{1,9}))?$/.exec(String(user ?? '')) ?? [];
  return Number(uid) > 0 ? { uid: Number(uid), gid: Number(gid ?? 0) } : undefined;
}

type Undo = (() => Promise<unknown>)[];
type Report = (error: Error) => void;
const inside = (handle: fs.FileHandle, directory: string) => (process.platform === 'linux' ? `/proc/self/fd/${handle.fd}` : directory);

/** Docker creates missing folders for root only. A folder that has files, and that its container can use, stays as it is. */
async function giveFolder(handle: fs.FileHandle, directory: string, created: boolean, owner: { uid: number; gid: number }, undo: Undo) {
  const { uid, gid, mode } = await handle.stat();
  if (uid !== process.geteuid?.()) return;
  const usable = (mode & 0o003) === 0o003 || (gid === owner.gid && (mode & 0o030) === 0o030);
  if (!created && usable && (await fs.readdir(inside(handle, directory))).length) return;
  await handle.chown(owner.uid, created ? owner.gid : gid);
  if (!created) undo.push(() => fs.lchown(directory, uid, gid));
}

/** Creates a folder below `root` without following a link that an app may have placed there. Existing folders keep their rights. */
async function createFolder(root: string, relative: string, undo: Undo = [], owner?: ReturnType<typeof containerOwner>) {
  let directory = root;
  let created = false;
  let handle = await fs.open(root, constants.O_RDONLY | constants.O_DIRECTORY);
  try {
    for (const part of relative.split('/').filter(Boolean)) {
      if (part === '..') throw new Error('App data must stay in the folder of the app.');
      const child = path.join(inside(handle, directory), part);
      const shown = path.join(directory, part);
      directory = shown;
      created = await fs.mkdir(child).then(
        () => true,
        (error: NodeJS.ErrnoException) => {
          if (error.code !== 'EEXIST') throw error;
          return false;
        },
      );
      if (created) undo.push(() => fs.rmdir(shown));
      const next = await fs.open(child, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW).catch((error: NodeJS.ErrnoException) => {
        if (!['ELOOP', 'ENOTDIR'].includes(error.code ?? '')) throw error;
        throw new Error(`${shown} is not a normal folder. Replace it with one, then try again.`);
      });
      const parent = handle;
      handle = next;
      await parent.close();
      if (created) await handle.chmod(0o777);
    }
    if (owner) await giveFolder(handle, directory, created, owner, undo);
  } finally {
    await handle.close();
  }
}

const stages = ['watch', 'complete', 'incomplete'];
export const MEDIA_FOLDERS = {
  torrents: stages,
  usenet: stages,
  downloads: stages,
  data: ['books', 'comics', 'movies', 'music', 'tv', 'podcasts', 'images', 'roms'],
};

/**
 * Orbis makes its media folders as root, so apps without root rights could only read them.
 * Opens the ones that still have exactly these rights. Links, files and folders that somebody arranged differently stay as they are.
 */
export async function openMediaFolders(media: string, report: Report) {
  const open = async (directory: string, shown: string, names: string[], from: number, to: number) => {
    const top = shown === media;
    const linked = top && (await fs.lstat(media)).isSymbolicLink();
    const flags = constants.O_RDONLY | constants.O_DIRECTORY | (top ? 0 : constants.O_NOFOLLOW);
    const handle = await fs.open(directory, flags).catch((error: NodeJS.ErrnoException) => {
      if (['ENOENT', 'ELOOP', 'ENOTDIR'].includes(error.code ?? '')) return undefined;
      throw error;
    });
    try {
      if (!handle) return;
      const { uid, mode } = await handle.stat();
      if (!linked && uid === process.geteuid?.() && (mode & 0o7777) === from) await handle.chmod(to);
      for (const name of names) {
        const below = top ? MEDIA_FOLDERS[name as keyof typeof MEDIA_FOLDERS] : [];
        await open(path.join(inside(handle, directory), name), path.join(shown, name), below, 0o755, 0o777).catch(report);
      }
    } finally {
      await handle?.close();
    }
  };
  await open(media, media, Object.keys(MEDIA_FOLDERS), 0o700, 0o755).catch(report);
}

function writableFolders(service: unknown, base: string) {
  if (!isRecord(service) || !Array.isArray(service.volumes)) return [];
  return service.volumes.flatMap((mount) => {
    const [from = '', , options = ''] = String(mount).split(':');
    const relative = from.startsWith(`${base}/`) ? from.slice(base.length + 1) : '';
    return relative && !relative.includes('$') && !options.split(',').includes('ro') ? [relative] : [];
  });
}
const servicesOf = (compose: unknown) => (isRecord(compose) && isRecord(compose.services) ? Object.values(compose.services) : []);

/** Creates the folders below `media` that an app writes to, as Docker would create them for root only. */
export async function prepareSharedFolders(media: string, compose: unknown, report: Report) {
  for (const service of servicesOf(compose))
    for (const relative of writableFolders(service, '${ROOT_FOLDER_HOST}/media')) await createFolder(media, relative).catch(report);
}

export async function prepareAppDataOwners(root: string, compose: unknown, report: Report, undo?: Undo) {
  for (const service of servicesOf(compose)) {
    const owner = containerOwner(isRecord(service) ? service.user : undefined);
    if (!owner) continue;
    for (const relative of writableFolders(service, '${APP_DATA_DIR}')) await createFolder(root, relative, undo, owner).catch(report);
  }
}

/** A new version can bring files that the data of the app does not have yet. Existing ones may hold changes of the user. */
export async function addPackagedFiles(source: string, root: string, folder: string, undo: Undo) {
  for (const entry of (await fs.readdir(path.join(source, folder), { withFileTypes: true }).catch(absent)) ?? []) {
    const name = path.join(folder, entry.name);
    if (entry.isDirectory()) await addPackagedFiles(source, root, name, undo);
    if (!entry.isFile()) continue;
    await createFolder(root, folder, undo);
    const target = path.join(root, name);
    if (await fs.lstat(target).catch(absent)) continue;
    await fs.copyFile(path.join(source, name), target, constants.COPYFILE_EXCL);
    undo.push(() => fs.unlink(target));
    await fs.chmod(target, 0o777);
  }
}

/** Do not follow app-controlled links or open devices while preparing seeded data. */
export async function makeAppDataWritable(root: string): Promise<void> {
  const visit = async (entryPath: string, rootEntry = false): Promise<void> => {
    let handle: fs.FileHandle;
    try {
      handle = await fs.open(entryPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (!rootEntry && ['ENOENT', 'ELOOP', 'ENXIO'].includes(code ?? '')) return;
      throw error;
    }
    try {
      const info = await handle.stat();
      if (rootEntry && !info.isDirectory()) throw new Error('App data must be a directory.');
      if (!info.isFile() && !info.isDirectory()) return;
      if (info.isFile() && info.nlink !== 1) return;
      // The generated interpolation file contains app credentials, not seeded data.
      if (info.isFile() && entryPath === path.join(root, 'app.env')) return;
      await handle.chmod(info.mode | 0o777);
      if (!info.isDirectory()) return;
      // Linux walks through the open directory, so replacing its pathname cannot
      // redirect subsequent chmod calls. Other platforms recheck the same inode.
      const directoryPath = process.platform === 'linux' ? `/proc/self/fd/${handle.fd}` : entryPath;
      if (process.platform !== 'linux') {
        const current = await fs.lstat(entryPath);
        if (!current.isDirectory() || current.dev !== info.dev || current.ino !== info.ino) throw new Error('App data changed during preparation.');
      }
      for (const name of await fs.readdir(directoryPath)) {
        if (rootEntry && name === 'app.env') continue;
        await visit(path.join(directoryPath, name));
      }
    } finally {
      await handle.close();
    }
  };
  await visit(root, true);
}
