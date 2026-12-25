import { sha256Hex } from '@/common/values';
import { writePrivateFile } from '@/common/write-private-file';
import type { CheckedFolder } from '@runtipi/common/schemas/theme/check';
import { formatMessage } from '@runtipi/common/schemas/theme/messages';
import { compareVersions } from '@runtipi/common/schemas/theme/version';
import { type KeyObject, sign } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { type Catalogue, catalogueSchema, type Entry, type StorePicture, signedAs } from './theme-catalogue-schema';
import { checkTheme } from './theme-check';
import { writePackage } from './theme-files';
import { pageOf } from './theme-page';
import { pictureOf } from './theme-pictures';

export function sealCatalogue(catalogue: Catalogue, key: KeyObject) {
  const signed = JSON.stringify(catalogueSchema.assert(catalogue));
  return `${JSON.stringify({ signed, signature: sign(null, Buffer.from(signedAs + signed), key).toString('base64') })}\n`;
}

/** Puts one version with its page and pictures next to the catalogue and lists it there. */
export async function addVersion(
  catalogue: Catalogue,
  directory: string,
  files: Map<string, Uint8Array>,
  about: { orbis?: string; date: string; notes?: string; key?: string },
  checked: CheckedFolder = checkTheme(files),
) {
  if (!checked.ok || checked.kind !== 'theme') throw new Error(checked.messages.map(formatMessage).join('\n') || 'This is not a theme.');
  const page = pageOf(files, checked);
  const { id, name, version, api, engine, contents } = page;
  const { bytes } = writePackage(files);
  const url = `themes/${id}/${id}-${version}.orbis`;
  await fs.mkdir(path.dirname(path.join(directory, url)), { recursive: true });
  await writePrivateFile(path.join(directory, url), bytes);
  const picture = async (file: string): Promise<StorePicture[]> => {
    const data = files.get(file);
    const seen = data && pictureOf(data);
    if (!seen) return [];
    const sha256 = sha256Hex(data);
    const address = `pictures/${sha256}.${seen.type.slice('image/'.length)}`;
    await fs.mkdir(path.join(directory, 'pictures'), { recursive: true });
    await writePrivateFile(path.join(directory, address), data);
    return [{ url: address, bytes: data.byteLength, sha256, width: seen.width, height: seen.height }];
  };
  const [icon] = page.icon ? await picture(page.icon) : [];
  const pictures = (await Promise.all(page.screenshots.map(picture))).flat();
  const { key, ...said } = about;
  const release = { version, api, ...(engine ? { engine } : {}), ...said, package: { url, bytes: bytes.length, sha256: sha256Hex(bytes) } };
  const { publisher, ...words } = page.about;
  const known = catalogue.themes.find((theme) => theme.id === id);
  const versions = [...(known?.versions.filter((entry) => entry.version !== version) ?? []), release];
  const isNewest = versions.every((entry) => compareVersions(entry.version, version) <= 0);
  const entry: Entry =
    known && !isNewest
      ? { ...known, versions }
      : {
          id,
          kind: 'theme',
          name,
          ...words,
          ...(publisher ? { publisher: { ...publisher, ...(key ? { key } : {}) } } : {}),
          ...(icon ? { icon } : {}),
          ...(pictures.length ? { pictures } : {}),
          contents,
          versions,
        };
  catalogue.themes = [...catalogue.themes.filter((theme) => theme.id !== id), entry];
}
