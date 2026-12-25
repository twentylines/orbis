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
type Folder = { handle: fs.FileHandle; at: (name: string) => string; created: boolean };

/** Walks to a folder below `root` through open folders, so no link can lead it elsewhere. Creates missing ones only when asked. */
async function withFolder<T>(root: string, relative: string, create: Undo | undefined, use: (folder: Folder) => Promise<T>) {
  let shown = root;
  let created = false;
  let handle = await fs.open(root, constants.O_RDONLY | constants.O_DIRECTORY);
  const at = (name: string) => path.join(process.platform === 'linux' ? `/proc/self/fd/${handle.fd}` : shown, name);
  try {
    for (const part of relative.split('/').filter(Boolean)) {
      if (part === '..') throw new Error('App data must stay in the folder of the app.');
      const parent = path.relative(root, shown);
      created =
        create !== undefined &&
        (await fs.mkdir(at(part)).then(
          () => true,
          (error: NodeJS.ErrnoException) => {
            if (error.code !== 'EEXIST') throw error;
            return false;
          },
        ));
      if (created) create?.push(() => withFolder(root, parent, undefined, (folder) => fs.rmdir(folder.at(part))));
      const next = await fs
        .open(at(part), constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
        .catch((error: NodeJS.ErrnoException) => {
          if (!['ELOOP', 'ENOTDIR'].includes(error.code ?? '')) throw error;
          throw new Error(`${path.join(shown, part)} is not a normal folder. Replace it with one, then try again.`);
        });
      await handle.close();
      handle = next;
      shown = path.join(shown, part);
      if (created) await handle.chmod(0o777);
    }
    return await use({ handle, at, created });
  } finally {
    await handle.close();
  }
}

/** Creates a folder that every app may write to. One that is already there keeps its rights. */
export const createOpenFolder = (root: string, relative: string) => withFolder(root, relative, [], async () => undefined);

function writableFolders(service: unknown, base: string) {
  if (!isRecord(service) || !Array.isArray(service.volumes)) return [];
  return service.volumes.flatMap((mount) => {
    const [from = '', , options = ''] = String(mount).split(':');
    const relative = from.startsWith(`${base}/`) ? from.slice(base.length + 1) : '';
    return relative && !relative.includes('$') && !options.split(',').includes('ro') ? [relative] : [];
  });
}
const servicesOf = (compose: unknown) => (isRecord(compose) && isRecord(compose.services) ? Object.values(compose.services) : []);

/** Creates the folders below `media` that an app writes to. Docker would create them for root only. */
export async function prepareSharedFolders(media: string, compose: unknown, report: Report) {
  for (const service of servicesOf(compose))
    for (const relative of writableFolders(service, '${ROOT_FOLDER_HOST}/media')) await createOpenFolder(media, relative).catch(report);
}

/** Gives new and empty folders to the user their container runs as. A folder that holds anything stays as it is. */
export async function prepareAppDataOwners(root: string, compose: unknown, report: Report, undo: Undo = []) {
  for (const service of servicesOf(compose)) {
    const owner = containerOwner(isRecord(service) ? service.user : undefined);
    if (!owner) continue;
    for (const relative of writableFolders(service, '${APP_DATA_DIR}'))
      await withFolder(root, relative, undo, async ({ handle, at, created }) => {
        const { uid, gid } = await handle.stat();
        if (uid !== process.geteuid?.() || (!created && (await fs.readdir(at('.'))).length)) return;
        await handle.chown(owner.uid, owner.gid);
        if (!created) undo.push(() => withFolder(root, relative, undefined, (folder) => folder.handle.chown(uid, gid)));
      }).catch(report);
  }
}

/** A new version can bring files that the data of the app does not have yet. Existing ones may hold changes of the user. */
export async function addPackagedFiles(source: string, root: string, folder: string, undo: Undo) {
  for (const entry of (await fs.readdir(path.join(source, folder), { withFileTypes: true }).catch(absent)) ?? []) {
    if (entry.isDirectory()) await addPackagedFiles(source, root, path.join(folder, entry.name), undo);
    if (!entry.isFile()) continue;
    const bytes = await fs.readFile(path.join(source, folder, entry.name));
    await withFolder(root, folder, undo, async ({ at }) => {
      const file = await fs.open(at(entry.name), 'wx', 0o600).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'EEXIST') throw error;
      });
      if (!file) return;
      undo.push(() => withFolder(root, folder, undefined, (parent) => fs.unlink(parent.at(entry.name))));
      try {
        await file.writeFile(bytes);
        await file.chmod(0o777);
      } finally {
        await file.close();
      }
    });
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
