import { AppPorts } from './services/app-ports';
import { SSEModule } from '@/core/sse/sse.module';
import { Module } from '@nestjs/common';
import { AppStoreModule } from '../app-stores/app-store.module';
import { AppsModule } from '../apps/apps.module';
import { BackupManagerModule } from '../backups/backup-manager.module';
import { DockerModule } from '../docker/docker.module';
import { EnvModule } from '../env/env.module';
import { MarketplaceModule } from '../marketplace/marketplace.module';
import { QueueModule } from '../queue/queue.module';
import { AppLifecycleCommandFactory } from './app-lifecycle-command.factory';
import { AppLifecycleController } from './app-lifecycle.controller';
import { AppLifecycleService } from './app-lifecycle.service';
import { AppStatusSyncService } from './app-status-sync.service';
import { StatusManagerService } from './services/status-manager.service';
import { AppValidationService } from './services/app-validation.service';
import { AppStateHandler } from './handlers/app-state.handler';
import { InstallAppHandler } from './handlers/install-app.handler';
import { UpdateConfigHandler } from './handlers/update-config.handler';
import { UpdateAppHandler } from './handlers/update-app.handler';
import { BackupAppHandler } from './handlers/backup-app.handler';
import { TasksModule } from '../tasks/tasks.module';
import { InstallRecoveryReviewService } from './services/install-recovery-review.service';
import { AppJobService } from './services/app-job.service';

@Module({
  imports: [QueueModule, AppsModule, AppStoreModule, EnvModule, DockerModule, MarketplaceModule, BackupManagerModule, SSEModule, TasksModule],
  providers: [
    AppLifecycleService,
    AppJobService,
    AppLifecycleCommandFactory,
    AppStatusSyncService,
    StatusManagerService,
    AppValidationService,
    AppPorts,
    AppStateHandler,
    InstallAppHandler,
    InstallRecoveryReviewService,
    UpdateConfigHandler,
    UpdateAppHandler,
    BackupAppHandler,
  ],
  controllers: [AppLifecycleController],
  exports: [AppLifecycleService, AppStatusSyncService],
})
export class AppLifecycleModule {}
