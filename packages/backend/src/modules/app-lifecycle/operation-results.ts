import { absent, readPrivateFile } from '@/common/read-private-file';
import { constants } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { AppUrn } from '@runtipi/common/types';
import { appUpdateStorage as files } from '../docker/app-image-pins';

type Kind<T> = { folder: string; verify: (value: unknown) => T; failure: () => Error };

/** Private intent of one request. It never establishes completion without the exact current SQL receipt. */
export function operationResults<T extends { appUrn: string; requestId: string }>({ folder, verify, failure }: Kind<T>) {
  function location(dataDir: string, requestId: string) {
    if (
      !path.isAbsolute(dataDir) ||
      path.resolve(dataDir) !== dataDir ||
      !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(requestId)
    )
      throw failure();
    return path.join(dataDir, folder, `${requestId}.json`);
  }

  async function read(dataDir: string, appUrn: AppUrn, requestId: string) {
    const name = location(dataDir, requestId);
    await files.noSymlinkParents(dataDir);
    const root = path.dirname(path.dirname(name));
    if (!(await files.directorySafe(root, false)) || !(await files.directorySafe(path.dirname(name), false))) return;
    const parent = await fs.open(path.dirname(name), constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try {
      const info = await parent.stat();
      const selected = process.platform === 'linux' ? `/proc/self/fd/${parent.fd}/${path.basename(name)}` : name;
      const file = await readPrivateFile(selected, { maximum: 64 * 1024, exact: true, fail: failure }).catch(absent);
      if (!file) return;
      const named = await fs.lstat(name, { bigint: true });
      const directory = await fs.lstat(path.dirname(name));
      if (named.dev !== file.info.dev || named.ino !== file.info.ino || !files.sameDirectory(directory, files.directoryIdentity(info)))
        throw failure();
      await files.noSymlinkParents(root);
      const body = file.bytes;
      const result = verify(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body)));
      if (result.appUrn !== appUrn || result.requestId !== requestId || !body.equals(Buffer.from(JSON.stringify(result)))) throw failure();
      return result;
    } finally {
      await parent.close();
    }
  }

  async function retain(dataDir: string, raw: T) {
    const result = verify(raw);
    const name = location(dataDir, result.requestId);
    const root = path.dirname(path.dirname(name));
    await files.noSymlinkParents(dataDir);
    await files.directorySafe(root, true);
    await files.directorySafe(path.dirname(name), true);
    const parent = await fs.open(path.dirname(name), constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try {
      const info = await parent.stat();
      const selected = process.platform === 'linux' ? `/proc/self/fd/${parent.fd}/${path.basename(name)}` : name;
      let file: Awaited<ReturnType<typeof fs.open>>;
      try {
        file = await fs.open(selected, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        if (JSON.stringify(await read(dataDir, result.appUrn as AppUrn, result.requestId)) !== JSON.stringify(result)) throw failure();
        return;
      }
      try {
        await file.writeFile(JSON.stringify(result));
        await file.sync();
      } finally {
        await file.close();
      }
      await parent.sync();
      await files.syncDirectory(root);
      if (
        !files.sameDirectory(await fs.lstat(path.dirname(name)), files.directoryIdentity(info)) ||
        JSON.stringify(await read(dataDir, result.appUrn as AppUrn, result.requestId)) !== JSON.stringify(result)
      )
        throw failure();
    } finally {
      await parent.close();
    }
  }

  return { read, retain };
}
