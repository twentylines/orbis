import { appUpdateSettings } from './app-update-settings';
import { createMockAppInfo } from '@/tests/helpers/app-mocks';
import { appFormSchema } from '../app-lifecycle/dto/app-lifecycle.dto';
import { randomUUID } from 'node:crypto';
import { beforeEach, expect, it } from 'vitest';
import { migrationHash } from '../backups/app-migration-journal';
import { appMigrationCommitBinding, commitAppMigration, readAppMigrationCommit, verifyAppMigrationCommitReceipt } from './app-migration-commit';
import { migrationSqlFixture } from './app-migration-sql.fixture';

let db: ReturnType<typeof migrationSqlFixture>;

beforeEach(() => {
  db = migrationSqlFixture();
});

it('commits version, the full migration db.ledger and the bound receipt in one serializable transaction', async () => {
  const result = await commitAppMigration(db.database, db.state, 'running', false);
  expect(result.replayed).toBe(false);
  expect(db.current).toMatchObject({ version: 5, status: 'running', migrations_baselined: true, pending_restart: false });
  expect(db.ledger).toEqual([
    { app_id: 1, migration_id: '001-initial' },
    { app_id: 1, migration_id: '002-upgrade' },
  ]);
  expect(db.receipts).toHaveLength(1);
  expect(db.queries[0]).toBe('begin isolation level serializable');
  expect(db.queries.at(-1)).toBe('commit');
  expect(db.queries.findIndex((query) => query.includes('for update'))).toBeLessThan(db.queries.findIndex((query) => query.startsWith('update')));
  expect(result.receipt.operationSha256).toBe(appMigrationCommitBinding(db.state).binding.operationSha256);
});

it('rolls back the version and db.ledger if the receipt cannot be written', async () => {
  db.behavior = 'receipt-failed';
  await expect(commitAppMigration(db.database, db.state, 'running')).rejects.toThrow('verified recovery');
  expect(db.current.version).toBe(4);
  expect(db.ledger).toEqual([{ app_id: 1, migration_id: '001-initial' }]);
  expect(db.receipts).toEqual([]);
  expect(db.queries.at(-1)).toBe('rollback');
});

it('resolves a lost commit reply through the receipt without replaying a single mutation', async () => {
  db.behavior = 'lost-commit';
  await expect(commitAppMigration(db.database, db.state, 'running')).rejects.toThrow('verified recovery');
  expect(db.current.version).toBe(5);
  expect(db.receipts).toHaveLength(1);
  db.behavior = '';
  db.queries = [];
  const receipt = await readAppMigrationCommit(db.database, db.state);
  expect(receipt?.receipt.version).toBe(5);
  const replay = await commitAppMigration(db.database, db.state, 'running');
  expect(replay.replayed).toBe(true);
  expect(db.queries.every((query) => !/^(?:insert|update|delete)/.test(query))).toBe(true);
});

it.each(['created_at', 'version', 'app_name', 'app_store_slug', 'migrations_baselined', 'status'])(
  'refuses changed %s before any mutation',
  async (field) => {
    db.current[field] = field === 'migrations_baselined' ? false : field === 'created_at' || field === 'version' ? 999 : 'different';
    await expect(commitAppMigration(db.database, db.state, 'running')).rejects.toThrow('verified recovery');
    expect(db.queries.some((query) => /^(?:insert|update|delete)/.test(query))).toBe(false);
  },
);

it('refuses migration-history drift and a request without a durable SQL intent', async () => {
  db.ledger.push({ app_id: 1, migration_id: 'unknown' });
  await expect(commitAppMigration(db.database, db.state, 'running')).rejects.toThrow();
  expect(db.queries.some((query) => query.startsWith('update'))).toBe(false);
  db.queries = [];
  db.state.commitAttempted = false;
  await expect(commitAppMigration(db.database, db.state, 'running')).rejects.toThrow();
  expect(db.queries).toEqual([]);
});

it.each(['request', 'stage', 'checkpoint', 'ledger', 'storage', 'process'])(
  'rejects a receipt belonging to a different %s binding',
  async (field) => {
    const first = await commitAppMigration(db.database, db.state, 'running');
    const changed = structuredClone(db.state);
    if (field === 'request') changed.operation.requestId = randomUUID();
    if (field === 'stage') changed.operation.stageId = randomUUID();
    if (field === 'checkpoint' && changed.checkpoint) changed.checkpoint.sha256 = '0'.repeat(64);
    if (field === 'ledger') changed.operation.previousLedger.migrationIds = [];
    if (field === 'storage') changed.storageSha256 = '0'.repeat(64);
    if (field === 'process' && changed.runners[0]) changed.runners[0].containerId = '0'.repeat(64);
    expect(() => verifyAppMigrationCommitReceipt(first.receipt, changed)).toThrow();
  },
);

it('treats a missing receipt as unknown and accepts a valid receipt independent of object key order', async () => {
  expect(await readAppMigrationCommit(db.database, db.state)).toBeUndefined();
  const committed = await commitAppMigration(db.database, db.state, 'running');
  const reordered = Object.fromEntries(Object.entries(committed.receipt).reverse());
  db.state.commitReceiptSha256 = committed.sha256;
  expect(verifyAppMigrationCommitReceipt(reordered, db.state).sha256).toBe(committed.sha256);
  expect(migrationHash(committed.receipt)).toMatch(/^[a-f0-9]{64}$/);
});

it('never recreates a missing db.database receipt after private committed acknowledgement', async () => {
  const first = await commitAppMigration(db.database, db.state, 'running');
  db.state.phase = 'committed';
  db.state.commitReceiptSha256 = first.sha256;
  db.receipts = [];
  db.current.version = 4;
  db.current.status = 'updating';
  db.ledger = [{ app_id: 1, migration_id: '001-initial' }];
  db.queries = [];
  await expect(commitAppMigration(db.database, db.state, 'running')).rejects.toThrow();
  expect(db.queries.some((query) => /^(?:insert|update|delete)/.test(query))).toBe(false);
});

it('does not infer a clean baseline from an empty db.database history', async () => {
  db.state.operation.previousLedger = { baselined: false, migrationIds: [] };
  db.current.migrations_baselined = false;
  db.ledger = [];
  await expect(commitAppMigration(db.database, db.state, 'running')).rejects.toThrow();
  expect(db.queries).toEqual([]);
});

it('atomically saves target settings with the migration db.ledger and acknowledges the exact db.current values', async () => {
  const original = { exposed: true, domain: 'example.test' };
  db.current.config = original;
  db.state.operation.settings = appUpdateSettings(
    createMockAppInfo({ port: 8090 }),
    original,
    appFormSchema.assert({ exposed: false, EXTRA: 'target' }),
  );
  await commitAppMigration(db.database, db.state, 'running', false);
  expect(db.current).toMatchObject({ version: 5, exposed: false, domain: null, port: 8090 });
  expect(await readAppMigrationCommit(db.database, db.state)).toBeDefined();
  db.current.config = { EXTRA: 'newer-setting' };
  await expect(readAppMigrationCommit(db.database, db.state)).rejects.toThrow();
  await expect(commitAppMigration(db.database, db.state, 'running', false)).rejects.toThrow();
  expect(db.queries.filter((query) => query.startsWith('update'))).toHaveLength(1);
});

it('does not overwrite changed source settings while committing a migration', async () => {
  const original = { EXTRA: 'old-setting' };
  db.state.operation.settings = appUpdateSettings(createMockAppInfo({ port: 8090 }), original, appFormSchema.assert({ EXTRA: 'target' }));
  db.current.config = { EXTRA: 'newer-setting' };
  const before = structuredClone(db.current);
  await expect(commitAppMigration(db.database, db.state, 'running', false)).rejects.toThrow();
  expect(db.current).toEqual(before);
  expect(db.receipts).toEqual([]);
  expect(db.queries.some((query) => query.startsWith('update'))).toBe(false);
});
