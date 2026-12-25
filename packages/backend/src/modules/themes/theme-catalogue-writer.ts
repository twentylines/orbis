import { createPublicKey, type KeyObject, sign } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { sha256Hex } from '@/common/values';
import { checkFolder } from '@runtipi/common/schemas/theme/check';
import { formatMessage } from '@runtipi/common/schemas/theme/messages';
import { type Catalogue, catalogueSchema, signedAs } from './theme-catalogue.service';
import { writePackage } from './theme-files';
import { themeOf } from './theme-store.service';

/** What a server needs to recognise this store: ORBIS_THEME_CATALOGUE_KEY. */
export const publicKeyText = (key: KeyObject) => createPublicKey(key).export({ format: 'der', type: 'spki' }).subarray(-32).toString('base64');

export function sealCatalogue(catalogue: Catalogue, key: KeyObject) {
  const signed = JSON.stringify(catalogueSchema.assert(catalogue));
  return `${JSON.stringify({ signed, signature: sign(null, Buffer.from(signedAs + signed), key).toString('base64') })}\n`;
}

/** Packs a folder next to the catalogue and lists it there. */
export async function addVersion(
  catalogue: Catalogue,
  directory: string,
  files: Map<string, Uint8Array>,
  about: { orbis: string; date: string; notes?: string },
) {
  const checked = checkFolder(files);
  const manifest = themeOf(checked);
  if (!checked.ok || !manifest) throw new Error(checked.messages.map(formatMessage).join('\n') || 'This is not a theme.');
  const { id, name, version, api, author, licence, description } = manifest;
  const { bytes } = writePackage(files);
  const url = `${id}-${version}.orbis`;
  await fs.writeFile(path.join(directory, url), bytes);
  const known = catalogue.themes.find((theme) => theme.id === id);
  const release = { version, api, ...about, package: { url, bytes: bytes.length, sha256: sha256Hex(bytes) } };
  catalogue.themes = [
    ...catalogue.themes.filter((theme) => theme.id !== id),
    {
      id,
      kind: 'theme',
      name,
      ...(author ? { author: author.name } : {}),
      ...(licence ? { licence } : {}),
      ...(description ? { description } : {}),
      versions: [...(known?.versions.filter((entry) => entry.version !== version) ?? []), release],
    },
  ];
}
