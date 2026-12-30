import { type CheckedFolder, type Files, isDocumentation } from '@runtipi/common/schemas/theme/check';
import { folderFile } from '@runtipi/common/schemas/theme/manifest';

/** What cameras and programs write into a file about the person who made it: place, device, name, time. */
function cleanPng(file: Buffer) {
  const kept = [file.subarray(0, 8)];
  for (let at = 8; at + 12 <= file.length; ) {
    const end = at + 12 + file.readUInt32BE(at);
    if (!['tEXt', 'zTXt', 'iTXt', 'eXIf', 'tIME'].includes(file.toString('latin1', at + 4, at + 8))) kept.push(file.subarray(at, end));
    at = end;
  }
  return Buffer.concat(kept);
}

/** Browsers turn a photo by this one value, so it stays. */
function orientationOf(exif: Buffer) {
  if (exif.toString('latin1', 0, 6) !== 'Exif\0\0' || exif.length < 14) return 1;
  const tiff = exif.subarray(6);
  const little = tiff.toString('latin1', 0, 2) === 'II';
  const short = (at: number) => (at + 2 > tiff.length ? 0 : little ? tiff.readUInt16LE(at) : tiff.readUInt16BE(at));
  const start = little ? tiff.readUInt32LE(4) : tiff.readUInt32BE(4);
  for (let index = 0; index < short(start); index++) {
    const entry = start + 2 + index * 12;
    if (short(entry) === 0x0112) return short(entry + 8);
  }
  return 1;
}
function plainExif(orientation: number) {
  const exif = Buffer.from('ffe100224578696600004d4d002a00000008000101120003000000010000000000000000', 'hex');
  exif.writeUInt16BE(orientation, 28);
  return exif;
}

function cleanJpeg(file: Buffer) {
  const kept = [file.subarray(0, 2)];
  let at = 2;
  while (at + 4 <= file.length && file[at] === 0xff) {
    const marker = file[at + 1] ?? 0;
    if (marker === 0xff) {
      at++;
      continue;
    }
    // From here on there is only the picture itself.
    if (marker === 0xda) break;
    const end = at + 2 + file.readUInt16BE(at + 2);
    const orientation = marker === 0xe1 ? orientationOf(file.subarray(at + 4, end)) : 1;
    if (orientation > 1 && orientation <= 8) kept.push(plainExif(orientation));
    // The colour profile, the size of a pixel and how the colours are stored change what a picture looks like.
    const isNote = marker === 0xfe || (marker >= 0xe1 && marker <= 0xef && marker !== 0xe2 && marker !== 0xee);
    if (!isNote) kept.push(file.subarray(at, end));
    at = end;
  }
  return Buffer.concat([...kept, file.subarray(at)]);
}

function riffChunks(file: Buffer) {
  const chunks: { name: string; bytes: Buffer }[] = [];
  for (let at = 12; at + 8 <= file.length; ) {
    const size = file.readUInt32LE(at + 4);
    const end = Math.min(file.length, at + 8 + size + (size % 2));
    chunks.push({ name: file.toString('latin1', at, at + 4), bytes: file.subarray(at, end) });
    at = end;
  }
  return chunks;
}
function writeRiff(kind: string, chunks: Buffer[]) {
  const body = Buffer.concat(chunks);
  const head = Buffer.alloc(12);
  head.write('RIFF', 0, 'latin1');
  head.writeUInt32LE(body.length + 4, 4);
  head.write(kind, 8, 'latin1');
  return Buffer.concat([head, body]);
}

function cleanWebp(file: Buffer) {
  const chunks = riffChunks(file).filter(({ name }) => name !== 'EXIF' && name !== 'XMP ');
  return writeRiff(
    'WEBP',
    chunks.map(({ name, bytes }) => {
      if (name !== 'VP8X' || bytes.length < 9) return bytes;
      const head = Buffer.from(bytes);
      head.writeUInt8((head[8] ?? 0) & ~0x0c, 8);
      return head;
    }),
  );
}
const cleanWav = (file: Buffer) =>
  writeRiff(
    'WAVE',
    riffChunks(file).flatMap(({ name, bytes }) => (name === 'fmt ' || name === 'fact' || name === 'data' ? [bytes] : [])),
  );

function cleanMp3(file: Buffer) {
  let [start, end] = [0, file.length];
  while (file.toString('latin1', start, start + 3) === 'ID3' && start + 10 <= end) {
    const size = [6, 7, 8, 9].reduce((sum, byte) => sum * 128 + ((file[start + byte] ?? 0) & 127), 0);
    start += 10 + size + ((file[start + 5] ?? 0) & 16 ? 10 : 0);
  }
  if (file.toString('latin1', end - 128, end - 125) === 'TAG') end -= 128;
  return file.subarray(Math.min(start, end), end);
}

const cleaners: Record<string, (file: Buffer) => Buffer> = {
  png: cleanPng,
  jpg: cleanJpeg,
  jpeg: cleanJpeg,
  webp: cleanWebp,
  wav: cleanWav,
  mp3: cleanMp3,
};

export type Personal = {
  /** Said about it: "the name of your account". */
  what: string;
  text: string;
};
export type Finding = { file: string; line: number; text: string; what: string };

/** Private networks, and names that only lead somewhere at home. */
const atHome = [
  /\b(?:10|127)(?:\.\d{1,3}){3}\b/g,
  /\b192\.168(?:\.\d{1,3}){2}\b/g,
  /\b172\.(?:1[6-9]|2\d|3[01])(?:\.\d{1,3}){2}\b/g,
  /\b100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])(?:\.\d{1,3}){2}\b/g,
  /(?<![\w.-])(?:[a-z0-9-]{1,63}\.){1,127}(?:local|lan|internal|ts\.net)\b/gi,
];
const mail = /(?<![\w.+-])[\w.+-]{1,64}@[\w-]{1,63}(?:\.[\w-]{1,63}){1,127}/g;
const escaped = (text: string) => text.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&');

export function findPersonal(file: string, contents: Uint8Array, personal: Personal[], found: Finding[] = []): Finding[] {
  if (found.length >= 20) return found;
  const known = [
    ...atHome.map((pattern) => ({ what: 'an address at home', pattern })),
    { what: 'an e-mail address', pattern: mail },
    ...personal
      .filter(({ text }) => text.trim().length > 2)
      .map(({ what, text }) => ({ what, pattern: new RegExp(`(?<![\\p{L}\\p{N}])${escaped(text.trim())}(?![\\p{L}\\p{N}])`, 'giu') })),
  ];
  const source = Buffer.from(contents).toString();
  for (let start = 0, line = 1; start < source.length; line++) {
    const end = source.indexOf('\n', start);
    const text = source.slice(start, end < 0 ? source.length : end);
    if (text)
      for (const { what, pattern } of known) {
        for (const [value] of text.matchAll(pattern)) {
          found.push({ file, line, text: value.slice(0, 100), what });
          if (found.length === 20) return found;
        }
      }
    if (end < 0) break;
    start = end + 1;
  }
  return found;
}

export type PublicFiles = {
  files: Map<string, Uint8Array>;
  /** Files nothing in the theme uses. They stay here. */
  left: string[];
  /** Pictures and sounds that lost what was written into them about their maker. */
  cleaned: string[];
  /** Texts that look like they belong to the person. */
  found: Finding[];
};

/** What of a theme goes public: only what the theme uses, without what files say about the person who made them. */
export function publicFiles(sent: Files, { kind, assets }: Pick<CheckedFolder, 'kind' | 'assets'>, personal: Personal[]): PublicFiles {
  const files = new Map<string, Uint8Array>();
  const [left, cleaned, found]: [string[], string[], Finding[]] = [[], [], []];
  const ogg = assets.find((name) => name.toLowerCase().endsWith('.ogg'));
  if (ogg) found.push({ file: ogg, line: 1, text: 'Ogg comments are shared with the sound.', what: 'possible private comments' });
  for (const [name, contents] of [...sent].sort(([one], [other]) => (one < other ? -1 : 1))) {
    const isText = name === folderFile(kind) || name === `${kind}.css` || /^templates\/[\w.-]+\.html$/.test(name) || isDocumentation(name);
    if (!isText && !assets.includes(name)) {
      left.push(name);
      continue;
    }
    if (isText || /\.svg$/i.test(name)) {
      files.set(name, contents);
      findPersonal(name, contents, personal, found);
      continue;
    }
    const clean = cleaners[name.split('.').at(-1)?.toLowerCase() ?? '']?.(Buffer.from(contents)) ?? contents;
    if (clean.byteLength !== contents.byteLength) cleaned.push(name);
    files.set(name, clean);
  }
  return { files, left, cleaned, found };
}
