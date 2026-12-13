import { ConfigurationModule } from '@/core/config/configuration.module';
import { Module } from '@nestjs/common';
import { AppsModule } from '../apps/apps.module';
import { PlatformAccessController } from './platform-access.controller';
import { PlatformAccessService } from './platform-access.service';

@Module({
  imports: [AppsModule, ConfigurationModule],
  controllers: [PlatformAccessController],
  providers: [PlatformAccessService],
  exports: [PlatformAccessService],
})
export class PlatformAccessModule {}
