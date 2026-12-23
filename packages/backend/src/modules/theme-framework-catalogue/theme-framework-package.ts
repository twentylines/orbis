import { sha256Hex } from '@/common/values';
import { readTarArchive, type TarEntry } from '@/core/archive/tar-metadata';
import type { ThemeFrameworkCatalogue } from '@runtipi/common/schemas/theme-framework-catalogue';
import type { FrameworkAsset, ThemeFrameworkDocument } from '@runtipi/common/schemas/theme-framework-contract';
import { validateThemeFrameworkDocument } from '@runtipi/common/schemas/theme-framework-validation';
import { imageDimensionsFromData } from 'image-dimensions';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';
import { crc32 } from 'node:zlib';
import { openPromise } from 'yauzl';
import { verifyFrameworkMedia } from './theme-framework-media';

export type CatalogueTheme = ThemeFrameworkCatalogue['themes'][number];
export type FrameworkAssetSink = (asset: FrameworkAsset, data: Buffer) => Promise<void>;
const MANIFEST = 'theme.json';
const MANIFEST_BYTES = 512 * 1024;
const MAX_ENTRIES = 641;
const MIME_TYPES = { png: 'image/png', jpeg: 'image/jpeg', webp: 'image/webp' } as const;
const invalid = () => new Error('The theme package could not be verified.');

export async function downloadFrameworkPackage(theme: CatalogueTheme, file: string, signal: AbortSignal) {
  const { url, bytes, sha256 } = theme.package;
  const options = { redirect: 'manual', signal, headers: { Accept: 'application/octet-stream' } } as const;
  let response = await fetch(url, options);
  if ([301, 302, 303, 307, 308].includes(response.status)) {
    const location = response.headers.get('location');
    if (response.body) await response.body.cancel();
    if (!location) throw invalid();
    const cdn = new URL(location, url);
    if (
      !['https://release-assets.githubusercontent.com', 'https://objects.githubusercontent.com'].includes(cdn.origin) ||
      cdn.username ||
      cdn.password ||
      cdn.hash
    )
      throw invalid();
    response = await fetch(cdn, options);
  }
  const length = response.headers.get('content-length');
  const encoding = response.headers.get('content-encoding');
  if (response.status !== 200 || !response.body || (length !== null && length !== String(bytes)) || (encoding && encoding !== 'identity')) {
    if (response.body) await response.body.cancel();
    throw invalid();
  }

  const reader = response.body.getReader();
  const hash = createHash('sha256');
  let received = 0;
  let complete = false;
  try {
    const handle = await fs.open(file, 'wx', 0o600);
    try {
      while (true) {
        const chunk = await reader.read();
        signal.throwIfAborted();
        if (chunk.done) {
          complete = true;
          break;
        }
        received += chunk.value.byteLength;
        if (received > bytes) throw invalid();
        hash.update(chunk.value);
        await handle.writeFile(chunk.value);
      }
      if (received !== bytes || hash.digest('hex') !== sha256) throw invalid();
    } finally {
      await handle.close();
    }
  } finally {
    if (!complete) void reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

function readManifest(data: Buffer, theme: CatalogueTheme) {
  const result = validateThemeFrameworkDocument(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(data)));
  if (!result.valid) throw invalid();
  const { document } = result;
  const releases = (values: string[]) => JSON.stringify(values.map((value) => value.replace(/^v/, '')).sort());
  const revisions = (values: number[]) => JSON.stringify([...values].sort((a, b) => a - b));
  if (
    document.id !== theme.id ||
    document.version !== theme.version ||
    document.name !== theme.name ||
    document.requires.api !== theme.requires.api ||
    releases(document.requires.releases) !== releases(theme.requires.releases) ||
    revisions(document.supportsUiRevisions) !== revisions(theme.supportsUiRevisions)
  )
    throw invalid();
  return document;
}

function expectedDirectories(assets: FrameworkAsset[]) {
  const directories = new Set<string>();
  for (const asset of assets) {
    const parts = asset.path.split('/');
    for (let index = 1; index < parts.length; index++) directories.add(`${parts.slice(0, index).join('/')}/`);
  }
  return directories;
}

function verifyAssetEnvelope(asset: FrameworkAsset, data: Buffer) {
  if (sha256Hex(data) !== asset.sha256) throw invalid();
  if ('width' in asset) {
    const image = imageDimensionsFromData(data);
    if (
      !image ||
      !(image.type in MIME_TYPES) ||
      MIME_TYPES[image.type as keyof typeof MIME_TYPES] !== asset.mime ||
      image.width !== asset.width ||
      image.height !== asset.height
    )
      throw invalid();
    return;
  }
  const signature = (start: number, end: number) => data.toString('latin1', start, end);
  let matches: boolean;
  switch (asset.mime) {
    case 'font/woff2':
      matches = data.length >= 48 && signature(0, 4) === 'wOF2' && data.readUInt32BE(8) === data.length;
      break;
    case 'audio/wav':
      matches = data.length >= 12 && signature(0, 4) === 'RIFF' && signature(8, 12) === 'WAVE' && data.readUInt32LE(4) + 8 === data.length;
      break;
    case 'audio/ogg':
      matches = data.length >= 27 && signature(0, 4) === 'OggS' && data[4] === 0;
      break;
    case 'audio/mpeg':
      matches = data.length >= 4 && (signature(0, 3) === 'ID3' || (data[0] === 255 && ((data[1] ?? 0) & 224) === 224));
      break;
  }
  if (!matches) throw invalid();
}

async function inspectZip(
  file: string,
  signal: AbortSignal,
  onEntry: (entry: TarEntry) => void,
  onData: (chunk: Buffer) => void,
  onEntryEnd: () => Promise<void>,
) {
  signal.throwIfAborted();
  const archive = await openPromise(file, { autoClose: false, strictFileNames: true });
  try {
    if (archive.entryCount < 1 || archive.entryCount > MAX_ENTRIES) throw invalid();
    const entries = [];
    for await (const item of archive.eachEntry()) {
      signal.throwIfAborted();
      entries.push(item);
    }
    const manifestIndex = entries.findIndex(({ fileName }) => fileName === MANIFEST);
    if (manifestIndex < 0) throw invalid();
    const [manifest] = entries.splice(manifestIndex, 1);
    if (!manifest) throw invalid();
    for (const item of [manifest, ...entries]) {
      signal.throwIfAborted();
      const directory = item.fileName.endsWith('/');
      const unixType = (item.externalFileAttributes >>> 16) & 0o170000;
      const dosDirectory = (item.externalFileAttributes & 0x10) !== 0;
      if (
        (unixType !== 0 && unixType !== (directory ? 0o040000 : 0o100000)) ||
        (dosDirectory && !directory) ||
        (directory && item.uncompressedSize !== 0) ||
        item.isEncrypted() ||
        (item.compressionMethod !== 0 && item.compressionMethod !== 8)
      )
        throw invalid();
      onEntry({ path: item.fileName, type: directory ? 'd' : '-', size: item.uncompressedSize });
      const local = await archive.readLocalFileHeaderPromise(item);
      if (
        !local.fileName.equals(Buffer.from(item.fileName)) ||
        local.compressionMethod !== item.compressionMethod ||
        local.generalPurposeBitFlag !== item.generalPurposeBitFlag
      )
        throw invalid();
      let checksum = 0;
      const stream = await archive.openReadStreamPromise(item);
      await pipeline(
        stream,
        async (chunks: AsyncIterable<Buffer>) => {
          for await (const chunk of chunks) {
            onData(chunk);
            checksum = crc32(chunk, checksum);
          }
        },
        { signal },
      );
      if (item.crc32 !== checksum) throw invalid();
      await onEntryEnd();
    }
  } finally {
    const closed = once(archive, 'close');
    archive.close();
    await closed;
  }
}

export async function inspectFrameworkArchive(file: string, theme: CatalogueTheme, signal: AbortSignal, acceptAsset?: FrameworkAssetSink) {
  let document: ThemeFrameworkDocument | undefined;
  let entry: { data: Buffer; offset: number; asset?: FrameworkAsset } | undefined;
  let directories: Set<string> | undefined;
  const assets = new Map<string, FrameworkAsset>();
  const onEntry = ({ path, type, size }: TarEntry) => {
    if (!document) {
      if (path !== MANIFEST || type !== '-' || size < 1 || size > MANIFEST_BYTES) throw invalid();
      entry = { data: Buffer.alloc(size), offset: 0 };
      return;
    }
    if (type === 'd') {
      if (!directories?.delete(path)) throw invalid();
      return;
    }
    const asset = assets.get(path);
    if (type !== '-' || !asset || asset.bytes !== size) throw invalid();
    assets.delete(path);
    entry = { data: Buffer.alloc(size), offset: 0, asset };
  };
  const onData = (chunk: Buffer) => {
    if (!entry || entry.offset + chunk.length > entry.data.length) throw invalid();
    entry.offset += chunk.copy(entry.data, entry.offset);
  };
  const onEntryEnd = async () => {
    if (!entry) return;
    if (entry.offset !== entry.data.length) throw invalid();
    if (entry.asset) {
      verifyAssetEnvelope(entry.asset, entry.data);
      await verifyFrameworkMedia(entry.asset, entry.data, signal);
      signal.throwIfAborted();
      await acceptAsset?.(entry.asset, entry.data);
    } else {
      document = readManifest(entry.data, theme);
      directories = expectedDirectories(document.assets);
      for (const asset of document.assets) assets.set(asset.path, asset);
    }
    entry = undefined;
  };
  if (theme.package.url.endsWith('.zip')) {
    await inspectZip(file, signal, onEntry, onData, onEntryEnd);
  } else {
    await readTarArchive(file, true, signal, {
      strict: true,
      ustarOnly: true,
      maxEntries: MAX_ENTRIES,
      maxExpandedBytes: 66 * 1024 * 1024,
      collectEntries: false,
      onEntry: async (item) => onEntry(item),
      onData: async (chunk) => onData(chunk),
      onEntryEnd,
    });
  }
  if (!document || assets.size) throw invalid();
  return document;
}
