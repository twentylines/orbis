import { sameJson, SHA256, UUID_V4 } from '@/common/values';
import { matchesAppUpdateSettings } from './app-update-settings';
import { type } from 'arktype';
import { eq } from 'drizzle-orm';
import type { Database } from '@/core/database/database.module';
import { type app, appMigration, appMigrationCommit } from '@/core/database/drizzle/schema';
import type { MigrationJournalState } from '../backups/app-migration-journal';
import { migrationFailure, migrationHash, migrationOperationSchema } from '../backups/app-migration-journal';
import { lockApp, readMigrationIds, sameApp, serializable, updateLockedApp } from './app-row';
import { appMigrationLedgerSchema } from './app-migration-ledger';

const hash = type(SHA256);
const uuid = type(UUID_V4);
const receiptSchema = type({
  requestId: uuid,
  appId: 'number.integer > 0 & number <= 2147483647',
  stageId: uuid,
  operationSha256: hash,
  ledgerSha256: hash,
  version: '0 <= number.integer <= 2147483647',
  committedAt: '0 <= number.integer <= 2147483647',
}).onUndeclaredKey('reject');
/** Only a persisted commit intent may reach the transaction. The command must verify target health first. */
export function appMigrationCommitBinding(raw: Readonly<MigrationJournalState>) {
  const state = structuredClone(raw);
  const operation = migrationOperationSchema.assert(state.operation);
  if (
    !operation.previousLedger.baselined ||
    !state.commitAttempted ||
    !['commit-intent', 'committed', 'recovery-required'].includes(state.phase) ||
    !state.checkpoint ||
    !hash.allows(state.checkpoint.sha256) ||
    !hash.allows(state.storageSha256) ||
    state.restores.length ||
    state.runners.length !== operation.images.length ||
    state.runners.some(
      (row, index) =>
        row.migrationId !== operation.images[index]?.migrationId ||
        row.phase !== 'terminal' ||
        row.exitCode !== 0 ||
        !hash.allows(row.containerId) ||
        !hash.allows(row.terminalSha256) ||
        !hash.allows(row.specSha256),
    )
  )
    throw migrationFailure();
  const ledger = appMigrationLedgerSchema.assert({
    baselined: true,
    migrationIds: [...operation.previousLedger.migrationIds, ...operation.images.map(({ migrationId }) => migrationId)].sort(),
  });
  const binding = {
    requestId: operation.requestId,
    appId: operation.appId,
    stageId: operation.stageId,
    operationSha256: migrationHash({
      operation,
      storageSha256: state.storageSha256,
      checkpoint: state.checkpoint,
      sourceController: state.sourceController,
      runners: state.runners,
      targetWritesPossible: state.targetWritesPossible,
    }),
    ledgerSha256: migrationHash(ledger),
    version: operation.toVersion,
  };
  return { operation, ledger, binding };
}

export function verifyAppMigrationCommitReceipt(raw: unknown, state: Readonly<MigrationJournalState>) {
  const receipt = receiptSchema.assert(raw);
  const { binding } = appMigrationCommitBinding(state);
  if (Object.entries(binding).some(([key, value]) => Reflect.get(receipt, key) !== value)) throw migrationFailure();
  const sha256 = migrationHash({ ...binding, committedAt: receipt.committedAt });
  if (state.commitReceiptSha256 !== null && state.commitReceiptSha256 !== sha256) throw migrationFailure();
  return { receipt: structuredClone(receipt), sha256 };
}

type Commit = ReturnType<typeof appMigrationCommitBinding>;
const findReceipt = async (database: Database, requestId: string) =>
  (await database.select().from(appMigrationCommit).where(eq(appMigrationCommit.requestId, requestId)))[0];

/** An absent receipt is never permission to restore or rerun an uncertain operation. */
export async function readAppMigrationCommit(database: Database, state: Readonly<MigrationJournalState>) {
  try {
    const commit = appMigrationCommitBinding(state);
    const read = async (db: Database) => {
      const receipt = await findReceipt(db, commit.binding.requestId);
      if (!receipt) return undefined;
      await verifyCommittedSettings(db, commit, state.targetWritesPossible);
      return verifyAppMigrationCommitReceipt(receipt, state);
    };
    return await (commit.operation.settings ? serializable(database, read) : read(database));
  } catch {
    throw migrationFailure();
  }
}

async function verifyCommittedSettings(database: Database, { operation, ledger }: Commit, running: boolean, locked?: typeof app.$inferSelect) {
  const { settings, appId, appUrn, createdAt, toVersion: version } = operation;
  if (!settings) return;
  const current = locked ?? (await lockApp(database, appId));
  if (
    !sameApp(current, { appUrn, createdAt, version, baselined: true }) ||
    current.status !== (running ? 'running' : 'stopped') ||
    !matchesAppUpdateSettings(current, settings, true) ||
    !sameJson(await readMigrationIds(database, appId), ledger.migrationIds)
  )
    throw migrationFailure();
}

/** Version, complete ledger and request-bound receipt commit in the same serializable transaction. */
export async function commitAppMigration(
  database: Database,
  raw: Readonly<MigrationJournalState>,
  status: 'running' | 'stopped',
  pendingRestart?: boolean,
) {
  const state = structuredClone(raw);
  try {
    if (
      !['running', 'stopped'].includes(status) ||
      (pendingRestart !== undefined && typeof pendingRestart !== 'boolean') ||
      (status === 'running') !== state.targetWritesPossible
    )
      throw migrationFailure();
    const commit = appMigrationCommitBinding(state);
    const { operation, ledger, binding } = commit;
    return await serializable(database, async (db) => {
      const replay = async (current?: typeof app.$inferSelect) => {
        const receipt = await findReceipt(db, binding.requestId);
        if (!receipt) return;
        await verifyCommittedSettings(db, commit, state.targetWritesPossible, current);
        return { ...verifyAppMigrationCommitReceipt(receipt, state), replayed: true };
      };
      const prior = await replay();
      if (prior) return prior;
      // A confirmed private acknowledgement cannot be used to recreate a missing SQL receipt after a database rollback.
      if (state.phase === 'committed' || state.commitReceiptSha256 !== null) throw migrationFailure();
      const { appId, appUrn, createdAt, fromVersion, toVersion, previousLedger, settings } = operation;
      const current = await lockApp(db, appId);
      // A concurrent first transaction may have committed while this one waited for the app lock.
      const concurrent = await replay(current);
      if (concurrent) return concurrent;
      if (
        !sameApp(current, { appUrn, createdAt, version: fromVersion, baselined: previousLedger.baselined }) ||
        current.status !== 'updating' ||
        (settings !== undefined && !matchesAppUpdateSettings(current, settings, false)) ||
        !sameJson(await readMigrationIds(db, appId), [...previousLedger.migrationIds].sort())
      )
        throw migrationFailure();
      const now = Math.floor(Date.now() / 1000);
      const values = { ...settings?.values, version: toVersion, status, migrationsBaselined: true, updatedAt: now };
      if (!(await updateLockedApp(db, current, { ...values, ...(pendingRestart === undefined ? {} : { pendingRestart }) }))) throw migrationFailure();
      await db.delete(appMigration).where(eq(appMigration.appId, appId));
      if (ledger.migrationIds.length) await db.insert(appMigration).values(ledger.migrationIds.map((migrationId) => ({ appId, migrationId })));
      const rows = await db
        .insert(appMigrationCommit)
        .values({ ...binding, committedAt: now })
        .returning();
      if (rows.length !== 1) throw migrationFailure();
      return { ...verifyAppMigrationCommitReceipt(rows[0], state), replayed: false };
    });
  } catch {
    throw migrationFailure();
  }
}
