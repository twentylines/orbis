import { sameJson, SHA256, UUID_V4 } from '@/common/values';
import { type } from 'arktype';
import type { Database } from '@/core/database/database.module';
import type { app } from '@/core/database/drizzle/schema';
import { arkAppUrn } from '@runtipi/common/types';
import { migrationHash } from '../backups/app-migration-journal';
import { AppUpdateStage } from '../docker/app-update-stage';
import type { AppStatus } from '@/core/database/drizzle/types';
import { lockApp, readMigrationIds, sameApp, serializable, updateLockedApp } from './app-row';
import { readCommitReceipt, writeCommitReceipt } from './commit-receipt';

const hash = type(SHA256);
const uuid = type(UUID_V4);
export const freshInstallResultSchema = type({
  schema: "'orbis.fresh-install-result.v1'",
  appUrn: arkAppUrn,
  requestId: uuid,
  stageId: uuid,
  appId: 'number.integer > 0 & number <= 2147483647',
  appCreatedAt: '0 <= number.integer <= 2147483647',
  version: '0 <= number.integer <= 2147483647',
  status: "'running' | 'stopped'",
  requestInputSha256: hash,
  proofSha256: hash,
  migrationIds: type('string')
    .narrow((value) => /^[a-z0-9][a-z0-9_.-]{0,63}$/.test(value))
    .array()
    .atMostLength(300),
  ledgerSha256: hash,
  operationSha256: hash,
}).onUndeclaredKey('reject');
export type FreshInstallResult = typeof freshInstallResultSchema.infer;
export const freshInstallFailure = () => new Error('The saved app installation needs recovery. Its files and new app data were kept.');

export function verifyFreshInstallResult(raw: unknown): FreshInstallResult {
  const record = freshInstallResultSchema.assert(raw);
  const { operationSha256, ...body } = record;
  if (
    new Set(record.migrationIds).size !== record.migrationIds.length ||
    !sameJson(record.migrationIds, [...record.migrationIds].sort()) ||
    record.ledgerSha256 !== migrationHash({ baselined: true, migrationIds: record.migrationIds }) ||
    operationSha256 !== migrationHash(body)
  )
    throw freshInstallFailure();
  return structuredClone(record);
}

/** Domain-separated from migration execution receipts. Only a real, prepared fresh stage can create its binding. */
export async function freshInstallResultBinding(stage: AppUpdateStage): Promise<FreshInstallResult> {
  if (!(stage instanceof AppUpdateStage)) throw freshInstallFailure();
  const state = await stage.verifyFreshInstall();
  const context = state.context;
  if (
    context?.purpose !== 'fresh-install' ||
    context.fromVersion !== context.toVersion ||
    context.previousLedger.baselined ||
    context.previousLedger.migrationIds.length ||
    context.originalContainers.length ||
    state.freshInstall?.phase !== 'baselined' ||
    !state.freshInstall.imagePinsSha256 ||
    !state.prepared ||
    !state.pulledImages ||
    !['prepared', 'activation-attempted', 'committing', 'commit-verified'].includes(state.phase) ||
    (state.phase === 'prepared' && context.updateStatus !== 'stopped')
  )
    throw freshInstallFailure();
  const migrationIds = [...context.targetMigrationIds].sort();
  const body = {
    schema: 'orbis.fresh-install-result.v1' as const,
    appUrn: arkAppUrn.assert(state.appUrn),
    requestId: state.requestId,
    stageId: state.id,
    appId: context.appId,
    appCreatedAt: context.appCreatedAt,
    version: context.toVersion,
    status: context.updateStatus,
    requestInputSha256: context.requestInputSha256,
    proofSha256: migrationHash({ context, prepared: state.prepared, images: state.pulledImages, storage: state.freshInstall }),
    migrationIds,
    ledgerSha256: migrationHash({ baselined: true, migrationIds }),
  };
  return verifyFreshInstallResult({ ...body, operationSha256: migrationHash(body) });
}

/** Read-only acknowledgement is valid after the private stage is retired too. It never authorizes starting an app. */
export async function readFreshInstallCommit(database: Database, raw: FreshInstallResult) {
  return readCommitReceipt(database, verifyFreshInstallResult(raw), freshInstallFailure);
}

async function requireApp(database: Database, result: FreshInstallResult, statuses: AppStatus[], current?: typeof app.$inferSelect) {
  const { appUrn, appCreatedAt: createdAt, version } = result;
  if (
    !sameApp(current, { appUrn, createdAt, version, baselined: true }) ||
    !statuses.includes(current.status) ||
    !sameJson(await readMigrationIds(database, result.appId), result.migrationIds)
  )
    throw freshInstallFailure();
  return current;
}

/** Releasing an unfinished stage also requires the current row and complete ledger, not just a historical receipt. */
export async function readCurrentFreshInstallCommit(database: Database, raw: FreshInstallResult) {
  const result = verifyFreshInstallResult(raw);
  return serializable(database, async (db) => {
    if (!(await readFreshInstallCommit(db, result))) return false;
    await requireApp(db, result, ['running', 'stopped'], await lockApp(db, result.appId));
    return true;
  });
}

/** Final status and its exact request receipt become durable together, after verified first-start health. */
export async function commitFreshInstall(database: Database, stage: AppUpdateStage, raw: FreshInstallResult) {
  const result = verifyFreshInstallResult(raw);
  const currentBinding = await freshInstallResultBinding(stage);
  if ((await stage.read()).phase !== 'committing' || !sameJson(currentBinding, result)) throw freshInstallFailure();
  return serializable(database, async (db) => {
    if (await readFreshInstallCommit(db, result)) return true;
    const locked = await lockApp(db, result.appId);
    if (await readFreshInstallCommit(db, result)) return true;
    const current = await requireApp(db, result, ['installing', 'stopped'], locked);
    const now = Math.floor(Date.now() / 1000);
    if (!(await updateLockedApp(db, current, { status: result.status, updatedAt: now }))) throw freshInstallFailure();
    await writeCommitReceipt(db, result, now);
    return true;
  });
}
