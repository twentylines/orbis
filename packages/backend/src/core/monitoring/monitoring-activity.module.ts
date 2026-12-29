import { Module } from '@nestjs/common';
import { MonitoringActivityService } from './monitoring-activity.service';
import { IdleMemoryService } from './idle-memory.service';
import { BrowserPresenceController } from './browser-presence.controller';

@Module({ controllers: [BrowserPresenceController], providers: [MonitoringActivityService, IdleMemoryService], exports: [MonitoringActivityService] })
export class MonitoringActivityModule {}
