import { sameJson } from '@/common/values';
import { eq } from 'drizzle-orm';
import type { Database } from '@/core/database/database.module';
import { appMigrationCommit } from '@/core/database/drizzle/schema';
import { lockApp, readMigrationIds, sameApp, serializable, updateLockedApp } from './app-row';
import { migrationFailure, migrationOperationSchema, type MigrationJournalState } from '../backups/app-migration-journal';

/** Rollback may settle only the old status. It never changes version, migration history or forward commit receipts. */
export function migrationRollbackBinding(state: Readonly<MigrationJournalState>) {
  const operation = migrationOperationSchema.assert(state.operation);
  const untouched = ['allocated', 'capturing', 'ready'].includes(state.phase) && state.runners.length === 0 && state.restores.length === 0;
  const restored =
    state.phase === 'restored' &&
    state.restores.at(-1)?.phase === 'committed' &&
    state.checkpoint !== null &&
    /^[a-f0-9]{64}$/.test(state.checkpoint.sha256);
  if (
    !operation.previousLedger.baselined ||
    state.targetWritesPossible !== false ||
    state.commitAttempted !== false ||
    state.commitReceiptSha256 !== null ||
    (!untouched && !restored)
  )
    throw migrationFailure();
  return operation;
}

async function inspect(database: Database, state: Readonly<MigrationJournalState>, status: 'running' | 'stopped') {
  if (!['running', 'stopped'].includes(status)) throw migrationFailure();
  const { appId, appUrn, createdAt, requestId, fromVersion: version, previousLedger } = migrationRollbackBinding(state);
  const current = await lockApp(database, appId);
  const [receipt] = await database.select().from(appMigrationCommit).where(eq(appMigrationCommit.requestId, requestId));
  if (
    receipt ||
    !sameApp(current, { appUrn, createdAt, version, baselined: previousLedger.baselined }) ||
    !['updating', status].includes(current.status) ||
    !sameJson(await readMigrationIds(database, appId), [...previousLedger.migrationIds].sort())
  )
    throw migrationFailure();
  return current;
}

export async function settleMigrationRollback(
  database: Database,
  raw: Readonly<MigrationJournalState>,
  status: 'running' | 'stopped',
  pendingRestart?: true,
) {
  const state = structuredClone(raw);
  try {
    if (pendingRestart !== undefined && pendingRestart !== true) throw migrationFailure();
    migrationRollbackBinding(state);
    return await serializable(database, async (db) => {
      const current = await inspect(db, state, status);
      if (
        (current.status !== status || (pendingRestart && !current.pendingRestart)) &&
        !(await updateLockedApp(db, current, { status, ...(pendingRestart ? { pendingRestart } : {}) }))
      )
        throw migrationFailure();
      return true;
    });
  } catch {
    throw migrationFailure();
  }
}

export async function readMigrationRollback(database: Database, raw: Readonly<MigrationJournalState>, status: 'running' | 'stopped') {
  const state = structuredClone(raw);
  try {
    migrationRollbackBinding(state);
    return await serializable(database, async (db) => (await inspect(db, state, status)).status === status);
  } catch {
    throw migrationFailure();
  }
}
