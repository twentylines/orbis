import { randomUUID } from 'node:crypto';
import fs, { constants, type FileHandle } from 'node:fs/promises';
import { absent } from '@/common/read-private-file';
import { extractAppUrn, validateAppUrn } from '@/common/helpers/app-helpers';
import { ToolError } from '../agent-access/agent-input';
import { safeName, segments, unsafePath } from './assistant-safe-path';
import type { Row } from './assistant-archive';

const flags = constants.O_NOFOLLOW | constants.O_NONBLOCK | constants.O_RDONLY;
const nameOf = (handle: FileHandle) => `/proc/self/fd/${handle.fd}`;
const mount = async (handle: FileHandle) => (await fs.readFile(`/proc/self/fdinfo/${handle.fd}`, 'utf8')).match(/^mnt_id:\s*(\d+)/m)?.[1];

async function under(parent: FileHandle, name: string, folder = false) {
  const child = await fs.open(`${nameOf(parent)}/${name}`, flags | (folder ? constants.O_DIRECTORY : 0)).catch((error) => {
    absent(error);
    throw new ToolError(`${name} does not exist.`);
  });
  try {
    const id = await mount(parent);
    const info = await child.stat();
    if (!id || (await mount(child)) !== id || !(info.isDirectory() || (info.isFile() && info.nlink === 1))) throw unsafePath();
    return child;
  } catch (error) {
    await child.close();
    throw error;
  }
}

export class AppDisk {
  constructor(
    private readonly root: string,
    private readonly app: string,
    private readonly signal: AbortSignal,
  ) {}
  private async open(path: string) {
    const { appStoreId, appName } = extractAppUrn(validateAppUrn(this.app));
    const parts = [appStoreId, appName, ...segments(path)];
    let current = await fs.open(this.root, flags | constants.O_DIRECTORY);
    try {
      for (const [i, name] of parts.entries()) {
        this.signal.throwIfAborted();
        const child = await under(current, name, i < parts.length - 1);
        await current.close();
        current = child;
      }
      return current;
    } catch (error) {
      await current.close();
      throw error;
    }
  }
  async list(path: string): Promise<Row[]> {
    const folder = await this.open(path);
    try {
      const files: Row[] = [];
      for await (const row of await fs.opendir(nameOf(folder))) {
        this.signal.throwIfAborted();
        if (!safeName(row.name) || !(row.isFile() || row.isDirectory())) continue;
        const handle = await under(folder, row.name).catch(() => undefined);
        if (!handle) continue;
        try {
          const info = await handle.stat();
          files.push({ name: row.name, folder: info.isDirectory(), size: info.size, changed: info.mtimeMs });
        } finally {
          await handle.close();
        }
        if (files.length > 10000) throw new ToolError('Choose a smaller folder.');
      }
      return files;
    } finally {
      await folder.close();
    }
  }
  async stat(path: string) {
    const file = await this.open(path);
    try {
      const info = await file.stat();
      return { folder: info.isDirectory(), size: info.size, changed: info.mtimeMs };
    } finally {
      await file.close();
    }
  }
  async *read(path: string) {
    const file = await this.open(path);
    try {
      const before = await file.stat();
      if (!before.isFile() || before.nlink !== 1) throw unsafePath();
      yield* file.createReadStream({ autoClose: false, signal: this.signal });
      const after = await file.stat();
      if (before.ctimeMs !== after.ctimeMs || before.size !== after.size || after.nlink !== 1) throw unsafePath();
    } finally {
      await file.close();
    }
  }
  async save(path: string, source: AsyncIterable<Buffer>, textOnly = false) {
    const parts = segments(path);
    const name = parts.pop();
    if (!name) throw unsafePath();
    const dir = await this.open(parts.join('/'));
    const base = nameOf(dir);
    const temp = `${base}/.orbis-${randomUUID()}.tmp`;
    const target = `${base}/${name}`;
    const backup = `.orbis-${randomUUID()}.bak`;
    try {
      const old = await fs.lstat(target).catch(absent);
      if (textOnly && old && old.size > 1024 ** 2) throw new ToolError('Only text files up to 1 MiB can be used.');
      if (old && (!old.isFile() || old.nlink !== 1)) throw unsafePath();
      const owner = old ?? (await dir.stat());
      const handle = await fs.open(temp, 'wx', 0o600);
      try {
        let size = 0;
        for await (const chunk of source) {
          this.signal.throwIfAborted();
          size += chunk.length;
          if (size > 512 * 1024 ** 2) throw new ToolError('This file exceeds 512 MiB.');
          await handle.writeFile(chunk);
        }
        await handle.chown(owner.uid, owner.gid);
        await handle.chmod(old ? old.mode & 0o777 : 0o640);
        await handle.sync();
        const now = await fs.lstat(target).catch(absent);
        if (now?.ino !== old?.ino || now?.ctimeMs !== old?.ctimeMs) throw unsafePath();
        if (old) {
          const copy = await under(dir, name);
          try {
            const info = await copy.stat();
            if (info.ino !== old.ino || info.ctimeMs !== old.ctimeMs || info.size > 512 * 1024 ** 2) throw unsafePath();
            const out = await fs.open(`${base}/${backup}`, 'wx', 0o600);
            try {
              const decoder = new TextDecoder('utf-8', { fatal: true });
              for await (const chunk of copy.createReadStream({ autoClose: false, signal: this.signal, end: info.size })) {
                if (textOnly) {
                  if (chunk.includes(0)) throw unsafePath();
                  decoder.decode(chunk, { stream: true });
                }
                await out.writeFile(chunk);
              }
              if (textOnly) decoder.decode();
              await out.chown(old.uid, old.gid);
              await out.chmod(old.mode & 0o777);
              await out.sync();
            } catch (error) {
              await fs.unlink(`${base}/${backup}`).catch(absent);
              throw error;
            } finally {
              await out.close();
            }
          } finally {
            await copy.close();
          }
        }
        const final = await fs.lstat(target).catch(absent);
        const made = await handle.stat();
        const named = await fs.lstat(temp);
        if (made.nlink !== 1 || made.ino !== named.ino || final?.ino !== old?.ino || final?.ctimeMs !== old?.ctimeMs) throw unsafePath();
        this.signal.throwIfAborted();
        await fs.rename(temp, target);
        await dir.sync();
        return { path, size, backup: old ? [...parts, backup].join('/') : undefined };
      } finally {
        await handle.close();
      }
    } finally {
      await fs.unlink(temp).catch(absent);
      await dir.close();
    }
  }
}
