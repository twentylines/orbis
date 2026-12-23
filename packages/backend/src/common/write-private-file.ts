import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { syncDirectory } from './sync-directory';

type Access = { mode?: number; gid?: number };
type Options = Access & {
  /** Refuse to replace a file that is already there. */
  exclusive?: boolean;
  /** Runs once the new contents are complete. If it throws, the previous file stays. */
  check?: () => Promise<unknown>;
  /** Called once the new file has its name, before that is certain to survive a power loss. */
  renamed?: () => void;
};

/** Creates a new file, by default readable by its owner only. Its name survives a power loss once the directory is synced as well. */
export async function createPrivateFile(file: string, contents: string | Uint8Array, { mode, gid }: Access = {}) {
  const handle = await fs.open(file, 'wx', mode ?? 0o600);
  try {
    await handle.writeFile(contents);
    if (mode !== undefined) await handle.chmod(mode);
    if (gid !== undefined) await handle.chown(process.geteuid?.() ?? -1, gid);
    await handle.sync();
  } finally {
    await handle.close();
  }
}

/** Replaces a file as a whole and returns once the change survives a power loss. */
export async function writePrivateFile(file: string, contents: string | Uint8Array, { exclusive, check, renamed, ...access }: Options = {}) {
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    await createPrivateFile(temporary, contents, access);
    await check?.();
    await (exclusive ? fs.link(temporary, file) : fs.rename(temporary, file));
    renamed?.();
    await syncDirectory(path.dirname(file));
  } finally {
    await fs.rm(temporary, { force: true });
  }
}

/** Creating a directory or link that is already there is fine. The caller checks what it found. */
export const allowExisting = (error: unknown) => {
  if ((error as NodeJS.ErrnoException | null)?.code !== 'EEXIST') throw error;
};
