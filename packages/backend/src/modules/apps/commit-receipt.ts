import { eq } from 'drizzle-orm';
import type { Database } from '@/core/database/database.module';
import { appMigrationCommit } from '@/core/database/drizzle/schema';

type CommitResult = { requestId: string; appId: number; stageId: string; operationSha256: string; ledgerSha256: string; version: number };

export async function readCommitReceipt(database: Database, result: CommitResult, failure: () => Error) {
  const [receipt] = await database.select().from(appMigrationCommit).where(eq(appMigrationCommit.requestId, result.requestId));
  if (!receipt) return false;
  if (
    receipt.appId !== result.appId ||
    receipt.stageId !== result.stageId ||
    receipt.operationSha256 !== result.operationSha256 ||
    receipt.ledgerSha256 !== result.ledgerSha256 ||
    receipt.version !== result.version ||
    !Number.isSafeInteger(receipt.committedAt) ||
    receipt.committedAt < 0 ||
    receipt.committedAt > 2147483647
  )
    throw failure();
  return true;
}

export async function writeCommitReceipt(
  database: Database,
  { requestId, appId, stageId, operationSha256, ledgerSha256, version }: CommitResult,
  committedAt: number,
) {
  await database.insert(appMigrationCommit).values({ requestId, appId, stageId, operationSha256, ledgerSha256, version, committedAt });
}
