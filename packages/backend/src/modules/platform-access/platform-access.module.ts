import { ConfigurationModule } from '@/core/config/configuration.module';
import { Module } from '@nestjs/common';
import { SSEModule } from '@/core/sse/sse.module';
import { AppsModule } from '../apps/apps.module';
import { DockerModule } from '../docker/docker.module';
import { PlatformAccessController } from './platform-access.controller';
import { PlatformAccessService } from './platform-access.service';

@Module({
  imports: [AppsModule, ConfigurationModule, DockerModule, SSEModule],
  controllers: [PlatformAccessController],
  providers: [PlatformAccessService],
  exports: [PlatformAccessService],
})
export class PlatformAccessModule {}
