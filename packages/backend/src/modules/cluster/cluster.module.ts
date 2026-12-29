import { ClusterIngress, ClusterPeerController } from './cluster-peer.controller';
import { ThemesModule } from '../themes/themes.module';
import { SystemBackupsModule } from '../system-backups/system-backups.module';
import { ClusterExtrasController } from './cluster-extras.controller';
import { ClusterLooksService } from './cluster-looks.service';
import { ClusterMemoryLaneService } from './cluster-memory-lane.service';
import { ClusterGroupController } from './cluster-group.controller';
import { ClusterGroupService } from './cluster-group.service';
import { Module } from '@nestjs/common';
import { ConfigurationModule } from '@/core/config/configuration.module';
import { AppsModule } from '../apps/apps.module';
import { AppLifecycleModule } from '../app-lifecycle/app-lifecycle.module';
import { SystemModule } from '../system/system.module';
import { HostTransferModule } from '../host-transfer/host-transfer.module';
import { HostUpdatesModule } from '../host-updates/host-updates.module';
import { HostUpdatesGuard } from '../host-updates/host-updates.guard';
import { DockerModule } from '../docker/docker.module';
import { DockerAppsModule } from '../docker-apps/docker-apps.module';
import { MarketplaceModule } from '../marketplace/marketplace.module';
import { AppStoreModule } from '../app-stores/app-store.module';
import { ClusterInstallService } from './cluster-install.service';
import { ClusterAppCommandsService } from './cluster-app-commands.service';
import { ClusterAppTasksService } from './cluster-app-tasks.service';
import { ClusterSharedAppsService } from './cluster-shared-apps.service';
import { SSEModule } from '@/core/sse/sse.module';
import { TasksModule } from '../tasks/tasks.module';
import { ClusterController } from './cluster.controller';
import { ClusterPairingController, ClusterPairingPeerController } from './cluster-pairing.controller';
import { ClusterPairingService } from './cluster-pairing.service';
import { ClusterService } from './cluster.service';
import { ClusterStateService } from './cluster-state.service';
import { ClusterTailnetService } from './cluster-tailnet.service';
import { MonitoringActivityModule } from '@/core/monitoring/monitoring-activity.module';
import { DesktopPreferencesModule } from '../desktop-preferences/desktop-preferences.module';
import { UserModule } from '../user/user.module';
import { ClusterSyncController } from './cluster-sync.controller';
import { ClusterSyncService } from './cluster-sync.service';
import { ClusterSyncStore } from './cluster-sync.store';
import { AuthModule } from '../auth/auth.module';
import { PlatformAccessModule } from '../platform-access/platform-access.module';
import { ClusterPlatformAccessController, ClusterPlatformAccessService } from './cluster-platform-access';

@Module({
  imports: [
    AuthModule,
    ThemesModule,
    ConfigurationModule,
    AppsModule,
    AppLifecycleModule,
    SystemModule,
    HostTransferModule,
    HostUpdatesModule,
    DockerModule,
    DockerAppsModule,
    MarketplaceModule,
    AppStoreModule,
    MonitoringActivityModule,
    DesktopPreferencesModule,
    UserModule,
    PlatformAccessModule,
    TasksModule,
    SSEModule,
    SystemBackupsModule,
  ],
  controllers: [
    ClusterPeerController,
    ClusterGroupController,
    ClusterController,
    ClusterExtrasController,
    ClusterPairingController,
    ClusterPairingPeerController,
    ClusterSyncController,
    ClusterPlatformAccessController,
  ],
  exports: [ClusterStateService, ClusterSyncStore, ClusterIngress],
  providers: [
    ClusterIngress,
    ClusterGroupService,
    ClusterLooksService,
    ClusterMemoryLaneService,
    ClusterPairingService,
    ClusterService,
    ClusterStateService,
    ClusterTailnetService,
    ClusterInstallService,
    ClusterAppCommandsService,
    ClusterAppTasksService,
    ClusterSharedAppsService,
    HostUpdatesGuard,
    ClusterSyncService,
    ClusterSyncStore,
    ClusterPlatformAccessService,
  ],
})
export class ClusterModule {}
