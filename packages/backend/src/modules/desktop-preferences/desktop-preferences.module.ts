import { ConfigurationModule } from '@/core/config/configuration.module';
import { ThemeFrameworkCatalogueModule } from '@/modules/theme-framework-catalogue/theme-framework-catalogue.module';
import { Module } from '@nestjs/common';
import { DesktopPreferencesController } from './desktop-preferences.controller';
import { DesktopPreferencesService } from './desktop-preferences.service';
import { DesktopWallpaperService } from './desktop-wallpaper.service';

@Module({
  imports: [ConfigurationModule, ThemeFrameworkCatalogueModule],
  controllers: [DesktopPreferencesController],
  providers: [DesktopPreferencesService, DesktopWallpaperService],
  exports: [DesktopPreferencesService, DesktopWallpaperService],
})
export class DesktopPreferencesModule {}
