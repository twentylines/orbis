import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type Dockerode from 'dockerode';
import type { AssistantDownload } from '@runtipi/common/schemas/assistant';
import { enterAppChange } from '@/common/app-changes';
import { enterBackupMutation } from '@/common/backup-maintenance';
import { ToolError } from '../agent-access/agent-input';
import type { AgentApi } from '../agent-access/agent-api';
import { hideSecretLines } from '../agent-access/agent-secrets';
import type { Input } from './assistant-network';
import { type Attachments, fileName, identify } from './assistant-attachments';
import { type Row, type Source, collect, credentials, packed, inspectArchive, zip } from './assistant-archive';
import { FilePlaces, type Disk } from './assistant-file-places';
import { AppDisk } from './assistant-disk-files';
import { publicFile } from './assistant-public-file';
import { privateKey, segments, unsafePath } from './assistant-safe-path';
import { sources } from './assistant-file-tools';

export type FileContext = {
  api: AgentApi;
  files: Attachments;
  root: string;
  docker: Dockerode;
  signal: AbortSignal;
  conversation?: string;
  upload?: (id: string) => AsyncIterable<Buffer>;
  warn?: () => void;
  mask?: (text: string) => string;
};
export type Delivery = { name: string; count?: number; size?: number; body: AsyncIterable<Buffer> };
const single = async function* (bytes: Buffer) {
  yield bytes;
};
const large = () => new ToolError('Choose fewer files or a smaller folder.');
const at = (item: Input) => String(item.path ?? '').replace(/^\//, '');
function matches(name: string, patterns: unknown, otherwise: boolean) {
  if (!Array.isArray(patterns)) return otherwise;
  return patterns.some((pattern) => path.matchesGlob(name, pattern) || (!pattern.includes('/') && path.matchesGlob(path.basename(name), pattern)));
}
async function walk(disk: Disk, base: string, recursive: boolean, signal: AbortSignal) {
  const rows: Row[] = [];
  const folders = [''];
  for (const folder of folders) {
    signal.throwIfAborted();
    for (const entry of await disk.list([base, folder].filter(Boolean).join('/'))) {
      const name = [folder, entry.name].filter(Boolean).join('/');
      segments(name);
      if (recursive && entry.folder) folders.push(name);
      rows.push({ ...entry, name });
      if (rows.length > 10000) throw large();
    }
  }
  return rows.sort((a, b) => a.name.localeCompare(b.name));
}
async function* checked(stream: AsyncIterable<Buffer>, ctx: FileContext) {
  let tail = '';
  let first = true;
  const iterator = stream[Symbol.asyncIterator]();
  try {
    for (;;) {
      const next = await iterator.next();
      if (next.done) return;
      let chunk = next.value;
      while (first && chunk.length < 512) {
        const more = await iterator.next();
        if (more.done) break;
        chunk = Buffer.concat([chunk, more.value]);
      }
      if (first && packed(chunk)) {
        const rest = async function* () {
          yield chunk;
          for (;;) {
            const next = await iterator.next();
            if (next.done) return;
            yield next.value;
          }
        };
        const archive = await collect(rest());
        await inspectArchive(archive, ctx.signal, undefined, true, ctx.warn);
        yield archive;
        return;
      }
      first = false;
      const sample = tail + chunk.toString('latin1');
      if (privateKey.test(sample)) throw unsafePath();
      if (credentials.test(sample)) ctx.warn?.();
      tail = sample.slice(-256);
      yield chunk;
    }
  } finally {
    await iterator.return?.();
  }
}
export class FileWork {
  private readonly places: FilePlaces;
  constructor(private readonly ctx: FileContext) {
    this.places = new FilePlaces(ctx.docker, ctx.root, ctx.signal);
  }
  private async *upload(id: string) {
    const { upload, api, conversation, files, signal } = this.ctx;
    if (upload) {
      yield* upload(id);
      return;
    }
    if (!conversation) throw new ToolError('Use an upload from this conversation.');
    const { file, handle } = await files.open(api.userId, id, conversation);
    try {
      segments(file.name);
      yield* handle.createReadStream({ signal, autoClose: false });
    } finally {
      await handle.close();
    }
  }
  private async *moment(item: Input) {
    const { api, signal } = this.ctx;
    segments(at(item));
    if (!at(item)) throw unsafePath();
    const route = '/system-backups/history';
    const spot = { moment: item.moment, app: item.app, path: at(item) };
    const { id } = (await api.post(route + '/take', {}, spot)) as { id: string };
    for (;;) {
      signal.throwIfAborted();
      const state = (await api.get(route + '/taken/:id', { id })) as { status: string };
      if (state.status === 'succeeded') break;
      if (state.status !== 'running') throw new ToolError('Memory Lane could not retrieve this file.');
      await delay(500, undefined, { signal });
    }
    yield* api.historyFile(id, signal);
  }
  private async source(item: Input): Promise<Source> {
    const name = String(
      item.name ?? path.basename(String(item.member ?? item.path ?? (item.url ? URL.parse(String(item.url))?.pathname : undefined) ?? 'file')),
    );
    if (item.upload) {
      const id = String(item.upload);
      const entry = this.ctx.conversation ? await this.ctx.files.find(this.ctx.api.userId, id, this.ctx.conversation) : undefined;
      return { name: item.name ? name : (entry?.file.name ?? name), size: entry?.file.size, read: () => this.upload(id) };
    }
    if (item.url) return { name, read: () => publicFile(String(item.url), this.ctx.signal) };
    if (item.text !== undefined) {
      const bytes = Buffer.from(String(item.text));
      return { name, size: bytes.length, read: () => single(bytes) };
    }
    if (item.moment) return { name, read: () => this.moment(item) };
    const disk = await this.places.disk(item);
    const file = at(item);
    const stat = await disk.stat(file);
    if (stat.folder) throw new ToolError('Choose a file inside this folder.');
    return { name, size: stat.size, read: () => disk.read(file) };
  }
  private async member(source: Source, item: Input) {
    if (!item.member) return source;
    const { result } = await inspectArchive(await collect(source.read()), this.ctx.signal, String(item.member));
    if (!result) throw unsafePath();
    return { name: String(item.name ?? path.basename(String(item.member))), size: result.length, read: () => single(result) };
  }
  async delivery(input: Input): Promise<Delivery> {
    const files: Source[] = [];
    let zipped = input.zip === true;
    for (const item of sources('offer_download', input)) {
      if (!item.upload && !item.url && !item.moment && item.text === undefined) {
        const disk = await this.places.disk(item);
        const base = at(item);
        if ((await disk.stat(base)).folder) {
          zipped = true;
          const entries = await walk(disk, base, true, this.ctx.signal);
          for (const { name, size, folder } of entries) {
            if (folder || !matches(name, item.include, true) || matches(name, item.exclude, false)) continue;
            const file = [base, name].filter(Boolean).join('/');
            files.push({ name: [item.name, name].filter(Boolean).join('/'), size, read: () => disk.read(file) });
          }
          continue;
        }
      }
      files.push(await this.member(await this.source(item), item));
    }
    if (!files.length) throw new ToolError('No files matched.');
    if (files.length > 10000) throw large();
    const size = files.every((f) => f.size !== undefined) ? files.reduce((total, f) => total + (f.size ?? 0), 0) : undefined;
    if (size !== undefined && size > 2 * 1024 ** 3) throw large();
    const guarded = files.map((f) => ({ ...f, read: () => checked(f.read(), this.ctx) }));
    const name = fileName(input.name);
    segments(name);
    if (!zipped && guarded.length === 1 && guarded[0]) return { name, size, body: guarded[0].read() };
    return { name: /\.zip$/i.test(name) ? name : name + '.zip', count: files.length, size, body: zip(guarded, this.ctx.signal) };
  }
  async run(tool: string, input: Input): Promise<Input> {
    const { signal, root } = this.ctx;
    if (tool === 'save_file') {
      const item = input.source as Input;
      if (!item.upload && !item.url && !item.member) throw new ToolError('Choose an upload, public URL or archive member.');
      const release = enterBackupMutation('save assistant file');
      if (!release) throw new ToolError('A backup is in progress.');
      try {
        const leave = await enterAppChange(String(input.app), 'update');
        try {
          const source = await this.member(await this.source(item), item);
          return await new AppDisk(root, String(input.app), signal).save(String(input.path), checked(source.read(), this.ctx));
        } finally {
          await leave();
        }
      } finally {
        release();
      }
    }
    const offset = Number(input.offset ?? 0);
    if (tool.startsWith('list_')) {
      const disk = await this.places.disk(input);
      const query = String(input.search ?? '').toLowerCase();
      const all = (await walk(disk, at(input), !!query, signal)).filter((row) => !query || path.basename(row.name).toLowerCase().includes(query));
      const services = input.app && !input.mount && !input.container ? await this.places.mounts(String(input.app)).catch(() => undefined) : undefined;
      return { files: all.slice(offset, offset + 200), next: all.length > offset + 200 ? offset + 200 : undefined, services };
    }
    const source = await this.source(input);
    if (input.archive || input.member) {
      const { files, cut, result } = await inspectArchive(await collect(source.read()), signal, input.member ? String(input.member) : undefined);
      if (!result) return { files, cut };
      return this.content(single(result), input);
    }
    return this.content(source.read(), input);
  }
  private async content(stream: AsyncIterable<Buffer>, input: Input): Promise<Input> {
    const offset = Number(input.offset ?? 0);
    const length = Number(input.length ?? 24000);
    const pieces: Buffer[] = [];
    let total = 0;
    let media = false;
    for await (const chunk of stream) {
      this.ctx.signal.throwIfAborted();
      if (!total) media = !!identify(chunk).mime;
      total += chunk.length;
      if (total > (media ? 5 * 1024 ** 2 : 16 * 1024 ** 2)) throw large();
      pieces.push(chunk);
    }
    const bytes = Buffer.concat(pieces);
    const { kind, mime } = identify(bytes.subarray(0, 4096));
    if (privateKey.test(bytes.toString('latin1'))) throw unsafePath();
    if (mime) return { mime, data: bytes.toString('base64') };
    if (kind === 'archive') return { kind, size: total, hint: 'Use archive:true or member.' };
    if (kind !== 'text') return { kind, size: total };
    const text = bytes.toString();
    const masked = this.ctx.mask?.(text) ?? hideSecretLines(text);
    return {
      path: input.path,
      text: masked.slice(offset, offset + length),
      next: masked.length > offset + length ? offset + length : undefined,
      untrusted: true,
    };
  }
}

export async function makeDownload(
  ctx: FileContext,
  name: string,
  prepare: () => Promise<Delivery>,
  publish?: (part: AssistantDownload) => Promise<void>,
) {
  const part: AssistantDownload = {
    type: 'download',
    id: randomUUID(),
    name: fileName(name),
    state: 'making',
    kind: 'other',
    size: 0,
    at: Date.now(),
  };
  await publish?.(part);
  try {
    const delivery = await prepare();
    part.name = delivery.name;
    part.files = delivery.count;
    let last = 0;
    const file = await ctx.files.store(ctx.api.userId, delivery.name, delivery.body, {
      id: part.id,
      conversation: ctx.conversation,
      expected: delivery.size,
      signal: ctx.signal,
      progress: (size) => {
        if (Date.now() - last < 400) return;
        last = Date.now();
        part.size = size;
        if (delivery.size) part.progress = Math.min(0.99, size / delivery.size);
        void publish?.(part).catch(() => undefined);
      },
    });
    Object.assign(part, file, { state: 'ready', progress: 1 });
    return file;
  } catch (error) {
    part.state = 'failed';
    part.problem = ctx.signal.aborted ? 'The download stopped.' : error instanceof ToolError ? error.message : 'Orbis could not finish this file.';
    throw new ToolError(part.problem);
  } finally {
    await publish?.(part);
  }
}
