import { isMissing } from '@/common/read-private-file';
import { sha256Hex } from '@/common/values';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { type } from 'arktype';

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
    await fs.mkdir(this.directory, { recursive: true, mode: 0o700 });
    const temporary = path.join(this.directory, `.journal-${randomUUID()}`);
    try {
      await fs.writeFile(temporary, `${JSON.stringify(value)}\n`, { mode: 0o600, flush: true });
      await fs.rename(temporary, path.join(this.directory, 'active.json'));
    } finally {
      await fs.rm(temporary, { force: true });
    }
  }

  async erasePreferences({ users, accounts }: ResetJournal) {
    const state = path.join(this.dataDir, 'state');
    const targets = [
      ...users.flatMap((id) => [
        ...['desktop', 'onboarding', 'theme-settings'].map((scope) => path.join(state, scope, `${id}.json`)),
        path.join(state, 'widgets', 'places', `${id}.json`),
        path.join(state, 'theme-packs', String(id)),
        path.join(state, 'wallpapers', `${id}.image`),
        path.join(state, 'wallpapers', `${id}.image.saved`),
      ]),
      path.join(state, 'themes'),
      path.join(this.dataDir, '.orbis-onboarding-origin.json'),
      ...(accounts === 'remove'
        ? ['password-change-request', 'agent-keys.json', 'assistant.json', 'assistant', 'widgets'].map((name) => path.join(state, name))
        : []),
    ];
    for (const target of targets) await fs.rm(target, { recursive: true, force: true });
  }
}
