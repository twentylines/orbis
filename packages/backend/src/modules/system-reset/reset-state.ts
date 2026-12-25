import { isMissing, readPrivateFile } from '@/common/read-private-file';
import { syncDirectory } from '@/common/sync-directory';
import { writePrivateFile } from '@/common/write-private-file';
import { sha256Hex } from '@/common/values';
import fs from 'node:fs/promises';
import path from 'node:path';
import { type } from 'arktype';
import files from './reset-files.json';

export type ResetAccounts = 'keep' | 'remove';

const journalSchema = type({
  version: '1',
  id: 'string.uuid',
  accounts: "'keep' | 'remove'",
  users: 'number.integer > 0[]',
  'eraseApps?': type({ id: 'number.integer > 0', urn: 'string > 0' }).array(),
  phase: "'prepared' | 'preferences' | 'accounts' | 'complete' | 'recovery'",
  createdAt: 'number.integer > 0',
});
export type ResetJournal = typeof journalSchema.infer;

export function resetActionBinding(accounts: ResetAccounts, eraseApps = false) {
  const scope = eraseApps ? 'erase-managed-apps-and-data' : 'apps-and-data-preserved';
  return sha256Hex(`orbis-reset-v1\n${accounts}\n${scope}`);
}

/** What the operator confirmed. It outlives a restart, so an interrupted reset can finish. */
export class ResetState {
  private readonly directory: string;
  constructor(private readonly dataDir: string) {
    this.directory = path.join(dataDir, 'state', 'orbis-reset');
  }

  async read(): Promise<ResetJournal | null> {
    try {
      const value = journalSchema(JSON.parse(await fs.readFile(path.join(this.directory, 'active.json'), 'utf8')));
      return value instanceof type.errors ? null : value;
    } catch (error) {
      if (isMissing(error) || error instanceof SyntaxError) return null;
      throw error;
    }
  }

  async save(value: ResetJournal) {
    if (await fs.mkdir(this.directory, { recursive: true, mode: 0o700 })) await syncDirectory(path.dirname(this.directory));
    await writePrivateFile(path.join(this.directory, 'active.json'), `${JSON.stringify(value)}\n`);
  }

  async keepAccounts() {
    const current = path.join(this.dataDir, 'state/auth/recovery.json');
    const saved = await readPrivateFile(current, { maximum: 256 * 1024 }).catch((error) => {
      if (!isMissing(error)) throw error;
    });
    if (saved && JSON.parse(saved.bytes.toString()).operators?.length)
      await writePrivateFile(path.join(this.directory, 'earlier-accounts.json'), saved.bytes);
  }

  async forgetAccounts() {
    try {
      await fs.unlink(path.join(this.directory, 'earlier-accounts.json'));
      await syncDirectory(this.directory);
    } catch (error) {
      if (!isMissing(error)) throw error;
    }
  }

  async erasePreferences({ users, accounts }: ResetJournal) {
    const state = path.join(this.dataDir, 'state');
    const names = [
      ...files.always,
      ...users.flatMap((id) => files.perAccount.map((name) => name.replace('{id}', String(id)))),
      ...(accounts === 'remove' ? files.withAccounts : []),
    ];
    const targets = [path.join(this.dataDir, '.orbis-onboarding-origin.json'), ...names.map((name) => path.join(state, name))];
    for (const target of targets) await fs.rm(target, { recursive: true, force: true });
  }
}
