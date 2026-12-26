import { randomUUID } from 'node:crypto';
import fs, { constants, type FileHandle } from 'node:fs/promises';
import { extractAppUrn, validateAppUrn } from '@/common/helpers/app-helpers';
import { ToolError } from '../agent-access/agent-input';
import { absent } from '@/common/read-private-file';

const limit = 1024 * 1024;
const unsafe = () => new ToolError('Use a relative path to an ordinary app data file or folder, without links.');
const directory = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
const at = (handle: FileHandle) => `/proc/self/fd/${handle.fd}`;

async function previous(path: string) {
  const handle = await fs.open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(absent);
  if (!handle) return;
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.nlink !== 1) throw unsafe();
    if (info.size > limit) throw new ToolError('Only text files up to 1 MiB can be used.');
    const bytes = Buffer.alloc(info.size + 1);
    const { bytesRead } = await handle.read(bytes);
    if (bytesRead !== info.size || bytes.subarray(0, bytesRead).includes(0)) throw unsafe();
    return { info, text: new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes.subarray(0, bytesRead)) };
  } finally {
    await handle.close();
  }
}
async function create(path: string, text: string, old: Awaited<ReturnType<typeof previous>>) {
  const file = await fs.open(path, 'wx', 0o600);
  try {
    await file.writeFile(text);
    if (old) {
      await file.chown(old.info.uid, old.info.gid);
      await file.chmod(old.info.mode & 0o777);
    }
    await file.sync();
  } finally {
    await file.close();
  }
}

export async function appFile(root: string, app: string, path: string, tool: string, signal: AbortSignal, text?: string) {
  const { appName, appStoreId } = extractAppUrn(validateAppUrn(app));
  const list = tool === 'list_app_files';
  const parts = list && !path ? [] : path.split('/');
  if (
    parts.length > 32 ||
    parts.some((p) => !p || p === '.' || p === '..' || p.includes('\\') || [...p].some((c) => c < ' ')) ||
    parts[0] === 'app.env'
  )
    throw unsafe();
  const name = list ? '' : parts.pop();
  if (!list && !name) throw unsafe();
  let folder = await fs.open(root, directory);
  try {
    for (const part of [appStoreId, appName, ...parts]) {
      signal.throwIfAborted();
      const next = await fs.open(`${at(folder)}/${part}`, directory);
      await folder.close();
      folder = next;
    }
    const base = at(folder);
    if (list) {
      const files = [];
      for await (const entry of await fs.opendir(base)) {
        if (entry.name === 'app.env' || !(entry.isDirectory() || entry.isFile())) continue;
        files.push({ name: entry.name, folder: entry.isDirectory() });
        if (files.length >= 500) return { files, cut: true };
      }
      return { files };
    }
    const target = `${base}/${name}`;
    const old = await previous(target);
    if (tool === 'read_app_file') {
      if (!old) throw new ToolError('This file does not exist.');
      return { path, text: old.text };
    }
    if (text === undefined || Buffer.byteLength(text) > limit || text.includes('\0')) throw new ToolError('Write up to 1 MiB of text.');
    const temporary = `${base}/.${randomUUID()}.tmp`;
    const backup = old ? `.orbis-${randomUUID()}.bak` : undefined;
    try {
      await create(temporary, text, old);
      if (old && backup) await create(`${base}/${backup}`, old.text, old);
      const now = await fs.lstat(target).catch(absent);
      if (now?.ino !== old?.info.ino || now?.ctimeMs !== old?.info.ctimeMs) throw new ToolError('The file changed. Read it again.');
      signal.throwIfAborted();
      await fs.rename(temporary, target);
      await folder.sync();
      return { path, backup: backup ? [...parts, backup].join('/') : undefined };
    } finally {
      await fs.unlink(temporary).catch(absent);
    }
  } catch (error) {
    if (error instanceof ToolError) throw error;
    throw unsafe();
  } finally {
    await folder.close();
  }
}
