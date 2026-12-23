import { allowExisting } from '@/common/write-private-file';
import { isMissing } from '@/common/read-private-file';
import { sha256Hex } from '@/common/values';
import { createHash, randomUUID } from 'node:crypto';
import { constants, type BigIntStats } from 'node:fs';
import fs, { type FileHandle } from 'node:fs/promises';
import path from 'node:path';
import type { Readable } from 'node:stream';
import { readTarStream, type TarAttributes, type TarEntry } from '@/core/archive/tar-metadata';

const invalid = () => new Error('The app data could not be copied safely. Preserve the original deployment and adoption record.');
const folderFlags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
const fileFlags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const identity = (info: BigIntStats) => [info.dev, info.ino, info.uid, info.gid, info.mode].join(':');
const boundedBytes = 32 * 1024 ** 3;
// biome-ignore lint/suspicious/noControlCharactersInRegex: Reject control characters from archive paths.
const relativeName = /^[^\x00-\x1f\x7f\\:]{1,255}$/;
const id = /^[a-f0-9-]{36}$/;

export type AdoptionCopy = {
  relativePath: string;
  snapshotId: string;
  previous: string;
  snapshot: string;
  archiveSha256: string;
};

function tarName(value: string, root: string) {
  const name = value.replace(/^\.\//, '').replace(/\/$/, '');
  const parts = name.split('/');
  if (parts[0] !== root || parts.length > 128 || parts.some((part) => !relativeName.test(part) || part === '.' || part === '..')) throw invalid();
  return parts.slice(1).join('/');
}

const attributes = (entry: TarEntry): TarAttributes => {
  if (
    !entry.attributes ||
    entry.attributes.mode & 0o7000 ||
    entry.attributes.uid > 0x7fffffff ||
    entry.attributes.gid > 0x7fffffff ||
    !['d', '-'].includes(entry.type)
  )
    throw invalid();
  // Filesystem timestamp precision differs between the daemon's tar writer and Node.
  return { ...entry.attributes, mtime: Math.floor(entry.attributes.mtime) };
};

async function own(handle: FileHandle, info: TarAttributes) {
  await handle.chown(info.uid, info.gid);
  await handle.chmod(info.mode);
  await handle.utimes(info.mtime, info.mtime);
  await handle.sync();
}

/** Decode the Engine archive into a private tree and fingerprint its contents, independent of tar order and padding. */
export async function readAdoptionArchive(source: Readable, archiveRoot: string, destination: string | undefined, signal?: AbortSignal) {
  const entries = new Map<string, { type: 'd' | '-'; attrs: TarAttributes; digest: string }>();
  let current: { key: string; type: 'd' | '-'; attrs: TarAttributes; hash: ReturnType<typeof createHash>; file?: FileHandle } | undefined;
  try {
    await readTarStream(source, false, signal, {
      strict: true,
      attributes: true,
      maxEntries: 100_000,
      maxExpandedBytes: boundedBytes,
      collectEntries: false,
      onEntry: async (entry) => {
        const attrs = attributes(entry);
        const key = tarName(entry.path, archiveRoot);
        const parent = key.includes('/') ? key.slice(0, key.lastIndexOf('/')) : '';
        if (current || entries.has(key) || (key ? entries.get(parent)?.type !== 'd' : entry.type !== 'd')) throw invalid();
        const type = entry.type as 'd' | '-';
        current = { key, type, attrs, hash: createHash('sha256') };
        if (!destination) return;
        const name = key ? path.join(destination, key) : destination;
        if (type === 'd') await fs.mkdir(name, { mode: 0o700 });
        else current.file = await fs.open(name, 'wx', 0o600);
      },
      onData: async (data) => {
        if (!current || current.type !== '-') throw invalid();
        current.hash.update(data);
        const handle = current.file;
        if (handle) {
          let offset = 0;
          while (offset < data.length) {
            const written = await handle.write(data, offset, data.length - offset, null);
            if (!written.bytesWritten) throw invalid();
            offset += written.bytesWritten;
          }
        }
      },
      onEntryEnd: async () => {
        if (!current) throw invalid();
        const { key, type, attrs, hash, file } = current;
        if (file) {
          await own(file, attrs);
          await file.close();
        }
        entries.set(key, { type, attrs, digest: hash.digest('hex') });
        current = undefined;
      },
    });
    if (current || entries.get('')?.type !== 'd' || entries.size <= 1) throw invalid();
    if (destination) {
      const directories = [...entries].filter(([, item]) => item.type === 'd').sort((a, b) => b[0].length - a[0].length);
      for (const [name, item] of directories) {
        const handle = await fs.open(path.join(destination, name), folderFlags);
        try {
          await own(handle, item.attrs);
        } finally {
          await handle.close();
        }
      }
    }
    return sha256Hex(JSON.stringify([...entries].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))));
  } finally {
    await current?.file?.close().catch(() => undefined);
    source.destroy();
  }
}

const safeChild = (name: string) => /^[a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,127}$/.test(name) && name !== 'app.env';

async function checkedEmpty(name: string, expected?: string) {
  const handle = await fs.open(name, folderFlags);
  try {
    const info = identity(await handle.stat({ bigint: true }));
    if (
      (expected && info !== expected) ||
      (await fs.readdir(`/proc/self/fd/${handle.fd}`)).length ||
      info !== identity(await fs.lstat(name, { bigint: true }))
    )
      throw invalid();
    return info;
  } finally {
    await handle.close();
  }
}

export class AdoptionStorage {
  private constructor(
    private readonly root: FileHandle,
    private readonly prepared: FileHandle,
    private readonly directory: string,
  ) {}

  static async open(appDirectory: string, reviewId: string, create: boolean) {
    if (process.platform !== 'linux' || !/^[a-f0-9]{64}$/.test(reviewId)) throw invalid();
    const root = await fs.open(appDirectory, folderFlags);
    let prepared: FileHandle | undefined;
    try {
      const directory = `/proc/self/fd/${root.fd}/.orbis-adoption-${reviewId}`;
      if (create) {
        await fs.mkdir(directory, { mode: 0o700 }).catch(allowExisting);
        await root.sync();
      }
      prepared = await fs.open(directory, folderFlags);
      const info = await prepared.stat();
      if (info.uid !== process.geteuid?.() || (info.mode & 0o777) !== 0o700) throw invalid();
      return new AdoptionStorage(root, prepared, directory);
    } catch (error) {
      await prepared?.close();
      await root.close();
      throw error;
    }
  }

  private at(root: FileHandle, name: string) {
    if (!safeChild(name)) throw invalid();
    return `/proc/self/fd/${root.fd}/${name}`;
  }

  private async checkPrivate() {
    if (identity(await this.prepared.stat({ bigint: true })) !== identity(await fs.lstat(this.directory, { bigint: true }))) throw invalid();
  }

  private async inTarget<T>(relativePath: string, action: (name: string, parent: FileHandle) => Promise<T>) {
    const parts = relativePath.split('/');
    const leaf = parts.pop();
    if (!leaf || parts.length > 7 || ![...parts, leaf].every(safeChild)) throw invalid();
    const opened: FileHandle[] = [];
    try {
      let parent = this.root;
      for (const component of parts) {
        const name = this.at(parent, component);
        const handle = await fs.open(name, folderFlags);
        opened.push(handle);
        if (identity(await handle.stat({ bigint: true })) !== identity(await fs.lstat(name, { bigint: true }))) throw invalid();
        parent = handle;
      }
      return await action(this.at(parent, leaf), parent);
    } finally {
      await Promise.all(opened.reverse().map((handle) => handle.close()));
    }
  }

  async verifyTargetEmpty(relativePath: string) {
    return this.inTarget(relativePath, (name) => checkedEmpty(name));
  }

  async capture(relativePath: string, archiveRoot: string, read: () => Promise<Readable>, signal: AbortSignal) {
    const previous = await this.verifyTargetEmpty(relativePath);
    const snapshotId = randomUUID();
    const staged = this.at(this.prepared, snapshotId);
    await this.checkPrivate();
    const archiveSha256 = await readAdoptionArchive(await read(), archiveRoot, staged, signal);
    // A second read detects unstable input while the original is stopped.
    if (archiveSha256 !== (await readAdoptionArchive(await read(), archiveRoot, undefined, signal))) throw invalid();
    await this.checkPrivate();
    if (previous !== (await this.verifyTargetEmpty(relativePath))) throw invalid();
    await this.prepared.sync();
    const snapshot = identity(await fs.lstat(staged, { bigint: true }));
    return { relativePath, snapshotId, previous, snapshot, archiveSha256 } as AdoptionCopy;
  }

  async publish(copy: AdoptionCopy) {
    if (!id.test(copy.snapshotId)) throw invalid();
    await this.checkPrivate();
    await this.inTarget(copy.relativePath, async (destination, parent) => {
      const source = this.at(this.prepared, copy.snapshotId);
      const current = identity(await fs.lstat(destination, { bigint: true }));
      if (current === copy.snapshot) {
        await fs.lstat(source).then(
          () => {
            throw invalid();
          },
          (error: NodeJS.ErrnoException) => {
            if (!isMissing(error)) throw error;
          },
        );
        await this.prepared.sync();
        await parent.sync();
        return;
      }
      if (current !== copy.previous || identity(await fs.lstat(source, { bigint: true })) !== copy.snapshot) throw invalid();
      await checkedEmpty(destination, copy.previous);
      // Linux refuses to replace a non-empty destination directory. The inode identifies a move after interruption.
      await fs.rename(source, destination);
      if (identity(await fs.lstat(destination, { bigint: true })) !== copy.snapshot) throw invalid();
      await this.prepared.sync();
      await parent.sync();
    });
  }

  async readProof(file: string) {
    const handle = await fs.open(this.at(this.prepared, file), fileFlags);
    try {
      const info = await handle.stat();
      if (!info.isFile() || info.uid !== process.geteuid?.() || info.mode & 0o077 || info.nlink < 1 || info.nlink > 2 || info.size > 64 * 1024)
        throw invalid();
      return (await handle.readFile()).toString('utf8');
    } finally {
      await handle.close();
    }
  }

  async writeProof(file: string, value: unknown) {
    const temporary = this.at(this.prepared, `proof-${randomUUID()}.tmp`);
    const target = this.at(this.prepared, file);
    const handle = await fs.open(temporary, 'wx', 0o600);
    try {
      await handle.writeFile(JSON.stringify(value));
      await handle.sync();
    } finally {
      await handle.close();
    }
    try {
      await fs.link(temporary, target);
      await this.prepared.sync();
    } finally {
      await fs.unlink(temporary);
      await this.prepared.sync();
    }
  }

  async close() {
    await this.prepared.close().finally(() => this.root.close());
  }
}
