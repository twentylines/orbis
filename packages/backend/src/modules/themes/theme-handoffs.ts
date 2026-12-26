import { absent, readPrivateFile } from '@/common/read-private-file';
import { SHA256, sha256Hex } from '@/common/values';
import { writePrivateFile } from '@/common/write-private-file';
import { NotFoundException } from '@nestjs/common';
import type { ThemeSent, ThemeSubmission } from '@runtipi/common/schemas/theme/publishing';
import { type } from 'arktype';
import fs from 'node:fs/promises';
import path from 'node:path';
import { type Catalogue, reasonFor } from './theme-catalogue-schema';
import { maximumStored, maximumThemes, themeIdSchema, versionSchema } from './theme-schemas';
import { attachmentLimit, submissionZip } from './theme-submission';

const receipt = type({
  action: "'publish' | 'withdraw'",
  id: themeIdSchema,
  versions: versionSchema.array().atMostLength(200),
  digest: SHA256,
  'packageDigest?': SHA256,
  at: 'number.integer > 0',
  size: 'number.integer > 0',
  origin: SHA256,
});
type Receipt = typeof receipt.infer;

export class ThemeHandoffs {
  private readonly index: string;
  private readonly origin: string;

  constructor(
    private readonly directory: string,
    private readonly repository: string,
    store: string,
    publisher: string,
  ) {
    this.index = path.join(directory, 'sent.json');
    this.origin = sha256Hex(JSON.stringify([repository, store, publisher]));
  }

  private async records() {
    const found = await readPrivateFile(this.index, { maximum: 512 * 1024 }).catch(absent);
    return found ? receipt.array().atMostLength(maximumThemes).assert(JSON.parse(found.bytes.toString())) : [];
  }

  private describe({ action, id, versions, digest, at }: Receipt): ThemeSubmission {
    const title = encodeURIComponent(`${id} ${action === 'withdraw' ? 'withdraw' : versions[0]}`);
    return {
      digest,
      at,
      download: `/api/themes/publishing/files/${digest}`,
      submit: `https://github.com/${this.repository}/issues/new?template=theme.yml&title=${title}`,
    };
  }

  async waiting(known?: Catalogue): Promise<ThemeSent[]> {
    return (await this.records()).flatMap((record) => {
      const { action, id, versions } = record;
      if (record.origin !== this.origin) return [];
      const entry = known?.themes.find((theme) => theme.id === id);
      if (
        known &&
        versions.every((version) =>
          action === 'publish'
            ? entry?.versions.some((release) => release.version === version && release.package.sha256 === record.packageDigest)
            : reasonFor(known, id, version),
        )
      )
        return [];
      return [{ action, id, versions, submission: this.describe(record) }];
    });
  }

  private file(digest: string) {
    return path.join(this.directory, `${digest}.zip`);
  }

  async save({ action, id, versions }: ThemeSent, letter: string, bytes?: Buffer) {
    const zip = submissionZip(letter, bytes);
    const digest = sha256Hex(zip);
    const record: Receipt = {
      action,
      id,
      versions,
      digest,
      ...(bytes ? { packageDigest: sha256Hex(bytes) } : {}),
      at: Date.now(),
      size: zip.length,
      origin: this.origin,
    };
    const old = await this.records();
    let size = zip.length;
    const kept = [record];
    for (const item of old) {
      if (item.origin === this.origin && item.id === id && item.action === action && item.versions.join() === versions.join()) continue;
      if (kept.length < maximumThemes && size + item.size <= maximumStored) {
        kept.push(item);
        size += item.size;
      }
    }
    await fs.mkdir(this.directory, { recursive: true, mode: 0o700 });
    await writePrivateFile(this.file(digest), zip);
    await writePrivateFile(this.index, JSON.stringify(kept));
    for (const name of await fs.readdir(this.directory))
      if (/^[a-f0-9]{64}\.zip$/.test(name) && !kept.some((item) => name === `${item.digest}.zip`))
        await fs.rm(path.join(this.directory, name), { force: true });
    return { submission: this.describe(record) };
  }

  async download(digest: string) {
    if ((await this.records()).some((record) => record.origin === this.origin && record.digest === digest)) {
      const found = await readPrivateFile(this.file(digest), { maximum: attachmentLimit }).catch(absent);
      if (found && sha256Hex(found.bytes) === digest) return found.bytes;
    }
    throw new NotFoundException('Save the theme again to get a new ZIP.');
  }
}
