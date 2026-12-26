import { sha256Hex, isRecord } from '@/common/values';
import type { Files } from '@runtipi/common/schemas/theme/check';
import type { Message } from '@runtipi/common/schemas/theme/messages';
import { limits } from '@runtipi/common/schemas/theme/registry';
import { crc32 } from 'node:zlib';
import { fromBufferPromise } from 'yauzl';

export const LIST = 'files.json';
const maximumList = 256 * 1024;
/** What Orbis stores of one theme. */
export const maximumPackage = limits.folderBytes;
/** Somebody else's zip may take a little more for the same files. */
export const maximumUpload = maximumPackage + 1024 * 1024;
export const maximumParts = 1000;

/** What is wrong with a package before its contents can be checked, told like the findings of the checker. */
export class PackageProblem extends Error {
  readonly findings: Message[];
  constructor(file: string, message: string, fix: string) {
    super(`${message} ${fix}`);
    this.findings = [{ level: 'error', file, line: 1, column: 1, message, fix }];
  }
}

const shown = (path: string) => {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: a name from a package may hide or reorder what is shown around it.
  const clean = path.replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g, '?');
  return clean.length > 120 ? `${clean.slice(0, 119)}…` : clean;
};

function checkPath(path: string) {
  const steps = path.split('/');
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters have no place in a file name.
  if (!path || path.length > 200 || /[\\:\u0000-\u001f\u007f]/.test(path) || steps.some((step) => !step || step === '.' || step === '..'))
    throw new PackageProblem(shown(path), 'The name of this file cannot be used.', 'Use letters, digits, hyphens and dots, without spaces.');
}

/** What computers leave in folders without anybody asking for it. */
const isLeftover = (path: string) =>
  path.split('/').some((step) => step.startsWith('.') || step === '__MACOSX' || /^(?:thumbs\.db|desktop\.ini)$/i.test(step));

/** Turns what somebody sent into the files of one folder. Nothing here is ever written to the disk under its own name. */
export function collectFiles(sent: Iterable<readonly [string, Uint8Array]>): Map<string, Uint8Array> {
  const files = new Map<string, Uint8Array>();
  for (const [path, contents] of sent) {
    checkPath(path);
    if (isLeftover(path)) continue;
    if (files.has(path)) throw new PackageProblem(shown(path), 'This file is there twice.', 'Keep one of them.');
    files.set(path, contents);
  }
  if (files.has('theme.json') || files.has('widget.json')) return files;
  const [folder] = [...files.keys()][0]?.split('/') ?? [];
  const inside = [...files].every(([path]) => path.startsWith(`${folder}/`));
  if (!inside || !(files.has(`${folder}/theme.json`) || files.has(`${folder}/widget.json`))) return files;
  return new Map([...files].map(([path, contents]) => [path.slice(`${folder}/`.length), contents]));
}

const notZip = () => new PackageProblem('theme.json', 'This is not a theme package.', 'Choose an .orbis file, a .zip file or the folder itself.');
const broken = () => new PackageProblem('theme.json', 'This package is damaged.', 'Download or pack it again.');

/** Reads an .orbis or .zip file. Everything is counted before and while it is unpacked, so a small file cannot become a huge one. */
export async function readPackage(bytes: Buffer, storedOnly = false): Promise<Map<string, Uint8Array>> {
  if (bytes.toString('latin1', 0, 4) !== 'PK\u0003\u0004') throw notZip();
  const archive = await fromBufferPromise(bytes, { strictFileNames: true }).catch(() => {
    throw broken();
  });
  if (archive.entryCount > maximumParts)
    throw new PackageProblem('theme.json', `The package has more than ${limits.files} files.`, 'Remove files you do not use.');
  const sent: [string, Uint8Array][] = [];
  let total = 0;
  try {
    for await (const entry of archive.eachEntry()) {
      if (storedOnly && entry.compressionMethod !== 0)
        throw new PackageProblem('theme.json', 'Orbis did not pack this theme.', 'Publish it from Orbis.');
      const name = entry.fileName;
      const kind = (entry.externalFileAttributes >>> 16) & 0o170000;
      if (name.endsWith('/')) continue;
      if (kind !== 0 && kind !== 0o100000) throw new PackageProblem(shown(name), 'This is a link, not a file.', 'Put the file itself in the folder.');
      if (entry.isEncrypted()) throw new PackageProblem(shown(name), 'The package has a password.', 'Pack it again without one.');
      checkPath(name);
      if (isLeftover(name)) continue;
      total += entry.uncompressedSize;
      if (total > limits.folderBytes + maximumList)
        throw new PackageProblem(
          'theme.json',
          `The folder is larger than ${limits.folderBytes / 1024 / 1024} MB.`,
          'Save pictures smaller, for example as webp.',
        );
      let contents: Buffer;
      if (storedOnly) {
        const { fileDataStart } = await archive.readLocalFileHeaderPromise(entry, { minimal: true });
        contents = bytes.subarray(fileDataStart, fileDataStart + entry.uncompressedSize);
      } else {
        contents = Buffer.alloc(entry.uncompressedSize);
        let length = 0;
        for await (const chunk of (await archive.openReadStreamPromise(entry)) as AsyncIterable<Buffer>) length += chunk.copy(contents, length);
        if (length !== contents.length) throw broken();
      }
      if (contents.length !== entry.uncompressedSize || crc32(contents) !== entry.crc32) throw broken();
      sent.push([name, contents]);
    }
  } catch (error) {
    if (error instanceof PackageProblem) throw error;
    const unsafeName = error instanceof Error && /relative path|absolute path|invalid characters/.test(error.message);
    throw unsafeName
      ? new PackageProblem('theme.json', 'A file in this package has a name that leads out of the folder.', 'Pack the folder again.')
      : broken();
  }
  return checkList(collectFiles(sent));
}

/** The list proves that an .orbis file is complete. A zip that somebody packed by hand has none. */
function checkList(files: Map<string, Uint8Array>) {
  const list = files.get(LIST);
  if (!list) return files;
  files.delete(LIST);
  let listed: unknown;
  try {
    listed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(list));
  } catch {
    throw broken();
  }
  if (!isRecord(listed) || !isRecord(listed.files)) throw broken();
  if (listed.version !== 1) throw new PackageProblem(LIST, 'This package was made for a newer Orbis.', 'Update Orbis first.');
  const names = Object.keys(listed.files);
  const missing = names.find((name) => !files.has(name));
  if (missing !== undefined) throw new PackageProblem(shown(missing), 'This file is missing from the package.', 'Download or pack it again.');
  for (const [path, contents] of files) {
    const entry = Object.hasOwn(listed.files, path) ? listed.files[path] : undefined;
    if (!isRecord(entry) || entry.bytes !== contents.byteLength || entry.sha256 !== sha256Hex(contents))
      throw new PackageProblem(
        shown(path),
        'This file was changed after the package was made.',
        'Download it again, or delete files.json if you changed it yourself.',
      );
  }
  return files;
}

export type Place = { at: number; bytes: number };

/** Writes an .orbis file. The same files always make the same bytes, and nothing is compressed, so one file can be read without the others. */
export function writePackage(files: Files): { bytes: Buffer; places: Map<string, Place> } {
  const listed = [...files].filter(([path]) => path !== LIST).sort(([left], [right]) => (left < right ? -1 : 1));
  const list = {
    version: 1,
    files: Object.fromEntries(listed.map(([path, contents]) => [path, { bytes: contents.byteLength, sha256: sha256Hex(contents) }])),
  };
  return writeZip([[LIST, Buffer.from(JSON.stringify(list))], ...listed]);
}

export function writeZip(entries: [string, Uint8Array][]) {
  const parts: Uint8Array[] = [];
  const directory: Buffer[] = [];
  const places = new Map<string, Place>();
  let at = 0;
  const add = (part: Uint8Array) => {
    parts.push(part);
    at += part.byteLength;
  };
  for (const [path, contents] of entries) {
    const name = Buffer.from(path);
    // Version 2.0, names in UTF-8, stored, 1 January 1980, checksum, size, size, length of the name, no extra field.
    const common = Buffer.alloc(26);
    common.writeUInt16LE(20, 0);
    common.writeUInt16LE(0x0800, 2);
    common.writeUInt16LE(0x0021, 8);
    common.writeUInt32LE(crc32(contents), 10);
    common.writeUInt32LE(contents.byteLength, 14);
    common.writeUInt32LE(contents.byteLength, 18);
    common.writeUInt16LE(name.length, 22);
    const rest = Buffer.alloc(14);
    rest.writeUInt32LE((0o100644 << 16) >>> 0, 6);
    rest.writeUInt32LE(at, 10);
    directory.push(Buffer.from([0x50, 0x4b, 1, 2, 20, 3]), common, rest, name);
    add(Buffer.from([0x50, 0x4b, 3, 4]));
    add(common);
    add(name);
    places.set(path, { at, bytes: contents.byteLength });
    add(contents);
  }
  const start = at;
  for (const part of directory) add(part);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(places.size, 8);
  end.writeUInt16LE(places.size, 10);
  end.writeUInt32LE(at - start, 12);
  end.writeUInt32LE(start, 16);
  add(end);
  return { bytes: Buffer.concat(parts), places };
}
