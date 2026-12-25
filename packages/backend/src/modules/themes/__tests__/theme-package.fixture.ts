import type { ThemeStoreService } from '../theme-store.service';
import { crc32, deflateRawSync } from 'node:zlib';
import { writePackage } from '../theme-files';

export function png(width = 4, height = 4, extra = 0) {
  const file = Buffer.alloc(33 + extra);
  file.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
  file.writeUInt32BE(width, 16);
  file.writeUInt32BE(height, 20);
  return file;
}

export function folder(id = 'hills', version = '1.0.0', more: Record<string, string | Uint8Array> = {}) {
  const files: Record<string, string | Uint8Array> = {
    'theme.json': JSON.stringify({ api: 1, id, name: `Theme ${id}`, version, tokens: { accent: '#245edb' } }),
    'theme.css': '[part="wallpaper"] { background: url(assets/hills.png) }',
    'assets/hills.png': png(),
    ...more,
  };
  return new Map(Object.entries(files).map(([path, value]) => [path, typeof value === 'string' ? Buffer.from(value) : value]));
}
export const orbisPackage = (...options: Parameters<typeof folder>) => writePackage(folder(...options)).bytes;

type Entry = { name: string; data?: string | Buffer; mode?: number; deflate?: boolean; claimed?: number; flags?: number };

/** A zip that may say anything, also what no zip program would write. */
export function zip(entries: Entry[]) {
  const parts: Buffer[] = [];
  const directory: Buffer[] = [];
  let at = 0;
  for (const { name, data = '', mode = 0o100644, deflate = false, claimed, flags = 0x800 } of entries) {
    const contents = Buffer.from(data);
    const stored = deflate ? deflateRawSync(contents) : contents;
    const common = Buffer.alloc(26);
    common.writeUInt16LE(20, 0);
    common.writeUInt16LE(flags, 2);
    common.writeUInt16LE(deflate ? 8 : 0, 4);
    common.writeUInt32LE(crc32(contents), 10);
    common.writeUInt32LE(stored.length, 14);
    common.writeUInt32LE(claimed ?? contents.length, 18);
    common.writeUInt16LE(Buffer.byteLength(name), 22);
    const rest = Buffer.alloc(14);
    rest.writeUInt32LE((mode << 16) >>> 0, 6);
    rest.writeUInt32LE(at, 10);
    const local = Buffer.concat([Buffer.from([0x50, 0x4b, 3, 4]), common, Buffer.from(name), stored]);
    directory.push(Buffer.concat([Buffer.from([0x50, 0x4b, 1, 2, 20, 3]), common, rest, Buffer.from(name)]));
    parts.push(local);
    at += local.length;
  }
  const list = Buffer.concat(directory);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(list.length, 12);
  end.writeUInt32LE(at, 16);
  return Buffer.concat([...parts, list, end]);
}
export const asZip = (files: Map<string, Uint8Array>, more: Entry[] = []) =>
  zip([...[...files].map(([name, data]) => ({ name, data: Buffer.from(data), deflate: true })), ...more]);

export const replacing = async (store: ThemeStoreService, id = 'hills') => ({
  replace: (await store.installed()).themes.find((theme) => theme.id === id)?.digest,
});
