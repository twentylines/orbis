import { Module } from '@nestjs/common';
import { ThemeCatalogueService } from './theme-catalogue.service';
import { ThemeStoreService } from './theme-store.service';
import { ThemesController } from './themes.controller';

@Module({
  controllers: [ThemesController],
  providers: [ThemeStoreService, ThemeCatalogueService],
  exports: [ThemeStoreService],
})
export class ThemesModule {}
