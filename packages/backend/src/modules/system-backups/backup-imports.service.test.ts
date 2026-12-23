import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { mock } from 'vitest-mock-extended';
import type { AuthService } from '../auth/auth.service';
import { BackupImportsService } from './backup-imports.service';
import type { HostBackup, HostBackups } from './host-backups';

it.each([
  ['restored', null, 'validated'],
  [undefined, null, 'pending'],
  [undefined, 'Made by a newer Orbis.', 'pending'],
  ['restored', 'Made by a newer Orbis.', 'pending'],
] as const)('with a trial restore %s and refusal %s calls the database %s', async (database, refused, expected) => {
  const host = mock<HostBackups>();
  const summary = { created: 1, orbis: '0.9.15', runtipi: '4.13.0', architecture: 'amd64', media: false, apps: [], volumes: [] };
  const backup = {
    id: randomUUID(),
    origin: 'brought',
    state: 'ready',
    openUntil: Date.now() + 60_000,
    review: { summary, files: 1, bytes: 1, seal: 'a'.repeat(64), refused, database },
  } as unknown as HostBackup;
  host.list.mockResolvedValue({ hours: 24, revision: 1, restore: null, backups: [backup] });
  const { jobs } = await new BackupImportsService(host, mock<AuthService>()).list();
  expect(jobs).toMatchObject([{ status: 'reviewed', review: { databaseValidation: expected, compatibility: { compatible: refused === null } } }]);
});
