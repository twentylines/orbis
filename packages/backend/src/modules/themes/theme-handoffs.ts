import { type Github, GithubProblem } from './theme-github';
import { issueOf, refreshIssue, remoteSchema, submitIssue, upload } from './theme-github-issue';
import { absent, readPrivateFile } from '@/common/read-private-file';
import { syncDirectory } from '@/common/sync-directory';
import { SHA256, sha256Hex } from '@/common/values';
import { writePrivateFile } from '@/common/write-private-file';
import { ConflictException, NotFoundException } from '@nestjs/common';
import type { ThemeDelivery, ThemeSent, ThemeSubmission } from '@runtipi/common/schemas/theme/publishing';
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
  'remote?': remoteSchema,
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
    private readonly account?: () => Promise<Github | null>,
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

  private delivery(record: Receipt, problem?: string): ThemeDelivery {
    const remote = record.remote;
    if (remote?.phase === 'sending') return { problem: problem ?? 'GitHub has not confirmed the issue. Check again before resubmitting.' };
    if (remote?.issue && remote.phase === 'sent' && remote.digest === record.digest) return { issue: issueOf(remote), ...(problem && { problem }) };
    return { submission: this.describe(record), ...(problem && { problem }) };
  }

  async waiting(known?: Catalogue): Promise<ThemeSent[]> {
    const records = await this.records();
    const waiting: ThemeSent[] = [];
    let account: Promise<Github | null> | undefined;
    const before = JSON.stringify(records);
    for (const record of records) {
      const { action, id, versions, remote } = record;
      if (record.origin !== this.origin) continue;
      const entry = known?.themes.find((theme) => theme.id === id);
      const done =
        known &&
        versions.every((version) =>
          action === 'publish'
            ? entry?.versions.some((release) => release.version === version && release.package.sha256 === record.packageDigest)
            : reasonFor(known, id, version),
        );
      let problem: string | undefined;
      if (remote && this.account) {
        try {
          account ??= this.account();
          const github = await account;
          if (github?.id === remote.account) {
            if (done) {
              await github.api(`gists/${remote.gist}`, 'DELETE');
              delete record.remote;
            } else await refreshIssue(github, remote);
          }
        } catch (error) {
          if (done && error instanceof GithubProblem && error.code === 404) delete record.remote;
          else problem = error instanceof GithubProblem ? error.message : 'GitHub could not check the issue.';
        }
      }
      if (!done) waiting.push({ action, id, versions, ...this.delivery(record, problem) });
    }
    const after = JSON.stringify(records);
    if (after !== before) await writePrivateFile(this.index, after);
    return waiting;
  }

  private file(digest: string) {
    return path.join(this.directory, `${digest}.zip`);
  }

  async save({ action, id, versions }: ThemeSent, letter: string, bytes?: Buffer): Promise<ThemeDelivery> {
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
    const matches = old.filter((item) => item.origin === this.origin && item.id === id && item.action === action);
    let previous = matches.find((item) => item.versions.join() === versions.join());
    let github: Github | null | undefined;
    let problem: string | undefined;
    try {
      github = await this.account?.();
      if (github) {
        for (const item of previous ? [previous] : matches) {
          const remote = item.remote;
          if (!remote || remote.account !== github.id || remote.status === 'closed') continue;
          await refreshIssue(github, remote);
          if (remote.status === 'needs-changes') {
            previous = item;
            break;
          }
        }
      }
    } catch (error) {
      if (!(error instanceof GithubProblem)) throw error;
      problem = error.message;
    }
    record.remote = previous?.remote;
    let size = zip.length;
    const kept = [record];
    for (const item of old.sort((a, b) => Number(!!b.remote) - Number(!!a.remote))) {
      if (item === previous) continue;
      if (kept.length < maximumThemes && size + item.size <= maximumStored) {
        kept.push(item);
        size += item.size;
      } else if (item.remote) throw new ConflictException('Too many themes are waiting for review. Check their status first.');
    }
    if (await fs.mkdir(this.directory, { recursive: true, mode: 0o700 })) await syncDirectory(path.dirname(this.directory));
    await writePrivateFile(this.file(digest), zip);
    const save = () => writePrivateFile(this.index, JSON.stringify(kept));
    await save();
    for (const name of await fs.readdir(this.directory))
      if (/^[a-f0-9]{64}\.zip$/.test(name) && !kept.some((item) => name === `${item.digest}.zip`))
        await fs.rm(path.join(this.directory, name), { force: true });
    if (!github || problem) return this.delivery(record, problem);
    try {
      const remote = record.remote;
      if (remote) {
        if (remote.account !== github.id) throw new GithubProblem('Connect the GitHub account that opened this issue.');
        if (remote.status === 'closed') throw new GithubProblem('The store closed this issue.');
        if (remote.phase === 'sent' && remote.digest === digest && remote.status !== 'needs-changes') return this.delivery(record);
      }
      if (!remote || remote.digest !== digest || remote.phase === 'sent') record.remote = await upload(github, zip, digest, remote);
      const title = `${id} ${action === 'withdraw' ? 'withdraw' : versions[0]}`;
      if (record.remote) await submitIssue(github, record.remote, title, save);
      return this.delivery(record);
    } catch (error) {
      if (!(error instanceof GithubProblem)) throw error;
      return this.delivery(record, error.message);
    }
  }

  async download(digest: string) {
    if ((await this.records()).some((record) => record.origin === this.origin && record.digest === digest)) {
      const found = await readPrivateFile(this.file(digest), { maximum: attachmentLimit }).catch(absent);
      if (found && sha256Hex(found.bytes) === digest) return found.bytes;
    }
    throw new NotFoundException('Save the theme again to get a new ZIP.');
  }
}
