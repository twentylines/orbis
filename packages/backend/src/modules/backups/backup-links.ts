import fs from 'node:fs';
import path from 'node:path';
import type { ArchiveEntry } from '@/core/archive/archive.service';

const unsupported = () => new Error('Backup contains unsupported file types');
const hasControls = (value: string) => {
  for (const character of value) if (character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127) return true;
  return false;
};
/** Link targets are kept as text. They are never resolved or followed. */
export const validBackupLinkTarget = (target: unknown): target is string =>
  typeof target === 'string' && target.length > 0 && Buffer.byteLength(target) <= 4096 && !hasControls(target) && !target.includes('\\');
/** Sockets, pipes and devices belong to running programs. In a live tree they are left out. */
export const readBackupNames = async (directory: string, live = false) => {
  if (!live) return (await fs.promises.readdir(directory)).sort();
  const names = await fs.promises.readdir(directory, { withFileTypes: true });
  return names
    .filter((entry) => entry.isFile() || entry.isDirectory() || entry.isSymbolicLink())
    .map(({ name }) => name)
    .sort();
};
export async function validateBackupTree(root: string, signal?: AbortSignal, live = false): Promise<void> {
  signal?.throwIfAborted();
  if (!(await fs.promises.lstat(root)).isDirectory()) throw unsupported();
  const entries: ArchiveEntry[] = [];
  const visit = async (file: string): Promise<void> => {
    signal?.throwIfAborted();
    const entry = await fs.promises.lstat(file);
    const relative = path.relative(root, file).split(path.sep).join('/');
    entries.push({
      path: relative ? `app-data/${relative}` : 'app-data',
      type: entry.isDirectory() ? 'd' : entry.isFile() ? '-' : entry.isSymbolicLink() ? 'l' : 'unsupported',
      ...(entry.isSymbolicLink() ? { linkTarget: await fs.promises.readlink(file) } : {}),
    });
    if (entry.isDirectory()) {
      for (const name of await readBackupNames(file, live)) await visit(path.join(file, name));
    } else if (entry.isSymbolicLink()) {
      if (file === root) throw unsupported();
    } else if (!entry.isFile() || (entry.nlink !== 1 && !live)) throw unsupported();
  };
  await visit(root);
  validateArchiveLinks(entries, (value) => value);
}

export function validateArchiveLinks(entries: ArchiveEntry[], normalize: (entry: string) => string): void {
  const paths = new Map<string, ArchiveEntry>();
  for (const entry of entries) {
    // A member containing ".." must not be normalized past a symlink before
    // extraction. Link targets may contain it only as uninterpreted text.
    if (path.posix.isAbsolute(entry.path) || entry.path.split('/').includes('..')) throw unsupported();
    const name = normalize(entry.path).replace(/\/$/, '');
    if (paths.has(name)) throw unsupported();
    paths.set(name, entry);
  }
  for (const [name, entry] of paths) {
    if (!['-', 'd', 'l'].includes(entry.type) || hasControls(name)) throw unsupported();
    if (name === '.') {
      if (entry.type !== 'd') throw unsupported();
      continue;
    }
    const group = name.split('/')[0] ?? '';
    const known = ['app-data', 'app', 'user-config'].includes(group);
    if (known && name === group && entry.type !== 'd') throw unsupported();
    let parent = path.posix.dirname(name);
    while (parent !== '.') {
      const ancestor = paths.get(parent);
      if (ancestor && ancestor.type !== 'd') throw unsupported();
      parent = path.posix.dirname(parent);
    }
    if (entry.type === 'l' && (!known || !validBackupLinkTarget(entry.linkTarget))) throw unsupported();
  }
}
