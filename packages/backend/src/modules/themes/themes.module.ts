import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { ThemeCatalogueService } from './theme-catalogue.service';
import { ThemeDraftsController } from './theme-drafts.controller';
import { ThemeDraftsService } from './theme-drafts.service';
import { ThemeStoreService } from './theme-store.service';
import { ThemeSoundsController } from './theme-sounds.controller';
import { ThemeSoundsService } from './theme-sounds.service';
import { ThemesController } from './themes.controller';

@Module({
  imports: [AuthModule],
  controllers: [ThemeSoundsController, ThemeDraftsController, ThemesController],
  providers: [ThemeStoreService, ThemeDraftsService, ThemeSoundsService, ThemeCatalogueService],
  exports: [ThemeStoreService, ThemeSoundsService],
})
export class ThemesModule {}
