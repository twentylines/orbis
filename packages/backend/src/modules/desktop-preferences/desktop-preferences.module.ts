import { ConfigurationModule } from '@/core/config/configuration.module';
import { Module } from '@nestjs/common';
import { DesktopPreferencesController } from './desktop-preferences.controller';
import { DesktopPreferencesService } from './desktop-preferences.service';
import { DesktopWallpaperService } from './desktop-wallpaper.service';
import { LookChangesService } from './look-changes.service';

@Module({
  imports: [ConfigurationModule],
  controllers: [DesktopPreferencesController],
  providers: [DesktopPreferencesService, DesktopWallpaperService, LookChangesService],
  exports: [DesktopPreferencesService, DesktopWallpaperService, LookChangesService],
})
export class DesktopPreferencesModule {}
