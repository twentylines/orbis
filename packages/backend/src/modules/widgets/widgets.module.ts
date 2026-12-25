import { ConfigurationModule } from '@/core/config/configuration.module';
import { EncryptionModule } from '@/core/encryption/encryption.module';
import { AppsModule } from '@/modules/apps/apps.module';
import { DockerModule } from '@/modules/docker/docker.module';
import { DesktopPreferencesModule } from '@/modules/desktop-preferences/desktop-preferences.module';
import { HostUpdatesModule } from '@/modules/host-updates/host-updates.module';
import { SystemModule } from '@/modules/system/system.module';
import { TasksModule } from '@/modules/tasks/tasks.module';
import { Module } from '@nestjs/common';
import { AppPlacesService } from './app-places.service';
import { OwnSourcesService } from './own-sources.service';
import { WidgetLibraryService } from './widget-library.service';
import { WidgetPlacesService } from './widget-places.service';
import { WidgetSourcesService } from './widget-sources.service';
import { WidgetsController } from './widgets.controller';

@Module({
  imports: [ConfigurationModule, EncryptionModule, AppsModule, DockerModule, SystemModule, TasksModule, HostUpdatesModule, DesktopPreferencesModule],
  controllers: [WidgetsController],
  providers: [WidgetLibraryService, WidgetSourcesService, WidgetPlacesService, AppPlacesService, OwnSourcesService],
  exports: [WidgetLibraryService, WidgetPlacesService],
})
export class WidgetsModule {}
