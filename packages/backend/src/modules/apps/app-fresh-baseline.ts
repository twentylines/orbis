import { sameJson } from '@/common/values';
import type { Database } from '@/core/database/database.module';
import { appMigration } from '@/core/database/drizzle/schema';
import { lockApp, readMigrationIds, sameApp, serializable, updateLockedApp } from './app-row';
import { AppUpdateStage } from '../docker/app-update-stage';

const failure = () => new Error('The fresh install migration baseline could not be verified. Its saved operation was kept.');
async function binding(stage: AppUpdateStage) {
  if (!(stage instanceof AppUpdateStage)) throw failure();
  const state = await stage.verifyFreshInstall();
  const context = state.context;
  if (
    context?.purpose !== 'fresh-install' ||
    context.fromVersion !== context.toVersion ||
    context.previousLedger.baselined ||
    context.previousLedger.migrationIds.length ||
    context.originalContainers.length ||
    !state.freshInstall ||
    !['baseline-intent', 'baselined'].includes(state.freshInstall.phase) ||
    !state.freshInstall.containers.length ||
    !['prepared', 'activation-attempted', 'committing', 'commit-verified'].includes(state.phase)
  )
    throw failure();
  return { state, context };
}
async function inspect(database: Database, stage: AppUpdateStage) {
  const { context, state } = await binding(stage);
  const { appId, appCreatedAt: createdAt, toVersion: version } = context;
  const current = await lockApp(database, appId);
  const baselined = current?.migrationsBaselined === true;
  if (!sameApp(current, { appUrn: state.appUrn, createdAt, version, baselined }) || !['installing', 'stopped'].includes(current.status))
    throw failure();
  return { current, context, ids: await readMigrationIds(database, appId) };
}
const verified = <T>(work: Promise<T>) =>
  work.catch(() => {
    throw failure();
  });
export const commitFreshInstallBaseline = (database: Database, stage: AppUpdateStage) =>
  verified(
    (async () => {
      const initial = await binding(stage);
      if (initial.state.freshInstall?.phase !== 'baseline-intent') throw failure();
      return serializable(database, async (db) => {
        const { current, context, ids } = await inspect(db, stage);
        if (current.migrationsBaselined || ids.length) throw failure();
        if (!(await updateLockedApp(db, current, { migrationsBaselined: true }))) throw failure();
        if (context.targetMigrationIds.length)
          await db.insert(appMigration).values(context.targetMigrationIds.map((migrationId) => ({ appId: context.appId, migrationId })));
        return true;
      });
    })(),
  );
export const readFreshInstallBaseline = (database: Database, stage: AppUpdateStage) =>
  verified(
    serializable(database, async (db) => {
      const { current, context, ids } = await inspect(db, stage);
      return current.migrationsBaselined && sameJson(ids, [...context.targetMigrationIds].sort());
    }),
  );
