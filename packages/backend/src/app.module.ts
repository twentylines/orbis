import path from 'node:path';
import { CacheModule } from '@/core/cache/cache.module';
import { NearbyDiscoveryModule } from './modules/nearby-discovery/discovery.module';
import { ConfigurationModule } from '@/core/config/configuration.module';
import { DatabaseModule } from '@/core/database/database.module';
import { AuthModule } from '@/modules/auth/auth.module';
import { I18nModule } from '@/modules/i18n/i18n.module';
import { type MiddlewareConsumer, Module, type NestModule, type ModuleMetadata } from '@nestjs/common';
import { APP_FILTER, APP_GUARD, APP_PIPE, APP_INTERCEPTOR } from '@nestjs/core';
import { ServeStaticModule } from '@nestjs/serve-static';
import { ThrottlerGuard, ThrottlerModule } from '@nestjs/throttler';
import { AppController } from './app.controller';
import { AppService } from './app.service';
import { NetworkSettingsService } from './modules/network-settings/network-settings.service';
import { LocalTlsService } from './core/local-tls/local-tls.service';
import { APP_DIR } from './common/constants';
import { MainExceptionFilter } from './common/error/exception.filter';
import { FilesystemModule } from './core/filesystem/filesystem.module';
import { HealthModule } from './core/health/health.module';
import { LoggerModule } from './core/logger/logger.module';
import { LoggerService } from './core/logger/logger.service';
import { SSEModule } from './core/sse/sse.module';
import { AppLifecycleModule } from './modules/app-lifecycle/app-lifecycle.module';
import { AppStoreModule } from './modules/app-stores/app-store.module';
import { AppsModule } from './modules/apps/apps.module';
import { AuthMiddleware } from './modules/auth/auth.middleware';
import { BackupsModule } from './modules/backups/backups.module';
import { LinksModule } from './modules/links/links.module';
import { MarketplaceModule } from './modules/marketplace/marketplace.module';
import { NetworkModule } from './modules/network/network.module';
import { QueueModule } from './modules/queue/queue.module';
import { SystemModule } from './modules/system/system.module';
import { PlatformAccessModule } from './modules/platform-access/platform-access.module';
import { UserModule } from './modules/user/user.module';
import { UserConfigModule } from './modules/user-config/user-config.module';
import { MutexModule } from './utils/mutex/mutex.module';
import { DockerModule } from './modules/docker/docker.module';
import { GithubModule } from './utils/github/github.module';
import { ArkValidationPipe } from 'nestjs-arktype';
import { AppConfigModule } from './modules/app-config/app-config.module';
import { CustomAppsModule } from './modules/custom-apps/custom-apps.module';
import { DesktopPreferencesModule } from './modules/desktop-preferences/desktop-preferences.module';
import { HostUpdatesModule } from './modules/host-updates/host-updates.module';
import { restorationMiddleware } from './common/restoration-status';
import { DockerAppsModule } from './modules/docker-apps/docker-apps.module';
import { ClusterModule } from './modules/cluster/cluster.module';
import { SystemBackupsModule } from './modules/system-backups/system-backups.module';
import { HostTransferModule } from './modules/host-transfer/host-transfer.module';
import { BackupMaintenanceInterceptor, backupMaintenanceMiddleware } from './common/backup-maintenance';
import { ResetModule } from './modules/system-reset/reset.module';
import { ThemesModule } from './modules/themes/themes.module';
import { ThemesWithOrbisModule } from './modules/themes/themes-with-orbis.module';
import { SettingsBackupsModule } from './modules/system-backups/settings-backups.module';
import { WidgetsModule } from './modules/widgets/widgets.module';
import { AgentAccessModule } from './modules/agent-access/agent-access.module';
import { AssistantModule } from './modules/assistant/assistant.module';

const DEFAULT_THROTTLE_TTL = 60_000;
const DEFAULT_THROTTLE_LIMIT = 300;

const imports: NonNullable<ModuleMetadata['imports']> = [
  ThrottlerModule.forRoot({
    throttlers: [{ ttl: DEFAULT_THROTTLE_TTL, limit: DEFAULT_THROTTLE_LIMIT }],
    errorMessage: 'Too many tries. Wait a minute, then try again.',
  }),
  SystemModule,
  PlatformAccessModule,
  I18nModule,
  AuthModule,
  UserModule,
  ConfigurationModule,
  DatabaseModule,
  CacheModule,
  LoggerModule,
  AppsModule,
  FilesystemModule,
  AppStoreModule,
  QueueModule,
  AppLifecycleModule,
  LinksModule,
  BackupsModule,
  HealthModule,
  MarketplaceModule,
  SSEModule,
  NetworkModule,
  UserConfigModule,
  MutexModule,
  DockerModule,
  GithubModule,
  CustomAppsModule,
  AppConfigModule,
  DesktopPreferencesModule,
  HostUpdatesModule,
  DockerAppsModule,
  ClusterModule,
  SystemBackupsModule,
  HostTransferModule,
  ThemesModule,
  ThemesWithOrbisModule,
  NearbyDiscoveryModule,
  ResetModule,
  SettingsBackupsModule,
  AgentAccessModule,
  WidgetsModule,
  AssistantModule,
];

if (process.env.NODE_ENV === 'production') {
  const frontend = path.join(APP_DIR, 'assets', 'frontend');
  const chunks = path.join(frontend, 'assets');
  imports.push(
    ServeStaticModule.forRoot({
      rootPath: frontend,
      exclude: ['/api*path'],
      serveStaticOptions: {
        setHeaders: (response, file) => {
          if (file === path.join(frontend, 'index.html')) response.setHeader('Cache-Control', 'no-cache');
          // Vite's generated chunks change URL whenever their bytes change.
          if (path.dirname(file) === chunks && /-[\w-]{8}\.(?:js|css)$/.test(path.basename(file))) {
            response.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
          }
        },
      },
    }),
  );
} else {
  imports.push(import('./modules/debug/debug.module').then(({ DebugModule }) => ({ module: DebugModule })));
}

@Module({
  imports,
  providers: [
    AppService,
    LocalTlsService,
    NetworkSettingsService,
    { provide: APP_INTERCEPTOR, useClass: BackupMaintenanceInterceptor },
    {
      provide: APP_PIPE,
      useClass: ArkValidationPipe,
    },
    {
      provide: APP_FILTER,
      useFactory: (logger: LoggerService) => new MainExceptionFilter(logger),
      inject: [LoggerService],
    },
    {
      provide: APP_GUARD,
      useClass: ThrottlerGuard,
    },
  ],
  controllers: [AppController],
})
export class AppModule implements NestModule {
  configure(consumer: MiddlewareConsumer) {
    consumer.apply(restorationMiddleware, backupMaintenanceMiddleware, AuthMiddleware).forRoutes('*all');
  }
}
