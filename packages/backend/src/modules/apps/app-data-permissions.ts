import fs from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import { isRecord } from '@/common/values';

/** Databases such as PostgreSQL only use a folder that belongs to the user their container runs as. */
export function containerOwner(user: unknown) {
  const [, uid, gid] = /^(\d{1,9})(?::(\d{1,9}))?$/.exec(String(user ?? '')) ?? [];
  return Number(uid) > 0 ? { uid: Number(uid), gid: Number(gid ?? 0) } : undefined;
}

/** Creates a folder in the data of an app without following a link that the app may have placed there. */
export async function createDataFolder(root: string, relative: string) {
  let directory = root;
  for (const part of relative.split('/').filter(Boolean)) {
    if (part === '..') throw new Error('App data must stay in the folder of the app.');
    directory = path.join(directory, part);
    const created = await fs.mkdir(directory).then(
      () => true,
      (error: NodeJS.ErrnoException) => {
        if (error.code !== 'EEXIST') throw error;
        return false;
      },
    );
    if (created) await fs.chmod(directory, 0o777);
    else if (!(await fs.lstat(directory)).isDirectory()) throw new Error(`${directory} is not a normal folder. Replace it with one, then try again.`);
  }
  return directory;
}

const appDataMount = /^\$\{APP_DATA_DIR\}\/([^:$]+):[^:]+(?::(.*))?$/;

/** Docker would create a missing folder for root only. Folders that already belong to a user stay as they are. */
export async function prepareAppDataOwners(root: string, services: Record<string, unknown>) {
  for (const service of Object.values(services)) {
    if (!isRecord(service) || !Array.isArray(service.volumes)) continue;
    const owner = containerOwner(service.user);
    if (!owner) continue;
    for (const mount of service.volumes) {
      const [, relative, options = ''] = appDataMount.exec(String(mount)) ?? [];
      if (!relative || options.split(',').includes('ro')) continue;
      const target = path.join(root, relative);
      const existing = await fs.lstat(target).catch(() => undefined);
      if (existing && (!existing.isDirectory() || existing.uid !== process.geteuid?.())) continue;
      await createDataFolder(root, relative);
      await fs.lchown(target, owner.uid, owner.gid);
    }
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
