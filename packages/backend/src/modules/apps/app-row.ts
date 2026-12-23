import type { Database } from '@/core/database/database.module';
import { app, appMigration } from '@/core/database/drizzle/schema';
import { and, eq } from 'drizzle-orm';

type AppRow = typeof app.$inferSelect;

export const serializable = <T>(database: Database, work: (database: Database) => Promise<T>) =>
  database.transaction((transaction) => work(transaction as unknown as Database), { isolationLevel: 'serializable' });

export const lockApp = async (database: Database, appId: number): Promise<AppRow | undefined> =>
  (await database.select().from(app).where(eq(app.id, appId)).for('update'))[0];

/** Whether a locked row is still the installation an operation began with. A reinstalled app has another creation time. */
export function sameApp(
  row: AppRow | undefined,
  expected: { appUrn: string; createdAt: number; version: number; baselined: boolean },
): row is AppRow {
  return (
    row !== undefined &&
    row.createdAt === expected.createdAt &&
    `${row.appName}:${row.appStoreSlug}` === expected.appUrn &&
    row.version === expected.version &&
    row.migrationsBaselined === expected.baselined
  );
}

export const readMigrationIds = async (database: Database, appId: number) =>
  (await database.select({ migrationId: appMigration.migrationId }).from(appMigration).where(eq(appMigration.appId, appId)))
    .map(({ migrationId }) => migrationId)
    .sort();

/** Changes a locked row, and only that row. */
export async function updateLockedApp(database: Database, current: AppRow, values: Partial<typeof app.$inferInsert>) {
  const updated = await database
    .update(app)
    .set({ updatedAt: Math.floor(Date.now() / 1000), ...values })
    .where(and(eq(app.id, current.id), eq(app.createdAt, current.createdAt), eq(app.version, current.version), eq(app.status, current.status)))
    .returning({ id: app.id });
  return updated.length === 1;
}
