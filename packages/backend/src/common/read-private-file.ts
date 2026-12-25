import type { BigIntStats } from 'node:fs';
import fs, { constants } from 'node:fs/promises';
import path from 'node:path';
import { syncDirectory } from './sync-directory';

type Limits = {
  maximum: number;
  /** Permission bits that must not be set. */
  forbidden?: number;
  /** Whether another account may own the file. */
  foreign?: boolean;
  /** Whether the name must still lead to the very same file afterwards. Otherwise another writer may replace the file as a whole. */
  exact?: boolean;
  /** Makes the error. For a link it receives the original one. */
  fail?: (link?: Error) => Error;
};

const unsafe = () => new Error('This private file is unsafe or changed while it was read.');

/** A new file gets its name through a link. A cut right after that leaves the temporary name as well, which nothing else would ever remove. */
async function dropTemporaryName(file: string, { dev, ino }: BigIntStats) {
  const directory = path.dirname(file);
  const prefix = `${path.basename(file)}.`;
  for (const name of await fs.readdir(directory)) {
    if (!name.startsWith(prefix) || !/^[a-f0-9-]{36}\.tmp$/.test(name.slice(prefix.length))) continue;
    const temporary = path.join(directory, name);
    const found = await fs.lstat(temporary, { bigint: true }).catch(absent);
    if (found?.dev !== dev || found.ino !== ino) continue;
    await fs.rm(temporary, { force: true });
    await syncDirectory(directory);
  }
}

/** Reads a whole file through one descriptor. Refuses links, shared files, foreign owners, oversized files and files that change meanwhile. */
export async function readPrivateFile(
  file: string,
  { maximum, forbidden = 0o077, foreign = false, exact = false, fail = unsafe }: Limits,
): Promise<{ bytes: Buffer; info: BigIntStats }> {
  const handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch((error: NodeJS.ErrnoException) => {
    throw error.code === 'ELOOP' ? fail(error) : error;
  });
  try {
    let info = await handle.stat({ bigint: true });
    if (info.isFile() && info.nlink === 2n) {
      await dropTemporaryName(file, info);
      info = await handle.stat({ bigint: true });
    }
    const owner = process.geteuid?.();
    if (
      !info.isFile() ||
      info.nlink > 1n ||
      info.mode & BigInt(forbidden) ||
      info.size > BigInt(maximum) ||
      (!foreign && owner !== undefined && info.uid !== BigInt(owner))
    )
      throw fail();
    const buffer = Buffer.alloc(Number(info.size) + 1);
    let length = 0;
    for (;;) {
      const { bytesRead } = await handle.read(buffer, length, buffer.length - length, null);
      length += bytesRead;
      if (!bytesRead || length === buffer.length) break;
    }
    const after = await handle.stat({ bigint: true });
    if (BigInt(length) !== info.size || after.size !== info.size || after.mtimeNs !== info.mtimeNs) throw fail();
    if (after.ctimeNs !== info.ctimeNs && (exact || after.nlink)) throw fail();
    if (exact) {
      const named = await fs.lstat(file, { bigint: true });
      if (named.dev !== info.dev || named.ino !== info.ino || named.ctimeNs !== info.ctimeNs) throw fail();
    }
    return { bytes: buffer.subarray(0, length), info };
  } finally {
    await handle.close();
  }
}

export const isMissing = (error: unknown) => (error as NodeJS.ErrnoException | null)?.code === 'ENOENT';

/** Whether the name is taken, even by a link that leads nowhere. */
export const exists = async (file: string) => (await fs.lstat(file).catch(absent)) !== null;

export const absent = (error: unknown) => {
  if (!isMissing(error)) throw error;
  return null;
};

/** Whether a directory, looked at without following links, belongs to this account and admits nobody else. */
export const isPrivateDirectory = (info: { isDirectory(): boolean; mode: number; uid: number }) =>
  info.isDirectory() && !(info.mode & 0o077) && (!process.geteuid || info.uid === process.geteuid());

/** Looks a private directory up by its one true name: absolute, normalized and without links on the way. */
export async function requirePrivateDirectory(directory: string, fail = unsafe) {
  if (!path.isAbsolute(directory) || path.resolve(directory) !== directory) throw fail();
  const info = await fs.lstat(directory);
  if (!isPrivateDirectory(info) || (await fs.realpath(directory)) !== directory) throw fail();
  return info;
}
