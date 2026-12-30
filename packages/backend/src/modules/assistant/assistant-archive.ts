import { crc32, createGunzip } from 'node:zlib';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { extract } from 'tar-stream';
import { fromBufferPromise } from 'yauzl';
import { ToolError } from '../agent-access/agent-input';
import { privateKey, segments, unsafePath } from './assistant-safe-path';

export type Source = { name: string; size?: number; read: () => AsyncIterable<Buffer> };
export type Row = { name: string; size: number; folder: boolean; changed?: number };
const tooLarge = () => new ToolError('Choose fewer or smaller files.');
const damaged = () => new ToolError('This archive is damaged or unsupported.');
export async function collect(source: AsyncIterable<Buffer>, limit = 128 * 1024 ** 2) {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of source) {
    size += chunk.length;
    if (size > limit) throw tooLarge();
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size);
}

export async function* zip(files: Source[], signal: AbortSignal) {
  let offset = 0;
  const directory: Buffer[] = [];
  const names = new Set<string>();
  if (!files.length || files.length > 10000) throw tooLarge();
  for (const item of files) {
    signal.throwIfAborted();
    segments(item.name);
    const lower = item.name.normalize('NFC').toLowerCase();
    if (!lower || names.has(lower)) throw new ToolError('Give each file a different archive name.');
    names.add(lower);
    const name = Buffer.from(item.name);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x808, 6);
    local.writeUInt16LE(33, 12);
    local.writeUInt16LE(name.length, 26);
    yield local;
    yield name;
    let size = 0;
    let crc = 0;
    for await (const chunk of item.read()) {
      signal.throwIfAborted();
      size += chunk.length;
      crc = crc32(chunk, crc);
      if (offset + size > 2 * 1024 ** 3) throw tooLarge();
      yield chunk;
    }
    const descriptor = Buffer.alloc(16);
    descriptor.writeUInt32LE(0x08074b50);
    descriptor.writeUInt32LE(crc, 4);
    descriptor.writeUInt32LE(size, 8);
    descriptor.writeUInt32LE(size, 12);
    yield descriptor;
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50);
    entry.writeUInt16LE(20, 4);
    local.copy(entry, 6, 4, 30);
    descriptor.copy(entry, 16, 4);
    entry.writeUInt32LE(offset, 42);
    directory.push(entry, name);
    offset += 46 + name.length + size;
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(
    directory.reduce((n, b) => n + b.length, 0),
    12,
  );
  end.writeUInt32LE(offset, 16);
  yield* directory;
  yield end;
}

export async function tar(input: Readable, signal: AbortSignal, visit: (row: Row, body: Readable) => Promise<void>, gzip = false, strict = false) {
  const archive = extract();
  let count = 0;
  let size = 0;
  archive.on('entry', (header, body, next) => {
    body.on('error', (error) => archive.destroy(error));
    const process = async () => {
      signal.throwIfAborted();
      if (++count > 20000) throw tooLarge();
      if (header.type === 'file' || header.type === 'directory') {
        const name = header.name.replace(/^\.\//, '').replace(/\/$/, '');
        if (name && name !== '.')
          await visit({ name, size: header.size, folder: header.type === 'directory', changed: header.mtime.getTime() }, body);
      } else if (strict) throw unsafePath();
      body.resume();
    };
    void process().then(
      () => next(),
      (error) => archive.destroy(error),
    );
  });
  const guard = new Transform({
    transform(chunk, _encoding, done) {
      size += chunk.length;
      done(size > 512 * 1024 ** 2 ? tooLarge() : null, chunk);
    },
  });
  if (gzip) await pipeline(input, createGunzip(), guard, archive, { signal });
  else await pipeline(input, guard, archive, { signal });
}

export const credentials = /(?:password|passwd|token|secret|api[_-]?key|authorization)["' ]*[:=]/i;
export const packed = (bytes: Buffer) =>
  ['PK\x03', 'PK\x05', 'PK\x07', '\x1f\x8b', '7z\xbc\xaf', 'Rar!'].some((prefix) => bytes.toString('latin1', 0, 8).startsWith(prefix)) ||
  bytes.toString('latin1', 257, 262) === 'ustar';
export async function inspectArchive(
  bytes: Buffer,
  signal: AbortSignal,
  member?: string,
  strict = false,
  warn?: () => void,
  budget = { size: 0, count: 0 },
  depth = 0,
) {
  if (depth > 4) throw tooLarge();
  const files: Row[] = [];
  const names = new Set<string>();
  let result: Buffer | undefined;

  if (member) segments(member);
  const visit = async (row: Row, open: () => Promise<Readable>, crc?: number) => {
    signal.throwIfAborted();
    if (++budget.count > 20000) throw tooLarge();
    try {
      segments(row.name);
    } catch (error) {
      if (strict) throw error;
      return;
    }
    if (!row.name || names.has(row.name)) throw damaged();
    names.add(row.name);
    if (files.length < 1000) files.push(row);
    if (strict && row.folder && row.size) throw unsafePath();
    if (row.folder || (!strict && row.name !== member)) return;
    budget.size += row.size;
    if (budget.size > 512 * 1024 ** 2 || row.size > 128 * 1024 ** 2) throw tooLarge();
    const data = await collect(await open(), row.size);
    if (data.length !== row.size || (crc !== undefined && crc32(data) !== crc)) throw damaged();
    const sample = data.toString('latin1');
    if (privateKey.test(sample)) throw unsafePath();
    if (credentials.test(sample)) warn?.();
    if (strict && packed(data)) await inspectArchive(data, signal, undefined, true, warn, budget, depth + 1);
    if (row.name === member) result = data;
  };
  if (bytes.toString('latin1', 0, 2) === 'PK') {
    const archive = await fromBufferPromise(bytes, { strictFileNames: true });
    try {
      if (archive.entryCount > 20000) throw tooLarge();
      for await (const entry of archive.eachEntry()) {
        const mode = (entry.externalFileAttributes >>> 16) & 0o170000;
        if (entry.isEncrypted() || (mode !== 0 && mode !== 0o100000 && mode !== 0o040000)) {
          if (strict) throw unsafePath();
          continue;
        }
        const folder = entry.fileName.endsWith('/');
        const name = entry.fileName.replace(/\/$/, '');
        const local = await archive.readLocalFileHeaderPromise(entry);
        if (local.fileName.toString() !== entry.fileName || local.compressionMethod !== entry.compressionMethod) throw damaged();
        await visit({ name, folder, size: entry.uncompressedSize }, () => archive.openReadStreamPromise(entry), entry.crc32);
      }
    } finally {
      archive.close();
    }
  } else {
    await tar(Readable.from([bytes]), signal, (row, body) => visit(row, async () => body), bytes[0] === 31 && bytes[1] === 139, strict);
  }
  if (member && !result) throw new ToolError('Choose an ordinary file in this archive.');
  return { files, cut: names.size > files.length, result };
}
