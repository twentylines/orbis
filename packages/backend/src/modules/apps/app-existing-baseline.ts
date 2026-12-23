import { sameJson, sha256Hex } from '@/common/values';
import type { Database } from '@/core/database/database.module';
import { appMigration } from '@/core/database/drizzle/schema';
import { migrationHash } from '../backups/app-migration-journal';
import type { ExistingAppBaseline } from '../docker/app-existing-storage';
import { verifyExistingAppBaseline } from '../docker/app-existing-storage';
import { AppUpdateStage } from '../docker/app-update-stage';

import { lockApp, readMigrationIds, sameApp, serializable, updateLockedApp } from './app-row';
import { readCommitReceipt, writeCommitReceipt } from './commit-receipt';
import { existingBaselineBindingSchema, existingBaselineFailure, type ExistingBaselineBinding } from './app-existing-baseline-schema';

function receiptId(kind: string, binding: ExistingBaselineBinding) {
  const digest = sha256Hex(`orbis.existing-baseline/${kind}/${binding.requestId}/${binding.stageId}`);
  return `${digest.slice(0, 8)}-${digest.slice(8, 12)}-4${digest.slice(13, 16)}-8${digest.slice(17, 20)}-${digest.slice(20, 32)}`;
}
export function existingBaselineReceiptBinding(raw: ExistingBaselineBinding) {
  const binding = existingBaselineBindingSchema.assert(raw);
  return {
    requestId: receiptId('request', binding),
    appId: binding.appId,
    stageId: receiptId('stage', binding),
    operationSha256: migrationHash(binding),
    ledgerSha256: migrationHash({ baselined: true, migrationIds: binding.migrationIds }),
    version: binding.version,
  };
}
const receipt = (database: Database, binding: ExistingBaselineBinding) =>
  readCommitReceipt(database, existingBaselineReceiptBinding(binding), existingBaselineFailure);
async function requireApp(database: Database, binding: ExistingBaselineBinding, baselined: boolean) {
  const { appId, appUrn, appCreatedAt: createdAt, version } = binding;
  const current = await lockApp(database, appId);
  if (
    !sameApp(current, { appUrn, createdAt, version, baselined }) ||
    current.status !== 'updating' ||
    !sameJson(await readMigrationIds(database, appId), baselined ? binding.migrationIds : [])
  )
    throw existingBaselineFailure();
  return current;
}
export async function readExistingAppBaseline(database: Database, raw: ExistingBaselineBinding) {
  const binding = existingBaselineBindingSchema.assert(raw);
  return serializable(database, async (db) => {
    if (!(await receipt(db, binding))) return false;
    await requireApp(db, binding, true);
    return true;
  });
}

/** Existing-version cut-over: marks IDs already shipped in the deployed package as baseline, never as scripts executed here. */
export async function commitExistingAppBaseline(database: Database, stage: AppUpdateStage, proof: ExistingAppBaseline) {
  if (!(stage instanceof AppUpdateStage)) throw existingBaselineFailure();
  const binding = await verifyExistingAppBaseline(proof, stage);
  const state = await stage.read();
  if (state.existingBaseline?.phase !== 'intent' || !sameJson(state.existingBaseline.binding, binding)) throw existingBaselineFailure();
  return serializable(database, async (db) => {
    const committed = await receipt(db, binding);
    const current = await requireApp(db, binding, committed);
    if (committed) return true;
    await verifyExistingAppBaseline(proof, stage);
    const now = Math.floor(Date.now() / 1000);
    if (!(await updateLockedApp(db, current, { migrationsBaselined: true, updatedAt: now }))) throw existingBaselineFailure();
    if (binding.migrationIds.length)
      await db.insert(appMigration).values(binding.migrationIds.map((migrationId) => ({ appId: binding.appId, migrationId })));
    await writeCommitReceipt(db, existingBaselineReceiptBinding(binding), now);
    return true;
  });
}
