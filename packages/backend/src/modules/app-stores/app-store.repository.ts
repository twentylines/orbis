import { createAppUrn } from '@/common/helpers/app-helpers';
import { DatabaseService } from '@/core/database/database.service';
import { app, appStore } from '@/core/database/drizzle/schema';
import type { AppStore, NewAppStore } from '@/core/database/drizzle/types';
import { Injectable } from '@nestjs/common';
import { and, asc, count, eq, ne } from 'drizzle-orm';
import { ReposHelpers } from './repos.helpers';

export const appStoreIdentity = ({ hash, branch }: Pick<AppStore, 'hash' | 'branch'>) => `${hash}:${branch}`;

@Injectable()
export class AppStoreRepository {
  constructor(
    private readonly databaseService: DatabaseService,
    private readonly repoHelpers: ReposHelpers,
  ) {}

  /**
   * Given a hash, return the app store associated to it
   */
  public async getAppStoreByHash(hash: string) {
    return this.databaseService.db.query.appStore.findFirst({ where: eq(appStore.hash, hash) });
  }

  /**
   * Given a slug, return the app store associated to it
   */
  public async getAppStoreBySlug(slug: string) {
    return this.databaseService.db.query.appStore.findFirst({ where: eq(appStore.slug, slug) });
  }

  /**
   * Given appstore data, creates a appstore
   */
  public async createAppStore(data: Omit<NewAppStore, 'hash'>) {
    const hash = this.repoHelpers.getRepoHash(data.url);

    const newAppStore = await this.databaseService.db
      .insert(appStore)
      .values({ ...data, hash })
      .returning();

    const insertedAppStore = newAppStore[0];
    if (!insertedAppStore) {
      throw new Error('Failed to create new app store.');
    }

    return insertedAppStore;
  }

  public async getEnabledAppStores() {
    return this.databaseService.db
      .select()
      .from(appStore)
      .where(and(eq(appStore.enabled, true)))
      .orderBy(asc(appStore.hash));
  }

  public async getAllAppStores() {
    return this.databaseService.db.select().from(appStore).orderBy(asc(appStore.hash));
  }

  public async removeAppStoreEntity(slug: string) {
    return this.databaseService.db.delete(appStore).where(eq(appStore.slug, slug));
  }

  public async updateAppStoreHashAndUrl(slug: string, data: Pick<NewAppStore, 'hash' | 'url'>) {
    return this.databaseService.db.update(appStore).set({ hash: data.hash, url: data.url }).where(eq(appStore.slug, slug));
  }

  public async updateAppStore(slug: string, data: Partial<Pick<NewAppStore, 'name' | 'enabled'>>) {
    const update = await this.databaseService.db
      .update(appStore)
      .set({ name: data.name, enabled: data.enabled })
      .where(eq(appStore.slug, slug))
      .returning();
    const store = update[0];

    if (!store) {
      throw new Error('Failed to update app store.');
    }

    return store;
  }

  /** An app whose first installation still runs can be taken back, so it does not count yet. */
  public async getInstalledAppUrns() {
    const apps = await this.databaseService.db.select({ name: app.appName, store: app.appStoreSlug }).from(app).where(ne(app.status, 'installing'));
    return apps.map(({ name, store }) => createAppUrn(name, store));
  }

  public async getAppCountForStore(slug: string) {
    const res = await this.databaseService.db.select({ count: count() }).from(app).where(eq(app.appStoreSlug, slug));
    return res[0];
  }
}
