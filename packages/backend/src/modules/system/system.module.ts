import { Module, type OnModuleInit, Optional } from '@nestjs/common';
import { ExchangeRatesController } from './exchange-rates.controller';
import { ExchangeRatesService } from './exchange-rates.service';
import { SystemController } from './system.controller';
import { HostMemoryService } from './host-memory.service';
import { SystemService } from './system.service';
import { OrbisReleaseService } from './orbis-release.service';
import { DockerModule } from '../docker/docker.module';
import { ContainerTelemetryService } from './container-telemetry.service';
import { AppsModule } from '../apps/apps.module';
import { MetricHistoryService } from './metric-history.service';
import { HostTelemetryService } from './host-telemetry.service';
import { HostProcessesService } from './host-processes.service';
import { HostSensorsService } from './host-sensors.service';
import { DriveHealthService } from './drive-health.service';
import { HostDeviceHistoryService } from './host-device-history.service';
import { MonitoringActivityModule } from '@/core/monitoring/monitoring-activity.module';
import { SSEModule } from '@/core/sse/sse.module';
import { SSEService } from '@/core/sse/sse.service';
import { OrbisReleaseChannelsService } from './orbis-release-channels.service';
import { SentinelService } from './sentinel.service';
import { SentinelReleasesService } from './sentinel-releases.service';
import { InstalledSoftwareService } from './installed-software.service';

@Module({
  imports: [DockerModule, AppsModule, MonitoringActivityModule, SSEModule],
  controllers: [SystemController, ExchangeRatesController],
  providers: [
    ExchangeRatesService,
    SystemService,
    HostMemoryService,
    InstalledSoftwareService,
    SentinelService,
    SentinelReleasesService,
    OrbisReleaseService,
    OrbisReleaseChannelsService,
    ContainerTelemetryService,
    MetricHistoryService,
    HostTelemetryService,
    HostProcessesService,
    HostSensorsService,
    DriveHealthService,
    HostDeviceHistoryService,
  ],
  exports: [
    SystemService,
    OrbisReleaseService,
    OrbisReleaseChannelsService,
    ContainerTelemetryService,
    MetricHistoryService,
    HostTelemetryService,
    HostProcessesService,
    HostSensorsService,
    DriveHealthService,
    HostDeviceHistoryService,
  ],
})
export class SystemModule implements OnModuleInit {
  constructor(
    private readonly systemService: SystemService,
    private readonly hostTelemetry: HostTelemetryService,
    @Optional() private readonly sseService?: SSEService,
  ) {}

  onModuleInit() {
    this.sseService?.registerTelemetrySampler(async () => {
      const [telemetryResult, hostResult] = await Promise.allSettled([this.systemService.getTelemetry(), this.hostTelemetry.read()]);
      return {
        ...(telemetryResult.status === 'fulfilled' ? { telemetry: telemetryResult.value } : {}),
        ...(hostResult.status === 'fulfilled' ? { hostTelemetry: hostResult.value } : {}),
      };
    });
  }
}
