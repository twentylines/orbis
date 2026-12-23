import { randomUUID } from 'node:crypto';
import { beforeEach, expect, it } from 'vitest';
import { migrationRollbackBinding, settleMigrationRollback, readMigrationRollback } from './app-migration-rollback';
import { migrationSqlFixture } from './app-migration-sql.fixture';

let db: ReturnType<typeof migrationSqlFixture>;
const rows = () => ({ current: db.current, ledger: db.ledger, receipts: db.receipts });

beforeEach(() => {
  db = migrationSqlFixture({
    phase: 'restored',
    targetWritesPossible: false,
    commitAttempted: false,
    restores: [{ id: randomUUID(), phase: 'committed' }],
  });
});

it('settles only the old status inside a serializable locked transaction, preserving version/history/receipt absence', async () => {
  const beforeLedger = structuredClone(db.ledger);
  expect(await settleMigrationRollback(db.database, db.state, 'running')).toBe(true);
  expect(db.current.status).toBe('running');
  expect(db.current.version).toBe(4);
  expect(db.current.pending_restart).toBe(true);
  expect(db.ledger).toEqual(beforeLedger);
  expect(db.receipts).toEqual([]);
  expect(db.queries.filter((sql) => /^(insert|delete)/.test(sql))).toEqual([]);
  expect(db.queries.find((sql) => sql.startsWith('update'))?.split(' where ')[0]).not.toContain('"version" =');
  expect(await readMigrationRollback(db.database, db.state, 'running')).toBe(true);
});
it('accepts a db.current old status as positive reconciliation without rewriting it', async () => {
  db.current.status = 'running';
  expect(await settleMigrationRollback(db.database, db.state, 'running')).toBe(true);
  expect(db.queries.filter((sql) => sql.startsWith('update'))).toEqual([]);
});
it('keeps a newer restart-needed preference and only raises that flag when requested', async () => {
  db.current.pending_restart = false;
  await settleMigrationRollback(db.database, db.state, 'stopped', true);
  expect(db.current.pending_restart).toBe(true);
  expect(db.current.status).toBe('stopped');
  expect(db.current.version).toBe(4);
});
it('reconciles a lost status commit reply from db.current matching old rows without another status write', async () => {
  db.behavior = 'lost-commit';
  await expect(settleMigrationRollback(db.database, db.state, 'running')).rejects.toThrow();
  expect(db.current.status).toBe('running');
  db.behavior = '';
  const writes = db.queries.filter((sql) => sql.startsWith('update')).length;
  expect(await readMigrationRollback(db.database, db.state, 'running')).toBe(true);
  expect(await settleMigrationRollback(db.database, db.state, 'running')).toBe(true);
  expect(db.queries.filter((sql) => sql.startsWith('update'))).toHaveLength(writes);
});
it.each(['target', 'sql', 'receipt', 'unrestored', 'unknown-ledger'] as const)('rejects %s authority before any SQL', async (fault) => {
  if (fault === 'target') db.state.targetWritesPossible = true;
  if (fault === 'sql') db.state.commitAttempted = true;
  if (fault === 'receipt') db.state.commitReceiptSha256 = '0'.repeat(64);
  if (fault === 'unrestored') db.state.phase = 'recovery-required';
  if (fault === 'unknown-ledger') db.state.operation.previousLedger.baselined = false;
  await expect(settleMigrationRollback(db.database, db.state, 'running')).rejects.toThrow();
  expect(db.queries.filter((sql) => sql.startsWith('update'))).toEqual([]);
});
it.each(['id', 'created_at', 'app_name', 'app_store_slug', 'version', 'migrations_baselined', 'status', 'ledger', 'forward-receipt'] as const)(
  'refuses changed %s without changing SQL state',
  async (fault) => {
    if (fault === 'ledger') db.ledger = [{ app_id: 1, migration_id: 'unexpected' }];
    else if (fault === 'forward-receipt') db.receipts = [{ request_id: db.state.operation.requestId }];
    else
      db.current[fault] =
        fault === 'migrations_baselined' ? false : typeof db.current[fault] === 'number' ? Number(db.current[fault]) + 1 : 'foreign';
    const before = structuredClone(rows());
    await expect(settleMigrationRollback(db.database, db.state, 'running')).rejects.toThrow();
    expect(rows()).toEqual(before);
    expect(db.queries.filter((sql) => sql.startsWith('update'))).toEqual([]);
  },
);
it.each(['allocated', 'capturing', 'ready'] as const)('permits %s preparation only when no runner or restore could have written data', (phase) => {
  db.state.phase = phase;
  db.state.runners = [];
  db.state.restores = [];
  expect(migrationRollbackBinding(db.state)).toMatchObject({ requestId: db.state.operation.requestId });
  db.state.runners = [
    {
      migrationId: '002-upgrade',
      nonce: '5'.repeat(32),
      name: 'orbis-migration-' + '6'.repeat(32) + '-' + '5'.repeat(12),
      specSha256: '7'.repeat(64),
      containerId: null,
      phase: 'create-intent',
      exitCode: null,
      terminalSha256: null,
    },
  ];
  expect(() => migrationRollbackBinding(db.state)).toThrow();
});
