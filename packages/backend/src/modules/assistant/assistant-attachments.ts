import { randomBytes, randomUUID } from 'node:crypto';
import fs, { constants } from 'node:fs/promises';
import path from 'node:path';
import { BadRequestException, ConflictException, NotFoundException, PayloadTooLargeException } from '@nestjs/common';
import { type AssistantFile, assistantUploads } from '@runtipi/common/schemas/assistant';
import { KeyedQueue } from '@/common/keyed-queue';
import { absent, readPrivateFile, requirePrivateDirectory } from '@/common/read-private-file';
import { UUID_V4 } from '@/common/values';
import { writePrivateFile } from '@/common/write-private-file';

const day = 86_400_000;
const reserve = 256 * 1024 ** 2;
const cap = 8 * 1024 ** 3;
type Entry = { file: AssistantFile; mime?: string; at: number; user: number; conversation?: string; download: boolean };
type Grant = { id: string; user: number; origin: string; expires: number; session?: string; proof?: string; current?: () => Promise<boolean> };
/** The programs refuse a picture whose Base64 text is over 5 MiB, and with it the whole message. */
export const largestMedia = (mime: string) => (mime === 'application/pdf' ? 5 * 1024 ** 2 : 3_900_000);
const missing = () => new NotFoundException('This file is no longer available.');

export function fileName(name: unknown) {
  if (typeof name !== 'string' || !name.trim() || name === '.' || name === '..' || Buffer.byteLength(name) > 240 || /[/\\\p{Cc}\p{Cf}]/u.test(name))
    throw new BadRequestException('Choose a file name without a path.');
  return name;
}

export function identify(bytes: Buffer): { kind: AssistantFile['kind']; mime?: string } {
  const first = bytes.toString('latin1', 0, 12);
  const mime = first.startsWith('\x89PNG\r\n\x1a\n')
    ? 'image/png'
    : first.startsWith('\xff\xd8\xff')
      ? 'image/jpeg'
      : /^GIF8[79]a/.test(first)
        ? 'image/gif'
        : first.startsWith('RIFF') && first.endsWith('WEBP')
          ? 'image/webp'
          : undefined;
  if (mime) return { kind: 'image', mime };
  if (first.startsWith('%PDF-')) return { kind: 'document', mime: 'application/pdf' };
  if (
    ['PK\x03', 'PK\x05', 'PK\x07', '\x1f\x8b', '7z\xbc\xaf', 'Rar!'].some((prefix) => first.startsWith(prefix)) ||
    bytes.toString('latin1', 257, 262) === 'ustar'
  )
    return { kind: 'archive' };
  if (!bytes.includes(0) && !new TextDecoder().decode(bytes, { stream: true }).includes('\ufffd')) return { kind: 'text' };
  return { kind: 'other' };
}

export function byteRange(range: string | undefined, size: number) {
  if (!range) return { start: 0, end: size - 1 };
  const match = /^bytes=(\d*)-(\d*)$/.exec(range);
  if (!match || !(match[1] || match[2])) return;
  const start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]));
  const end = match[1] && match[2] ? Math.min(size - 1, Number(match[2])) : size - 1;
  if (start <= end && start < size) return { start, end };
}

export class Attachments {
  private readonly queue = new KeyedQueue();
  private readonly links = new Map<string, Grant>();
  private readonly active = new Map<string, number>();
  private generation = 0;
  constructor(private readonly root: () => string) {}
  private folder = () => path.join(this.root(), 'state', 'assistant', 'files');
  private path = (id: string) => path.join(this.folder(), id);
  private async load(id: string) {
    if (!UUID_V4.test(id)) return;
    const record = await readPrivateFile(this.path(id) + '.json', { maximum: 4096 }).catch(absent);
    if (!record) return;
    const entry: Entry = JSON.parse(record.bytes.toString());
    return entry.file.id === id ? entry : undefined;
  }
  async find(user: number, id: string, conversation?: string) {
    const entry = await this.load(id);
    if (
      !entry ||
      entry.user !== user ||
      (conversation !== undefined && entry.conversation !== conversation) ||
      ((entry.download || !entry.conversation) && Date.now() - entry.at >= (entry.download ? 7 : 1) * day)
    )
      throw missing();
    const info = await fs.lstat(this.path(id)).catch(absent);
    if (!info?.isFile() || info.size !== entry.file.size) throw missing();
    return entry;
  }
  async open(user: number, id: string, conversation?: string) {
    const entry = await this.find(user, id, conversation);
    const handle = await fs.open(this.path(id), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(absent);
    if (!handle) throw missing();
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.nlink !== 1 || stat.mode & 0o077 || stat.size !== entry.file.size || stat.uid !== process.geteuid?.())
        throw missing();
      return { ...entry, handle };
    } catch (error) {
      await handle.close();
      throw error;
    }
  }
  private async drop(id: string) {
    await fs.rm(this.path(id) + '.json', { force: true });
    await fs.rm(this.path(id), { force: true });
  }
  discard(user: number, id: string) {
    return this.queue.run('files', async () => {
      const entry = await this.find(user, id);
      if (entry.download || entry.conversation) throw missing();
      await this.drop(id);
    });
  }
  claim(user: number, conversation: string, ids: string[]) {
    return this.queue.run('files', async () => {
      if (ids.length > assistantUploads.most || new Set(ids).size !== ids.length) throw new BadRequestException('Choose up to ten different files.');
      const entries = await Promise.all(ids.map((id) => this.find(user, id)));
      if (entries.some((e) => e.conversation || e.download)) throw missing();
      try {
        for (const entry of entries) await writePrivateFile(this.path(entry.file.id) + '.json', JSON.stringify({ ...entry, conversation }));
      } catch (error) {
        for (const entry of entries) await writePrivateFile(this.path(entry.file.id) + '.json', JSON.stringify(entry));
        throw error;
      }
      return entries.map((entry) => entry.file);
    });
  }
  async release(user: number, conversation: string, files: AssistantFile[]) {
    if (!files.length) return;
    await this.queue.run('files', async () => {
      for (const file of files) {
        const entry = await this.find(user, file.id, conversation);
        if (!entry.download)
          await writePrivateFile(this.path(file.id) + '.json', JSON.stringify({ ...entry, conversation: undefined, at: Date.now() }));
      }
    });
  }
  clear() {
    this.generation++;
    this.links.clear();
    return this.queue.run('files', () => fs.rm(this.folder(), { recursive: true, force: true }));
  }
  clean(conversation?: string) {
    return this.queue.run('files', () => this.sweep(0, conversation));
  }
  private async sweep(wanted: number, conversation?: string) {
    const folder = this.folder();
    const names = await fs.readdir(folder).catch((error) => absent(error) ?? []);
    const downloads: Entry[] = [];
    let used = 0;
    for (const id of names) {
      if (!UUID_V4.test(id) || this.active.has(id)) continue;
      const entry = await this.load(id);
      if (
        !entry ||
        (conversation && entry.conversation === conversation) ||
        ((entry.download || !entry.conversation) && Date.now() - entry.at >= (entry.download ? 7 : 1) * day)
      ) {
        await this.drop(id);
        continue;
      }
      used += entry.file.size;
      if (entry.download) downloads.push(entry);
    }
    if (!names.length && !wanted) return;
    const { bavail, bsize } = await fs.statfs(folder);
    let free = Math.min(cap - used, bavail * bsize - reserve) - [...this.active.values()].reduce((a, b) => a + b, 0);
    for (const entry of downloads.sort((a, b) => a.at - b.at)) {
      if (free >= wanted) break;
      await this.drop(entry.file.id);
      free += entry.file.size;
    }
    if (free < wanted && wanted) throw new ConflictException('There is not enough room for this file.');
  }
  async store(
    user: number,
    name: string,
    source: AsyncIterable<Uint8Array>,
    options?: { id: string; conversation?: string; expected?: number; signal: AbortSignal; progress?: (size: number) => void },
  ) {
    fileName(name);
    const id = options?.id ?? randomUUID();
    if (!UUID_V4.test(id)) throw missing();
    const gen = this.generation;
    const limit = options ? 2 * 1024 ** 3 : assistantUploads.bytes;
    const wanted = Math.min(limit, options?.expected ?? (options ? 16 * 1024 ** 2 : limit));
    await this.queue.run('files', async () => {
      if (this.active.has(id) || (await this.load(id))) throw new ConflictException('This file is already stored.');
      if (this.active.size >= 8) throw new ConflictException('Too many files are being transferred.');
      await fs.mkdir(this.folder(), { recursive: true, mode: 0o700 });
      await requirePrivateDirectory(this.folder());
      await this.sweep(wanted);
      this.active.set(id, wanted);
    });
    let done = false;
    let created = false;
    try {
      const handle = await fs.open(this.path(id), 'wx', 0o600);
      created = true;
      let size = 0;
      const sample = Buffer.alloc(4096);
      try {
        for await (const chunk of source) {
          options?.signal.throwIfAborted();
          if (gen !== this.generation) throw missing();
          if (size + chunk.length > limit) throw new PayloadTooLargeException('This file is too large.');
          if (size + chunk.length > (this.active.get(id) ?? 0))
            await this.queue.run('files', async () => {
              const next = Math.min(limit, size + chunk.length + 16 * 1024 ** 2);
              await this.sweep(next - (this.active.get(id) ?? 0));
              this.active.set(id, next);
            });
          if (size < sample.length) sample.set(chunk.subarray(0, sample.length - size), size);
          await handle.writeFile(chunk);
          size += chunk.length;
          options?.progress?.(size);
        }
        await handle.sync();
      } finally {
        await handle.close();
      }
      const { kind, mime } = identify(sample.subarray(0, size));
      const file = { id, name, size, kind };
      const entry: Entry = { file, mime, user, download: !!options, conversation: options?.conversation, at: Date.now() };
      await this.queue.run('files', async () => {
        options?.signal.throwIfAborted();
        if (gen !== this.generation) throw missing();
        await writePrivateFile(this.path(id) + '.json', JSON.stringify(entry));
        done = true;
      });
      return file;
    } finally {
      this.active.delete(id);
      if (created && !done) await this.drop(id);
    }
  }
  link(user: number, id: string, origin: string, access: { session: string; proof: string } | { current: () => Promise<boolean> }) {
    const token = randomBytes(32).toString('base64url');
    for (const [key, value] of this.links) if (value.expires <= Date.now()) this.links.delete(key);
    if (this.links.size >= 1024) throw new ConflictException('Too many downloads are open.');
    this.links.set(token, { user, id, origin, ...access, expires: Date.now() + 600000 });
    return `/api/assistant/files/${id}/download?ticket=${token}`;
  }
  async redeem(id: string, origin: string | undefined, ticket: unknown, proof: unknown, current: (session: string, user: number) => boolean) {
    const grant = typeof ticket === 'string' && this.links.get(ticket);
    if (
      !grant ||
      grant.id !== id ||
      grant.origin !== origin ||
      grant.expires <= Date.now() ||
      (grant.session ? grant.proof !== proof || !current(grant.session, grant.user) : !(await grant.current?.()))
    )
      throw missing();
    return grant.user;
  }
}

const stores = new WeakMap<object, Attachments>();
export function attachments(config: import('@/core/config/configuration.service').ConfigurationService) {
  let store = stores.get(config);
  if (!store) {
    store = new Attachments(() => config.get('directories').dataDir);
    stores.set(config, store);
  }
  return store;
}
