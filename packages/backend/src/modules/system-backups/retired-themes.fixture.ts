import { sha256Hex } from '@/common/values';
import fs from 'node:fs/promises';
import { backupMetadataBytes } from './backup-crypto';

/** The themes part as releases with theme packs wrote it, with an installed and selected pack. */
export async function writeRetiredThemesPart(destination: string, passphrase: string, desktop: unknown = {}, damage?: (image: Buffer) => void) {
  const image = Buffer.from('retired theme photograph');
  const id = sha256Hex(image);
  const manifest = { formatVersion: 1, catalogue: 'orbis-bundled-v1', id: 'alpine', version: '1.0.0', name: 'Alpine', wallpaper: id };
  const installedAt = '2026-10-01T00:00:00.000Z';
  const header = Buffer.from(
    JSON.stringify({
      version: 1,
      kind: 'themes',
      desktop,
      state: {
        formatVersion: 1,
        selected: { id: 'alpine', version: '1.0.0' },
        installed: [{ manifest, digest: sha256Hex(JSON.stringify(manifest)), installedAt, updatedAt: installedAt, previous: null }],
      },
      themeSettings: {
        formatVersion: 1,
        revision: 2,
        legacyMigration: 'complete',
        settings: { formatVersion: 1, entries: [{ id: 'orbis-builtin', settingsVersion: 1, values: [{ key: 'accent', value: '#123456' }] }] },
      },
      assets: [{ id, bytes: image.length }],
    }),
  );
  damage?.(image);
  const prefix = Buffer.alloc(12);
  prefix.write('ORBISSA1');
  prefix.writeUInt32BE(header.length, 8);
  const encrypted = await backupMetadataBytes(Buffer.concat([prefix, header, image]), passphrase, false);
  await fs.writeFile(destination, encrypted, { mode: 0o600 });
  return { kind: 'themes' as const, id: null, file: destination, bytes: encrypted.length, sha256: sha256Hex(encrypted) };
}
