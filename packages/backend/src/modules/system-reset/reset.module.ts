import { AppLifecycleModule } from '../app-lifecycle/app-lifecycle.module';
import { DockerAppsModule } from '../docker-apps/docker-apps.module';
import { RecoveryControlController } from './recovery-control.controller';
import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { ClusterModule } from '../cluster/cluster.module';
import { HostUpdatesModule } from '../host-updates/host-updates.module';
import { SystemBackupsModule } from '../system-backups/system-backups.module';
import { SettingsBackupsModule } from '../system-backups/settings-backups.module';
import { ResetService } from './reset.service';
import { ResetController } from './reset.controller';

@Module({
  imports: [AppLifecycleModule, DockerAppsModule, AuthModule, ClusterModule, HostUpdatesModule, SystemBackupsModule, SettingsBackupsModule],
  providers: [ResetService],
  controllers: [ResetController, RecoveryControlController],
  exports: [ResetService],
})
export class ResetModule {}
