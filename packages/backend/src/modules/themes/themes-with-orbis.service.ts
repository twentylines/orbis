import { absent, readPrivateFile } from '@/common/read-private-file';
import { writePrivateFile } from '@/common/write-private-file';
import { ConfigurationService } from '@/core/config/configuration.service';
import { LoggerService } from '@/core/logger/logger.service';
import { Injectable, type OnApplicationBootstrap, type OnModuleDestroy } from '@nestjs/common';
import fs from 'node:fs/promises';
import path from 'node:path';
import { isSettled } from '../host-updates/host-settled';
import { HostUpdatesService } from '../host-updates/host-updates.service';
import { ThemeCatalogueService } from './theme-catalogue.service';
import { ThemeStoreService } from './theme-store.service';

const firstLook = 10_000;
const longestWait = 60 * 60_000;
const maximumTries = 5;

/** Themes follow an Orbis update once it has succeeded, so they never hold it up and an Orbis that is taken back keeps the themes it knows. */
@Injectable()
export class ThemesWithOrbisService implements OnApplicationBootstrap, OnModuleDestroy {
  private timer?: ReturnType<typeof setTimeout>;
  private wait = firstLook;
  private tries = 0;
  private stopped = false;

  constructor(
    private readonly config: ConfigurationService,
    private readonly host: HostUpdatesService,
    private readonly catalogue: ThemeCatalogueService,
    private readonly store: ThemeStoreService,
    private readonly logger: LoggerService,
  ) {}

  onApplicationBootstrap() {
    if (process.env.ORBIS_VERSION && this.catalogue.source) this.later();
  }

  onModuleDestroy() {
    this.stopped = true;
    clearTimeout(this.timer);
  }

  private later() {
    if (this.stopped) return;
    this.timer = setTimeout(async () => {
      const isDone = await this.follow().catch((error) => {
        this.logger.warn('The themes could not follow the Orbis update yet', error);
        return false;
      });
      if (!isDone) this.later();
    }, this.wait);
    this.timer.unref();
    this.wait = Math.min(this.wait * 2, longestWait);
  }

  /** Whether nothing is left to do for this version of Orbis. */
  async follow(): Promise<boolean> {
    const version = process.env.ORBIS_VERSION ?? '';
    if ((await this.followed()) === version) return true;
    if (!isSettled(await this.host.status())) return false;
    if ((await this.fromStore()).length) {
      await this.catalogue.latest({ afresh: true });
      if (this.catalogue.problem) return false;
      if (!(await this.update()) && ++this.tries < maximumTries) return false;
    }
    await fs.mkdir(path.dirname(this.file), { recursive: true, mode: 0o700 });
    await writePrivateFile(this.file, version);
    return true;
  }

  private async update() {
    let isComplete = true;
    for (const theme of await this.fromStore()) {
      const offer = this.catalogue.updateFor(theme);
      if (!offer) continue;
      try {
        await this.catalogue.install(theme.id, offer, async () => {
          if (this.stopped || !isSettled(await this.host.status())) throw new Error('Orbis is being changed again.');
          const now = (await this.fromStore()).find(({ id }) => id === theme.id);
          if (now?.version !== theme.version) throw new Error('The theme was changed or removed meanwhile.');
        });
        this.logger.info(`The theme ${theme.id} was updated to ${offer.version} together with Orbis`);
      } catch (error) {
        isComplete = false;
        this.logger.warn(`The theme ${theme.id} could not be updated together with Orbis. It stays as it was.`, error);
      }
    }
    return isComplete;
  }

  private async fromStore() {
    return (await this.store.installed()).themes.filter(({ source }) => source === 'catalogue');
  }

  private get file() {
    return path.join(this.config.get('directories').dataDir, 'state', 'themes', 'store', 'updated-with');
  }

  private async followed() {
    const found = await readPrivateFile(this.file, { maximum: 256 }).catch(absent);
    return found?.bytes.toString();
  }
}
