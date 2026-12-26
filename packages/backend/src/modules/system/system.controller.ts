import { BadRequestException, Controller, ForbiddenException, Get, Header, Query, Req, Res, UseGuards } from '@nestjs/common';
import type { Request, Response } from 'express';
import { AuthGuard } from '../auth/auth.guard';
import { LoadDto } from './dto/system.dto';
import { SystemService } from './system.service';
import { ApiResponse } from '@nestjs/swagger';
import { OrbisReleaseService } from './orbis-release.service';
import { ContainerTelemetryService } from './container-telemetry.service';
import { MetricHistoryService } from './metric-history.service';
import { HostTelemetryService } from './host-telemetry.service';
import { HostProcessesService } from './host-processes.service';
import { HostSensorsService } from './host-sensors.service';
import { DriveHealthService } from './drive-health.service';
import { HostDeviceHistoryService } from './host-device-history.service';
import { parseHostHistorySelection } from './host-device-history.model';
import { metricHistoryRanges, type MetricHistoryRange } from '@runtipi/common/schemas';
import { OrbisReleaseChannelsService } from './orbis-release-channels.service';
import { SentinelService } from './sentinel.service';
import { InstalledSoftwareService } from './installed-software.service';

@Controller('system')
export class SystemController {
  private requireChannel(channel: unknown): 'stable' | 'nightly' | undefined {
    if (channel === undefined || channel === 'stable' || channel === 'nightly') return channel;
    throw new BadRequestException('Choose a valid Orbis release channel.');
  }

  constructor(
    private readonly systemService: SystemService,
    private readonly orbisReleases: OrbisReleaseService,
    private readonly containers: ContainerTelemetryService,
    private readonly history: MetricHistoryService,
    private readonly host: HostTelemetryService,
    private readonly processes: HostProcessesService,
    private readonly hostHistory: HostDeviceHistoryService,
    private readonly sensors: HostSensorsService,
    private readonly drives: DriveHealthService,
    private readonly channels: OrbisReleaseChannelsService,
    private readonly sentinel: SentinelService,
    private readonly installedSoftware: InstalledSoftwareService,
  ) {}

  @UseGuards(AuthGuard)
  @Get('/load')
  @ApiResponse({ type: LoadDto })
  async systemLoad() {
    const res = await this.systemService.getSystemLoad();
    return LoadDto.parse(res, { reportOnly: true });
  }

  @UseGuards(AuthGuard)
  @Get('/telemetry')
  async telemetry() {
    return this.systemService.getTelemetry();
  }

  @UseGuards(AuthGuard)
  @Get('/host-telemetry')
  hostTelemetry() {
    return this.host.read();
  }

  @UseGuards(AuthGuard)
  @Get('/containers')
  containerTelemetry(@Query('view') view?: string) {
    return this.containers.read(view === 'health' ? 'health' : 'metrics');
  }

  @UseGuards(AuthGuard)
  @Get('/host-processes')
  hostProcesses() {
    return this.processes.read();
  }

  @UseGuards(AuthGuard)
  @Get('/host-sensors')
  hostSensors() {
    return this.sensors.read();
  }

  @UseGuards(AuthGuard)
  @Get('/drives')
  driveHealth() {
    return this.drives.read();
  }

  @UseGuards(AuthGuard)
  @Get('/host-history')
  hostDeviceHistory(@Query('range') range: unknown = '1h', @Query('device') device: unknown = undefined) {
    if (typeof range !== 'string' || !Object.hasOwn(metricHistoryRanges, range)) throw new BadRequestException('Unsupported history range');
    let selection: ReturnType<typeof parseHostHistorySelection>;
    try {
      selection = parseHostHistorySelection(device);
    } catch {
      throw new BadRequestException('Unsupported history device');
    }
    return this.hostHistory.read(range as MetricHistoryRange, selection);
  }

  @UseGuards(AuthGuard)
  @Get('/history')
  metricHistory(@Query('range') range: unknown = '1h') {
    if (typeof range !== 'string' || !Object.hasOwn(metricHistoryRanges, range)) throw new BadRequestException('Unsupported history range');
    return this.history.read(range as MetricHistoryRange);
  }

  @UseGuards(AuthGuard)
  @Get('/build')
  build() {
    const internal = process.env.ORBIS_INTERNAL_BUILD;
    const internalBuild = internal && /^[a-f0-9]{12}$/.test(internal) ? internal : null;
    return {
      ...(internalBuild ? { internalBuild } : {}),
      version: process.env.ORBIS_VERSION || 'development',
      name: process.env.ORBIS_NAME || null,
      commit: process.env.ORBIS_COMMIT || null,
      imageDigest: process.env.ORBIS_IMAGE_DIGEST || null,
      runtipiCompatibility: process.env.TIPI_VERSION?.replace(/^v(?=\d)/, '') || null,
    };
  }

  @UseGuards(AuthGuard)
  @Get('/installed-software')
  installedSoftwareVersions() {
    return this.installedSoftware.read();
  }

  @UseGuards(AuthGuard)
  @Header('Cache-Control', 'private, no-store')
  @Get('/docker-integrations')
  dockerIntegrations(@Req() request: Request) {
    if (request.user?.operator !== true) throw new ForbiddenException('An operator session is required.');
    return this.installedSoftware.readIntegrations();
  }

  @UseGuards(AuthGuard)
  @Get('/sentinel')
  sentinelStatus() {
    return this.sentinel.read();
  }

  @UseGuards(AuthGuard)
  @Get('/orbis-release-channels')
  orbisReleaseChannels() {
    return this.channels.status();
  }

  @UseGuards(AuthGuard)
  @Get('/orbis-release')
  async latestOrbisRelease(@Query('channel') channel: unknown, @Res() response: Response) {
    const selected = this.requireChannel(channel) ?? (await this.channels.read()).channel;
    const [release, installedStatus] = await Promise.all([this.orbisReleases.latest(selected), this.orbisReleases.installedStatus()]);
    const result = release && installedStatus ? { ...release, installedStatus } : release;
    response.json(result);
    return result;
  }

  @UseGuards(AuthGuard)
  @Get('/orbis-release-history')
  async orbisReleaseHistory(@Query('installed') installed: unknown, @Query('target') target: unknown, @Query('channel') channel: unknown) {
    return this.orbisReleases.history(installed, target, this.requireChannel(channel) ?? (await this.channels.read()).channel);
  }

  @Get('/certificate')
  async downloadLocalCertificate(@Res() res: Response) {
    const cert = await this.systemService.getLocalCertificate();

    res.set({
      'Content-Type': 'application/x-pem-file',
      'Content-Disposition': 'attachment; filename=cert.pem',
    });

    return res.send(cert);
  }
}
