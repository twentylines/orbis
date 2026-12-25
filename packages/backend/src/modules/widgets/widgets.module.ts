import { ConfigurationModule } from '@/core/config/configuration.module';
import { EncryptionModule } from '@/core/encryption/encryption.module';
import { AppsModule } from '@/modules/apps/apps.module';
import { DockerModule } from '@/modules/docker/docker.module';
import { DesktopPreferencesModule } from '@/modules/desktop-preferences/desktop-preferences.module';
import { HostUpdatesModule } from '@/modules/host-updates/host-updates.module';
import { SystemModule } from '@/modules/system/system.module';
import { TasksModule } from '@/modules/tasks/tasks.module';
import { ThemesModule } from '@/modules/themes/themes.module';
import { Module } from '@nestjs/common';
import { AppPlacesService } from './app-places.service';
import { OwnSourcesService } from './own-sources.service';
import { WidgetLibraryService } from './widget-library.service';
import { WidgetPlacesService } from './widget-places.service';
import { WidgetSourcesService } from './widget-sources.service';
import { WidgetThemesService } from './widget-themes.service';
import { WidgetsController } from './widgets.controller';

@Module({
  imports: [
    ConfigurationModule,
    EncryptionModule,
    AppsModule,
    DockerModule,
    SystemModule,
    TasksModule,
    HostUpdatesModule,
    DesktopPreferencesModule,
    ThemesModule,
  ],
  controllers: [WidgetsController],
  providers: [WidgetLibraryService, WidgetSourcesService, WidgetPlacesService, AppPlacesService, OwnSourcesService, WidgetThemesService],
  exports: [WidgetLibraryService, WidgetPlacesService],
})
export class WidgetsModule {}
