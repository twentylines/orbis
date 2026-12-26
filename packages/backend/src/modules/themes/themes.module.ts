import { UserModule } from '../user/user.module';
import { ConfigurationService } from '@/core/config/configuration.service';
import { LoggerService } from '@/core/logger/logger.service';
import { Module, type OnApplicationBootstrap } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { removeRetiredThemeFiles } from './retired-theme-files';
import { ThemeCatalogueService } from './theme-catalogue.service';
import { ThemeCopiesController } from './theme-copies.controller';
import { ThemeCopiesService } from './theme-copies.service';
import { ThemeDraftsController } from './theme-drafts.controller';
import { ThemeDraftsService } from './theme-drafts.service';
import { ThemePublishingController } from './theme-publishing.controller';
import { ThemePublishingService } from './theme-publishing.service';
import { ThemeStoreService } from './theme-store.service';
import { ThemeSoundsController } from './theme-sounds.controller';
import { ThemeSoundsService } from './theme-sounds.service';
import { ThemesController } from './themes.controller';

@Module({
  imports: [AuthModule, UserModule],
  controllers: [ThemeSoundsController, ThemeDraftsController, ThemePublishingController, ThemeCopiesController, ThemesController],
  providers: [ThemeStoreService, ThemeCopiesService, ThemeDraftsService, ThemeSoundsService, ThemeCatalogueService, ThemePublishingService],
  exports: [ThemePublishingService, ThemeStoreService, ThemeCopiesService, ThemeSoundsService, ThemeCatalogueService],
})
export class ThemesModule implements OnApplicationBootstrap {
  constructor(
    private readonly config: ConfigurationService,
    private readonly logger: LoggerService,
  ) {}

  onApplicationBootstrap() {
    void removeRetiredThemeFiles(this.config.get('directories').dataDir).catch((error) =>
      this.logger.warn('The files of retired theme packs could not be removed', error),
    );
  }
}
