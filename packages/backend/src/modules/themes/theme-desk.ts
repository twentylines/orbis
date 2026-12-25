import { KeyedQueue } from '@/common/keyed-queue';
import { absent } from '@/common/read-private-file';
import { sha256Hex } from '@/common/values';
import { writePrivateFile } from '@/common/write-private-file';
import { compareVersions } from '@runtipi/common/schemas/theme/version';
import { createPrivateKey, type KeyObject } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { type Catalogue, catalogueSchema, envelopeSchema, reasonFor } from './theme-catalogue-schema';
import { addVersion, sealCatalogue } from './theme-catalogue-writer';
import { checkTheme, themeOf } from './theme-check';
import { PackageProblem, readPackage } from './theme-files';
import { type Publish, publicKeyText, readLetter, type Withdraw } from './theme-publication';

/** Why a store does not take something, in words for the person who sent it. */
export class DeskRefusal extends Error {}

const queue = new KeyedQueue();
export const LIST = 'catalogue.json';
export const KEY = 'test-key.pem';

export async function readCatalogueFile(file: string): Promise<Catalogue> {
  const found = await fs.readFile(file, 'utf8').catch(absent);
  if (found === null) return { version: 1, issue: 0, themes: [], withdrawn: [] };
  return catalogueSchema.assert(JSON.parse(envelopeSchema.assert(JSON.parse(found)).signed));
}

/** The side of the store that takes themes, here for a folder of this computer. It believes nothing that it was sent. */
export class ThemeDesk {
  readonly keyText: string;
  private constructor(
    private readonly directory: string,
    private readonly key: KeyObject,
  ) {
    this.keyText = publicKeyText(key);
  }

  /** Only a folder that also holds the key of the store can take themes. */
  static async open(directory: string) {
    const key = await fs.readFile(path.join(directory, KEY)).catch(absent);
    return key && new ThemeDesk(directory, createPrivateKey(key));
  }

  private change(work: (catalogue: Catalogue) => Promise<unknown>) {
    return queue.run(this.directory, async () => {
      const file = path.join(this.directory, LIST);
      const catalogue = await readCatalogueFile(file);
      await work(catalogue);
      catalogue.issue++;
      await writePrivateFile(file, sealCatalogue(catalogue, this.key));
    });
  }

  async receive(letter: string, bytes?: Buffer) {
    const read = readLetter(letter);
    if (!read) throw new DeskRefusal('The signature is not right.');
    const { statement, key } = read;
    if (statement.store !== this.keyText) throw new DeskRefusal('This was written for another store.');
    if (statement.action === 'withdraw') return this.withdraw(statement, key);
    if (!bytes) throw new DeskRefusal('The theme itself is missing.');
    return this.publish(statement, key, bytes);
  }

  private async publish({ id, version, sha256, bytes: size, notes }: Publish, key: string, bytes: Buffer) {
    if (bytes.length !== size || sha256Hex(bytes) !== sha256) throw new DeskRefusal('The theme arrived damaged. Send it again.');
    const files = await readPackage(bytes).catch((error) => {
      throw error instanceof PackageProblem ? new DeskRefusal(error.message) : error;
    });
    const checked = checkTheme(files);
    const manifest = themeOf(checked);
    const [first] = checked.messages.filter(({ level }) => level === 'error');
    if (!checked.ok || !manifest) throw new DeskRefusal(first ? `${first.message} ${first.fix}` : 'This is not a theme.');
    if (manifest.id !== id || manifest.version !== version) throw new DeskRefusal('The theme is another one than the signed one.');
    if (!manifest.licence || !manifest.author) throw new DeskRefusal('A public theme needs a licence and an author.');
    await this.change(async (catalogue) => {
      const refusal = refusalFor(catalogue, id, version, key);
      if (refusal) throw new DeskRefusal(refusal);
      const date = new Date().toISOString().slice(0, 10);
      await addVersion(catalogue, this.directory, files, { date, key, ...(notes ? { notes } : {}) }, checked);
    });
  }

  private async withdraw({ id, versions, reason }: Withdraw, key: string) {
    await this.change(async (catalogue) => {
      const entry = catalogue.themes.find((theme) => theme.id === id);
      if (entry?.publisher?.key !== key) throw new DeskRefusal('Only its publisher can withdraw a theme.');
      const known = versions.filter((version) => entry.versions.some((release) => release.version === version) && !reasonFor(catalogue, id, version));
      if (!known.length) throw new DeskRefusal('These versions are not public.');
      catalogue.withdrawn.push({ id, versions: known, reason });
    });
  }
}

/** Why this key cannot publish this version. The server asks the same before it sends anything. */
export function refusalFor(catalogue: Catalogue, id: string, version: string, key: string | null): string | null {
  const entry = catalogue.themes.find((theme) => theme.id === id);
  const stopped = catalogue.withdrawn.find((withdrawal) => withdrawal.id === id && !withdrawal.versions);
  if (stopped) return `The store withdrew this theme: ${stopped.reason}`;
  if (!entry) return null;
  if (!key || entry.publisher?.key !== key) return `Somebody else already published a theme with the id "${id}". Choose another id.`;
  const newest =
    entry.versions
      .map((release) => release.version)
      .sort(compareVersions)
      .at(-1) ?? '';
  return compareVersions(version, newest) > 0 ? null : `Version ${newest} is already public. Give this one a higher version.`;
}
