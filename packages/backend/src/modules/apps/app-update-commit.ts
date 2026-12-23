import { sameJson, SHA256, UUID_V4 } from '@/common/values';
import { appUpdateSettingsSchema, matchesAppUpdateSettings } from './app-update-settings';
import { type } from 'arktype';
import type { Database } from '@/core/database/database.module';
import type { app } from '@/core/database/drizzle/schema';
import { arkAppUrn } from '@runtipi/common/types';
import { migrationHash } from '../backups/app-migration-journal';
import { AppUpdateStage } from '../docker/app-update-stage';
import { appMigrationLedgerSchema } from './app-migration-ledger';
import { lockApp, readMigrationIds, sameApp, serializable, updateLockedApp } from './app-row';
import { readCommitReceipt, writeCommitReceipt } from './commit-receipt';

const hash = type(SHA256);
const uuid = type(UUID_V4);
const resultSchema = type({
  schema: "'orbis.app-update-result.v1'",
  appUrn: arkAppUrn,
  requestId: uuid,
  stageId: uuid,
  appId: 'number.integer > 0 & number <= 2147483647',
  appCreatedAt: '0 <= number.integer <= 2147483647',
  fromVersion: '0 <= number.integer <= 2147483647',
  version: '0 <= number.integer <= 2147483647',
  status: "'running' | 'stopped'",
  pendingRestart: type('boolean').or('null'),
  requestInputSha256: hash,
  'settings?': appUpdateSettingsSchema,
  proofSha256: hash,
  ledger: appMigrationLedgerSchema,
  ledgerSha256: hash,
  operationSha256: hash,
}).onUndeclaredKey('reject');
export type OrdinaryUpdateResult = typeof resultSchema.infer;
export const ordinaryUpdateFailure = () => new Error('This app update needs recovery. Its saved files and new app writes were kept.');

export function verifyOrdinaryUpdateResult(raw: unknown): OrdinaryUpdateResult {
  const result = resultSchema.assert(raw);
  const { operationSha256, ...body } = result;
  if (
    !sameJson(result.ledger.migrationIds, [...result.ledger.migrationIds].sort()) ||
    result.ledgerSha256 !== migrationHash(result.ledger) ||
    (result.status === 'stopped') !== (result.pendingRestart === null) ||
    (result.settings !== undefined && result.settings.sourceSha256 !== result.requestInputSha256) ||
    operationSha256 !== migrationHash(body)
  )
    throw ordinaryUpdateFailure();
  return structuredClone(result);
}

/** A durable ordinary-update intent is distinct from migration execution and fresh-install receipts. */
export async function ordinaryUpdateResultBinding(stage: AppUpdateStage): Promise<OrdinaryUpdateResult> {
  if (!(stage instanceof AppUpdateStage)) throw ordinaryUpdateFailure();
  const state = await stage.read();
  const context = state.context;
  if (
    !context ||
    context.purpose !== undefined ||
    !state.ordinaryCommit ||
    state.freshInstall ||
    state.rollback ||
    state.migrationPreparation ||
    !state.prepared ||
    !state.pulledImages ||
    context.targetMigrationIds.some((id) => !context.previousLedger.migrationIds.includes(id)) ||
    (!context.previousLedger.baselined && (context.previousLedger.migrationIds.length || context.targetMigrationIds.length)) ||
    !['prepared', 'activation-attempted', 'committing', 'commit-verified'].includes(state.phase) ||
    (state.phase === 'prepared' && context.updateStatus !== 'stopped')
  )
    throw ordinaryUpdateFailure();
  const ledger = { ...context.previousLedger, migrationIds: [...context.previousLedger.migrationIds].sort() };
  const body = {
    schema: 'orbis.app-update-result.v1' as const,
    appUrn: arkAppUrn.assert(state.appUrn),
    requestId: state.requestId,
    stageId: state.id,
    appId: context.appId,
    appCreatedAt: context.appCreatedAt,
    fromVersion: context.fromVersion,
    version: context.toVersion,
    status: context.updateStatus,
    pendingRestart: state.ordinaryCommit.pendingRestart,
    requestInputSha256: context.requestInputSha256,
    ...(context.settings ? { settings: context.settings } : {}),
    proofSha256: migrationHash({
      context,
      baseline: state.baseline,
      prepared: state.prepared,
      images: state.pulledImages,
      retainedPinsSha256: state.retainedPinsSha256,
    }),
    ledger,
    ledgerSha256: migrationHash(ledger),
  };
  return verifyOrdinaryUpdateResult({ ...body, operationSha256: migrationHash(body) });
}

const readReceipt = (database: Database, result: OrdinaryUpdateResult) => readCommitReceipt(database, result, ordinaryUpdateFailure);

async function requireApp(database: Database, result: OrdinaryUpdateResult, committed: boolean, current?: typeof app.$inferSelect) {
  const { appUrn, appCreatedAt: createdAt, ledger, settings, pendingRestart } = result;
  if (
    !sameApp(current, { appUrn, createdAt, version: committed ? result.version : result.fromVersion, baselined: ledger.baselined }) ||
    current.status !== (committed ? result.status : 'updating') ||
    (settings !== undefined && !matchesAppUpdateSettings(current, settings, committed)) ||
    (committed && pendingRestart !== null && current.pendingRestart !== pendingRestart) ||
    !sameJson(await readMigrationIds(database, result.appId), ledger.migrationIds)
  )
    throw ordinaryUpdateFailure();
  return current;
}

/** An uncertain write is acknowledged read-only from its exact receipt AND current row/complete history. */
export async function readCurrentOrdinaryUpdateCommit(database: Database, raw: OrdinaryUpdateResult) {
  const result = verifyOrdinaryUpdateResult(raw);
  return serializable(database, async (db) => {
    if (!(await readReceipt(db, result))) return false;
    await requireApp(db, result, true, await lockApp(db, result.appId));
    return true;
  });
}

/** Final version, status and exact request receipt commit together; no automatic SQL retry. */
export async function commitOrdinaryAppUpdate(database: Database, stage: AppUpdateStage, raw: OrdinaryUpdateResult) {
  const result = verifyOrdinaryUpdateResult(raw);
  if ((await stage.read()).phase !== 'committing' || !sameJson(await ordinaryUpdateResultBinding(stage), result)) throw ordinaryUpdateFailure();
  return serializable(database, async (db) => {
    const committed = Boolean(await readReceipt(db, result));
    // Lock before rechecking the unique request receipt. A competing writer can never silently change the saved app row.
    const locked = await lockApp(db, result.appId);
    if (committed || (await readReceipt(db, result))) {
      await requireApp(db, result, true, locked);
      return true;
    }
    const current = await requireApp(db, result, false, locked);
    const now = Math.floor(Date.now() / 1000);
    const { version, status, pendingRestart, settings } = result;
    const values = { ...settings?.values, version, status, updatedAt: now, ...(pendingRestart === null ? {} : { pendingRestart }) };
    if (!(await updateLockedApp(db, current, values))) throw ordinaryUpdateFailure();
    await writeCommitReceipt(db, result, now);
    return true;
  });
}
