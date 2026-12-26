import { commitOrdinaryAppUpdate, readCurrentOrdinaryUpdateCommit, type OrdinaryUpdateResult } from './app-update-commit';
import { commitExistingAppBaseline, readExistingAppBaseline } from './app-existing-baseline';
import type { ExistingBaselineBinding } from './app-existing-baseline-schema';
import type { ExistingAppBaseline } from '../docker/app-existing-storage';
import { commitFreshInstall, readFreshInstallCommit, readCurrentFreshInstallCommit, type FreshInstallResult } from './app-fresh-commit';
import { extractAppUrn } from '@/common/helpers/app-helpers';
import { DATABASE, type Database } from '@/core/database/database.module';
import { app, appMigration } from '@/core/database/drizzle/schema';
import type { App, AppStore, NewApp } from '@/core/database/drizzle/types';
import { Inject, Injectable } from '@nestjs/common';
import type { AppUrn } from '@runtipi/common/types';
import { and, asc, eq, ne, sql } from 'drizzle-orm';
import { type } from 'arktype';
import { commitFreshInstallBaseline, readFreshInstallBaseline } from './app-fresh-baseline';
import type { AppUpdateStage } from '../docker/app-update-stage';
import type { AppMigrationLedger } from './app-migration-ledger';
import { type RuntipiRecovery, runtipiRecoverySchema } from '../backups/runtipi-recovery';
import type { MigrationJournalState } from '../backups/app-migration-journal';
import { settleMigrationRollback, readMigrationRollback } from './app-migration-rollback';
import { commitAppMigration, readAppMigrationCommit } from './app-migration-commit';
import { lockApp, serializable } from './app-row';
import { appSettingsBinding } from './app-settings-binding';

export type InstallAppReservation = Pick<App, 'id' | 'createdAt' | 'appName' | 'appStoreSlug'> &
  Partial<Pick<App, 'version'>> & { preserveExisting?: true };

/** Tells every install of the same row apart, so that nothing asked about the draft or an earlier install applies to it. */
export const newInstallation = ({ createdAt }: Pick<App, 'createdAt'>) => Math.max(createdAt + 1, Math.floor(Date.now() / 1000));

const installReservationFilter = (reservation: InstallAppReservation) =>
  and(
    eq(app.id, reservation.id),
    eq(app.createdAt, reservation.createdAt),
    eq(app.appName, reservation.appName),
    eq(app.appStoreSlug, reservation.appStoreSlug),
    eq(app.status, 'installing'),
    reservation.version === undefined ? undefined : eq(app.version, reservation.version),
  );

@Injectable()
export class AppsRepository {
  constructor(@Inject(DATABASE) private db: Database) {}

  public commitOrdinaryAppUpdate(stage: AppUpdateStage, result: OrdinaryUpdateResult) {
    return commitOrdinaryAppUpdate(this.db, stage, result);
  }
  public readCurrentOrdinaryUpdateCommit(result: OrdinaryUpdateResult) {
    return readCurrentOrdinaryUpdateCommit(this.db, result);
  }
  public commitExistingAppBaseline(stage: AppUpdateStage, proof: ExistingAppBaseline) {
    return commitExistingAppBaseline(this.db, stage, proof);
  }
  public readExistingAppBaseline(binding: ExistingBaselineBinding) {
    return readExistingAppBaseline(this.db, binding);
  }
  public commitFreshInstall(stage: AppUpdateStage, result: FreshInstallResult) {
    return commitFreshInstall(this.db, stage, result);
  }
  public readCurrentFreshInstallCommit(result: FreshInstallResult) {
    return readCurrentFreshInstallCommit(this.db, result);
  }
  public readFreshInstallCommit(result: FreshInstallResult) {
    return readFreshInstallCommit(this.db, result);
  }
  public commitFreshInstallBaseline(stage: AppUpdateStage) {
    return commitFreshInstallBaseline(this.db, stage);
  }
  public readFreshInstallBaseline(stage: AppUpdateStage) {
    return readFreshInstallBaseline(this.db, stage);
  }

  public commitMigration(state: Readonly<MigrationJournalState>, status: 'running' | 'stopped', pendingRestart?: boolean) {
    return commitAppMigration(this.db, state, status, pendingRestart);
  }

  public readMigrationCommit(state: Readonly<MigrationJournalState>) {
    return readAppMigrationCommit(this.db, state);
  }

  public settleMigrationRollback(state: Readonly<MigrationJournalState>, status: 'running' | 'stopped', pendingRestart?: true) {
    return settleMigrationRollback(this.db, state, status, pendingRestart);
  }

  public readMigrationRollback(state: Readonly<MigrationJournalState>, status: 'running' | 'stopped') {
    return readMigrationRollback(this.db, state, status);
  }

  public async reserveCustomDraft(reservation: InstallAppReservation, data: Partial<NewApp>) {
    const [row] = await this.db
      .update(app)
      .set({ ...data, status: 'installing', createdAt: newInstallation(reservation), updatedAt: Math.floor(Date.now() / 1000) })
      .where(
        and(
          eq(app.id, reservation.id),
          eq(app.createdAt, reservation.createdAt),
          eq(app.appName, reservation.appName),
          eq(app.appStoreSlug, '_user'),
          eq(app.appStoreSlug, reservation.appStoreSlug),
          eq(app.status, 'missing'),
          eq(app.migrationsBaselined, false),
          reservation.version === undefined ? undefined : eq(app.version, reservation.version),
        ),
      )
      .returning();
    return row;
  }

  public async deleteInstallReservation(reservation: InstallAppReservation) {
    // A saved custom draft predates the request. Releasing its reservation must never delete it.
    if (reservation.preserveExisting) {
      const rows = await this.db
        .update(app)
        .set({ status: 'missing', updatedAt: Math.floor(Date.now() / 1000) })
        .where(installReservationFilter(reservation))
        .returning({ id: app.id });
      return rows.length === 1;
    }
    const rows = await this.db.delete(app).where(installReservationFilter(reservation)).returning({ id: app.id });
    return rows.length === 1;
  }

  public async finishInstallReservation(reservation: InstallAppReservation, status: 'running' | 'stopped') {
    const rows = await this.db
      .update(app)
      .set({ status, updatedAt: Math.floor(Date.now() / 1000) })
      .where(installReservationFilter(reservation))
      .returning({ id: app.id });
    return rows.length === 1;
  }

  public async getMigrationLedger(appId: number) {
    const rows = await this.db
      .select({ baselined: app.migrationsBaselined, migrationId: appMigration.migrationId })
      .from(app)
      .leftJoin(appMigration, eq(app.id, appMigration.appId))
      .where(eq(app.id, appId))
      .orderBy(asc(appMigration.migrationId));
    if (!rows[0]) throw new Error('Application migration ledger is unavailable');
    return { baselined: rows[0].baselined, migrationIds: rows.flatMap(({ migrationId }) => (migrationId === null ? [] : [migrationId])) };
  }

  public async replaceMigrationLedger(appId: number, ledger: AppMigrationLedger, data: Partial<NewApp> = {}) {
    return this.db.transaction(async (transaction) => {
      const [updated] = await transaction
        .update(app)
        .set({ ...data, migrationsBaselined: ledger.baselined, updatedAt: Math.floor(Date.now() / 1000) })
        .where(eq(app.id, appId))
        .returning();
      if (!updated) throw new Error('Application migration ledger is unavailable');
      await transaction.delete(appMigration).where(eq(appMigration.appId, appId));
      if (ledger.migrationIds.length) {
        await transaction.insert(appMigration).values(ledger.migrationIds.map((migrationId) => ({ appId, migrationId })));
      }
      // The files belong to this ledger now, so an update that Runtipi left unfinished is over.
      if (await this.hasRuntipiRecords(transaction)) {
        await transaction.execute(sql`
          WITH restore AS (DELETE FROM runtipi.app_restore_journal WHERE app_id = ${appId})
          UPDATE runtipi.app_recovery SET recovery = NULL WHERE id = ${appId}`);
      }
      return updated;
    });
  }

  /** Only a server that took over Runtipi 4.13 has these records. */
  private async hasRuntipiRecords(db: Pick<Database, 'execute'> = this.db) {
    const { rows } = await db.execute(sql`SELECT to_regclass('runtipi.app_recovery') IS NOT NULL AS parked`);
    return rows[0]?.parked === true;
  }

  public async getRuntipiRecoveries(): Promise<RuntipiRecovery[]> {
    if (!(await this.hasRuntipiRecords())) return [];
    const { rows } = await this.db.execute(sql`
      SELECT app.id, app.app_name || ':' || app.app_store_slug AS urn,
        CASE WHEN journal.app_id IS NOT NULL THEN jsonb_build_object('phase', journal.phase, 'directories', journal.directories) END AS restore,
        CASE WHEN jsonb_typeof(parked.recovery) = 'object' THEN parked.recovery END AS migration
      FROM public.app
      LEFT JOIN runtipi.app_restore_journal journal ON journal.app_id = app.id
      LEFT JOIN runtipi.app_recovery parked ON parked.id = app.id
      WHERE journal.app_id IS NOT NULL OR jsonb_typeof(parked.recovery) = 'object'
      ORDER BY app.id`);
    return rows.map((row) => {
      const record = runtipiRecoverySchema(row);
      return record instanceof type.errors ? { id: Number(row.id), urn: String(row.urn), restore: null, migration: null, unreadable: true } : record;
    });
  }

  /** From now on only the copies that nobody uses are left of it. */
  public async settleRuntipiRestore(appId: number) {
    await this.db.execute(sql`UPDATE runtipi.app_restore_journal SET phase = 'recovered' WHERE app_id = ${appId}`);
  }

  public async forgetRuntipiRestore(appId: number) {
    await this.db.execute(sql`DELETE FROM runtipi.app_restore_journal WHERE app_id = ${appId}`);
  }

  /**
   * Given an app id, return the app
   *
   * @param {string} appId - The id of the app to return
   */
  public async getAppById(appId: number) {
    return this.db.query.app.findFirst({ where: eq(app.id, appId), with: { appStore: true } });
  }

  public async getAppByUrn(appUrn: AppUrn) {
    const { appStoreId, appName } = extractAppUrn(appUrn);

    return this.db.query.app.findFirst({ where: and(eq(app.appName, appName), eq(app.appStoreSlug, appStoreId)), with: { appStore: true } });
  }

  /**
   * Given an app id, update the app with the given data
   *
   * @param {string} appId - The id of the app to update
   * @param {Partial<NewApp>} data - The data to update the app with
   */
  public async updateAppById(appId: number, data: Partial<NewApp>) {
    const updatedApps = await this.db
      .update(app)
      .set({ ...data, updatedAt: Math.floor(Date.now() / 1000) })
      .where(eq(app.id, appId))
      .returning()
      .execute();
    return updatedApps[0];
  }

  public async updateSettingsIfCurrent(expected: App, data: Partial<NewApp>) {
    const binding = appSettingsBinding(expected);
    return serializable(this.db, async (db) => {
      const current = await lockApp(db, expected.id);
      if (!current || appSettingsBinding(current) !== binding)
        throw new Error('The application changed before its settings could be saved. Refresh and try again.');
      const [updated] = await db
        .update(app)
        .set({ ...data, updatedAt: Math.floor(Date.now() / 1000) })
        .where(eq(app.id, expected.id))
        .returning();
      if (!updated) throw new Error('Application settings could not be saved.');
      return updated;
    });
  }

  /**
   * Given an app id, delete the app
   *
   * @param {string} appId - The id of the app to delete
   */
  public async deleteAppById(appId: number) {
    await this.db.delete(app).where(eq(app.id, appId)).execute();
  }

  /**
   * Given app data, creates a new app
   *
   * @param {NewApp} data - The data to create the app with
   */
  public async createApp(data: NewApp) {
    const newApps = await this.db.insert(app).values(data).returning().execute();

    const createdApp = newApps[0];

    if (!createdApp) {
      throw new Error('Failed to create app');
    }

    return createdApp;
  }

  /**
   * Returns all apps installed sorted by id ascending
   */
  public getApps(view: 'names'): Promise<Pick<App, 'appName' | 'appStoreSlug'>[]>;
  public getApps(): Promise<(App & { appStore: AppStore })[]>;
  public async getApps(view?: 'names') {
    if (view === 'names') return this.db.select({ appName: app.appName, appStoreSlug: app.appStoreSlug }).from(app).orderBy(asc(app.appName));
    return this.db.query.app.findMany({ orderBy: asc(app.appName), with: { appStore: true } });
  }

  /**
   * Returns all apps that are running and visible on guest dashboard sorted by id ascending
   */
  public async getGuestDashboardApps() {
    return this.db.query.app.findMany({
      where: and(eq(app.status, 'running'), eq(app.isVisibleOnGuestDashboard, true)),
      orderBy: asc(app.appName),
      with: { appStore: true },
    });
  }

  /**
   * Given a domain, return all apps that have this domain, are exposed and not the given id
   *
   * @param {string} domain - The domain to search for
   * @param {string} id - The id of the app to exclude
   */
  public async getAppsByDomain(domain: string, id?: number) {
    return this.db.query.app.findMany({ where: and(eq(app.domain, domain), eq(app.exposed, true), id ? ne(app.id, id) : undefined) });
  }

  /**
   * Given a local subdomain, return all apps that have this subdomain, have exposedLocal enabled and not the given id
   *
   * @param {string} localSubdomain - The local subdomain to search for
   * @param {number} id - The id of the app to exclude
   */
  public async getAppsByLocalSubdomain(localSubdomain: string, id?: number) {
    return this.db.query.app.findMany({
      where: and(eq(app.localSubdomain, localSubdomain), eq(app.exposedLocal, true), id ? ne(app.id, id) : undefined),
    });
  }

  /**
   * Given a port, return all apps that have this port, are open and not the given id
   *
   * @param {number} port - The port to search for
   * @param {number} id - The id of the app to exclude
   */
  public async getAppsByPort(port: number, id?: number) {
    return this.db.query.app.findMany({ where: and(eq(app.port, port), eq(app.openPort, true), id ? ne(app.id, id) : undefined) });
  }
}
