import { AppLifecycleModule } from '../app-lifecycle/app-lifecycle.module';
import { MarketplaceModule } from '../marketplace/marketplace.module';
import { DockerAdoptionController } from './docker-adoption.controller';
import { DockerAdoptionService } from './docker-adoption.service';
import { Module } from '@nestjs/common';
import { AppsModule } from '../apps/apps.module';
import { DockerModule } from '../docker/docker.module';
import { TasksModule } from '../tasks/tasks.module';
import { DockerAppsController } from './docker-apps.controller';
import { DockerAppsService } from './docker-apps.service';

@Module({
  imports: [AppsModule, DockerModule, TasksModule, AppLifecycleModule, MarketplaceModule],
  controllers: [DockerAppsController, DockerAdoptionController],
  providers: [DockerAppsService, DockerAdoptionService],
  exports: [DockerAppsService],
})
export class DockerAppsModule {}
