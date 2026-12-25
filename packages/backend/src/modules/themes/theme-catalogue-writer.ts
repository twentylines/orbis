import { sha256Hex } from '@/common/values';
import { writePrivateFile } from '@/common/write-private-file';
import type { CheckedFolder } from '@runtipi/common/schemas/theme/check';
import { formatMessage } from '@runtipi/common/schemas/theme/messages';
import { compareVersions } from '@runtipi/common/schemas/theme/version';
import { type KeyObject, sign } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { type Catalogue, catalogueSchema, type Entry, maximumCatalogue, type StorePicture, signedAs } from './theme-catalogue-schema';
import { checkTheme } from './theme-check';
import { writePackage } from './theme-files';
import { pageOf } from './theme-page';
import { pictureOf } from './theme-pictures';

export class DeskRefusal extends Error {}

const withdrawalReserve = 64 * 1024;
const envelope = (signed: string, signature: string) => `${JSON.stringify({ signed, signature })}\n`;

function checkedText(catalogue: Catalogue, reserve = 0) {
  if (!catalogueSchema.allows(catalogue))
    throw new DeskRefusal('This change would make the theme list unreadable. Check the page and the number of versions.');
  const signed = JSON.stringify(catalogue);
  // A base64 Ed25519 signature always takes 88 bytes, including when the check runs without a key.
  if (Buffer.byteLength(envelope(signed, 'x'.repeat(88))) > maximumCatalogue - reserve)
    throw new DeskRefusal('The theme list is full. Make room in the catalogue before trying again.');
  return signed;
}

export function checkChange(catalogue: Catalogue, publishing = false) {
  checkedText({ ...catalogue, issue: catalogue.issue + 1 }, publishing ? withdrawalReserve : 0);
}

export function sealCatalogue(catalogue: Catalogue, key: KeyObject) {
  const signed = checkedText(catalogue);
  return envelope(signed, sign(null, Buffer.from(signedAs + signed), key).toString('base64'));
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
  const outputs = new Map<string, Uint8Array>([[url, bytes]]);
  const picture = (file: string): StorePicture[] => {
    const data = files.get(file);
    const seen = data && pictureOf(data);
    if (!seen) return [];
    const sha256 = sha256Hex(data);
    const address = `pictures/${sha256}.${seen.type.slice('image/'.length)}`;
    outputs.set(address, data);
    return [{ url: address, bytes: data.byteLength, sha256, width: seen.width, height: seen.height }];
  };
  const [icon] = page.icon ? picture(page.icon) : [];
  const pictures = page.screenshots.flatMap(picture);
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
  const themes = [...catalogue.themes.filter((theme) => theme.id !== id), entry];
  checkChange({ ...catalogue, themes }, true);
  for (const [address, data] of outputs) {
    const file = path.join(directory, address);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await writePrivateFile(file, data);
  }
  catalogue.themes = themes;
}
