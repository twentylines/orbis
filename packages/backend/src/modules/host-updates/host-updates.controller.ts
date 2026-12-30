import { ApiBody } from '@nestjs/swagger';
import type { Request } from 'express';
import { sha256Hex, isRecord } from '@/common/values';
import fs from 'node:fs/promises';
import path from 'node:path';
import { ConfigurationService } from '@/core/config/configuration.service';
import { AuthGuard } from '@/modules/auth/auth.guard';
import { BadRequestException, Body, ConflictException, Controller, Get, Header, HttpCode, Post, Put, Query, Req, UseGuards } from '@nestjs/common';
import { AuthService } from '@/modules/auth/auth.service';
import { backupCredentials, backupOperator } from '../system-backups/backup-access';
import { AppLifecycleService } from '../app-lifecycle/app-lifecycle.service';
import { HostUpdatesGuard } from './host-updates.guard';
import { HostUpdatesService, withoutBackup, type HostAppDataReview, type HostAppDataStatus } from './host-updates.service';
import { OrbisDowngradeService } from './orbis-downgrade.service';

const applyBody = (stable = false) =>
  ApiBody({
    schema: {
      type: 'object',
      additionalProperties: false,
      required: ['planId'],
      properties: { planId: { type: 'string' }, withoutBackup: { type: 'boolean' }, ...(stable ? { force: { type: 'boolean' } } : {}) },
    },
  });

function only(body: unknown, field: string, problem: string) {
  const value = isRecord(body) && Object.keys(body).length === 1 ? body[field] : undefined;
  if (typeof value !== 'string' || !value.trim() || value.length > 4096) throw new BadRequestException(problem);
  return { [field]: value };
}

@UseGuards(AuthGuard, HostUpdatesGuard)
@Controller('host-updates')
export class HostUpdatesController {
  constructor(
    private readonly hostUpdates: HostUpdatesService,
    private readonly downgrades: OrbisDowngradeService,
    private readonly config: ConfigurationService,
    private readonly apps: AppLifecycleService,
    private readonly auth: AuthService,
  ) {}

  @Put('channel')
  changeChannel(@Body() body: Record<string, unknown>) {
    if (
      !body ||
      Array.isArray(body) ||
      !['stable', 'nightly'].includes(String(body.channel)) ||
      typeof body.channel !== 'string' ||
      typeof body.revision !== 'string' ||
      body.revision.length > 64 ||
      Object.keys(body).some((key) => !['channel', 'revision', 'acknowledgeNightly'].includes(key)) ||
      ('acknowledgeNightly' in body && typeof body.acknowledgeNightly !== 'boolean')
    )
      throw new BadRequestException('Confirm one update channel and its displayed revision.');
    if (body.channel === 'nightly' && body.acknowledgeNightly !== true)
      throw new BadRequestException('Confirm the Preview warning before enabling it.');
    return this.hostUpdates.changeReleaseChannel(body.channel as 'stable' | 'nightly', body.revision, body.acknowledgeNightly === true);
  }

  @Post('channel/stable/plan')
  @HttpCode(200)
  stableChannelPlan(@Body() body: Record<string, unknown>) {
    if (!body || Array.isArray(body) || Object.keys(body).some((key) => key !== 'force') || ('force' in body && typeof body.force !== 'boolean'))
      throw new BadRequestException('Review one Stable installation.');
    return this.downgrades.planStable(body.force === true);
  }

  @applyBody(true)
  @Post('channel/stable/apply')
  @HttpCode(202)
  stableChannelApply(@Body() body: Record<string, unknown>) {
    if (!body || Array.isArray(body) || typeof body.planId !== 'string' || ('force' in body && typeof body.force !== 'boolean'))
      throw new BadRequestException('Confirm one reviewed Stable installation.');
    return this.downgrades.apply(body.planId, body.force === true, withoutBackup(body, true));
  }

  @Get('release-compatibility')
  releaseCompatibility(@Query() query: Record<string, unknown>) {
    if (!query || Object.keys(query).length !== 1 || typeof query.tag !== 'string') {
      throw new BadRequestException('Choose one published Orbis release.');
    }
    return this.downgrades.releaseCompatibility(query.tag);
  }

  @Get('ssh')
  @Header('Cache-Control', 'no-store')
  ssh() {
    return this.hostUpdates.ssh();
  }

  /** Letting people in needs the password again. Shutting them out does not. */
  @Post('ssh')
  @HttpCode(200)
  async changeSsh(@Body() body: unknown, @Req() request: Request) {
    const { enabled, ...proof } = isRecord(body) ? body : {};
    if (typeof enabled !== 'boolean' || (!enabled && Object.keys(proof).length)) throw new BadRequestException('Turn SSH on or off.');
    if (enabled) {
      if (!proof.password) throw new BadRequestException('Turning SSH on needs your account password.');
      const { password, totpCode } = backupCredentials(proof);
      await this.auth.verifySensitiveAction(backupOperator(request), password, totpCode);
    }
    return this.hostUpdates.changeSsh(enabled);
  }

  @Get('status')
  @Header('Cache-Control', 'no-store')
  status() {
    return this.hostUpdates.status();
  }

  @Post('completion-notice')
  @HttpCode(200)
  async completionNotice(@Body() body: { id?: string; restore?: boolean }, @Req() request?: Request) {
    const status = await this.hostUpdates.status();
    if (body?.restore === true) {
      const notice = status.restoreNotice;
      if (!status.available || !notice?.id || notice.id !== body.id || !request?.user?.operator) return { show: false };
      return this.claimNotice(`restore-notice-${sha256Hex(`${request.user.id}/${notice.id}`)}`);
    }
    const job = status.job;
    if (
      !status.available ||
      !job?.id ||
      job.id !== body?.id ||
      job.state !== 'complete' ||
      !status.imageMatches ||
      status.coreState !== 'running' ||
      status.coreHealth !== 'healthy' ||
      !job.targetTag ||
      job.targetTag !== status.currentTag ||
      job.targetTag !== process.env.ORBIS_VERSION
    )
      return { show: false };
    return this.claimNotice(`update-notice-${sha256Hex(job.id)}`);
  }

  private async claimNotice(name: string) {
    const file = path.join(this.config.get('directories').dataDir, 'state', name);
    try {
      await fs.writeFile(file, '', { flag: 'wx', mode: 0o600 });
      return { show: true };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') return { show: false };
      throw error;
    }
  }

  @Get('packages')
  packages() {
    return this.hostUpdates.packages();
  }

  @Post('drives/tools/plan')
  @HttpCode(200)
  smartToolsPlan(@Body() body: Record<string, unknown>) {
    if (!isRecord(body) || Object.keys(body).length) {
      throw new BadRequestException('Review smartmontools installation without additional options.');
    }
    return this.hostUpdates.smartToolsPlan();
  }

  @Post('drives/tools/apply')
  @HttpCode(202)
  smartToolsApply(@Body() body: Record<string, unknown>) {
    if (!isRecord(body) || Object.keys(body).length !== 1 || !Object.hasOwn(body, 'planId')) {
      throw new BadRequestException('Confirm one reviewed smartmontools installation.');
    }
    return this.hostUpdates.smartToolsApply(body.planId);
  }

  @Get('tailscale/setup')
  @Header('Cache-Control', 'private, no-store')
  tailscaleSetupStatus() {
    return this.hostUpdates.tailscaleSetup(false);
  }

  @Post('tailscale/setup')
  @Header('Cache-Control', 'private, no-store')
  @HttpCode(202)
  tailscaleSetup(@Body() body: Record<string, unknown>) {
    if (!isRecord(body) || Object.keys(body).length) throw new BadRequestException('Private access setup takes no options.');
    return this.hostUpdates.tailscaleSetup(true);
  }

  @Post('drives/test')
  @HttpCode(202)
  driveTest(@Body() body: Record<string, unknown>) {
    if (!body || Array.isArray(body) || Object.keys(body).length !== 2 || !('id' in body) || !('kind' in body)) {
      throw new BadRequestException('Choose one drive and a supported self-test.');
    }
    return this.hostUpdates.driveTest(body.id, body.kind);
  }

  @Get('app-data')
  @Header('Cache-Control', 'private, no-store')
  appData() {
    return this.hostUpdates.appData<HostAppDataStatus>();
  }

  @Post('app-data/check')
  @HttpCode(200)
  appDataCheck(@Body() body: unknown) {
    return this.hostUpdates.appData<HostAppDataReview>('/check', only(body, 'folder', 'Choose one folder for the app data.'));
  }

  @Post('app-data/move')
  @HttpCode(202)
  appDataMove(@Body() body: unknown) {
    return this.hostUpdates.appData<HostAppDataStatus>('/move', only(body, 'folder', 'Choose one folder for the app data.'));
  }

  @Post('app-data/cancel')
  @HttpCode(202)
  appDataCancel(@Body() body: unknown) {
    return this.hostUpdates.appData<HostAppDataStatus>('/cancel', only(body, 'id', 'Choose the running move.'));
  }

  @Post('app-data/old/remove')
  @HttpCode(202)
  appDataRemoveOld(@Body() body: unknown) {
    return this.hostUpdates.appData<HostAppDataStatus>('/old/remove', only(body, 'path', 'Choose one old copy of the app data.'));
  }

  @Post('app-data/go-on')
  @HttpCode(202)
  appDataGoOn(@Body() body: unknown) {
    if (
      !isRecord(body) ||
      Object.keys(body).length !== 2 ||
      typeof body.copy !== 'boolean' ||
      typeof body.id !== 'string' ||
      !/^[a-f0-9]{64}$/.test(body.id)
    )
      throw new BadRequestException('Reload the page and confirm which app data to use.');
    return this.hostUpdates.appData<HostAppDataStatus>('/go-on', { copy: body.copy, id: body.id });
  }

  /** Older versions could give the apps another folder than the one Orbis itself uses. */
  @Post('app-data/settle')
  @HttpCode(202)
  async appDataSettle(@Body() body: unknown) {
    if (!isRecord(body) || Object.keys(body).length !== 0) throw new BadRequestException('This action takes no options.');
    const { split, home } = await this.hostUpdates.appData<HostAppDataStatus>();
    if (!split) throw new ConflictException('Orbis and the apps use the same folder already.');
    if (path.basename(home) !== 'app-data') throw new ConflictException(`Orbis cannot use ${home} for the apps. The folder must be called app-data.`);
    await this.config.settleAppDataPath(path.dirname(home), () => this.apps.restartAllApps());
    return this.hostUpdates.appData<HostAppDataStatus>();
  }

  @Get('restart')
  restartStatus() {
    return this.hostUpdates.restartStatus();
  }

  @Post('restart/plan')
  @HttpCode(200)
  restartPlan(@Body() body: Record<string, unknown>) {
    if (!isRecord(body) || Object.keys(body).length !== 0) {
      throw new BadRequestException('Review a server restart without additional options.');
    }
    return this.hostUpdates.restartPlan();
  }

  @Post('restart/apply')
  @HttpCode(202)
  restartApply(@Body() body: Record<string, unknown>) {
    if (!body || typeof body !== 'object' || Object.keys(body).length !== 1 || !('planId' in body)) {
      throw new BadRequestException('Confirm one reviewed server restart.');
    }
    return this.hostUpdates.restartApply(body.planId);
  }

  @Get('packages/changelog')
  packageChangelog(@Query('name') name: string) {
    return this.hostUpdates.packageChangelog(name);
  }

  @Get('packages/job')
  packageJob() {
    return this.hostUpdates.packageJob();
  }

  @Post('packages/setup')
  @HttpCode(202)
  packageSetup(@Body() body: Record<string, unknown>) {
    if (!isRecord(body) || Object.keys(body).length !== 0) {
      throw new BadRequestException('Install update tools without additional options.');
    }
    return this.hostUpdates.packageSetup();
  }

  @Post('packages/refresh')
  @HttpCode(202)
  packageRefresh(@Body() body: Record<string, unknown>) {
    if (!isRecord(body) || Object.keys(body).length !== 0) {
      throw new BadRequestException('Check for system updates without additional options.');
    }
    return this.hostUpdates.packageRefresh();
  }

  @Post('packages/plan')
  @HttpCode(200)
  packagePlan(@Body() body: Record<string, unknown>) {
    if (isRecord(body) && Object.keys(body).length === 1) {
      if (body.fullUpgrade === true) return this.hostUpdates.packagePlan('all');
      if (Array.isArray(body.names)) return this.hostUpdates.packagePlan(body.names);
    }
    throw new BadRequestException('Choose host packages to review.');
  }

  @Post('packages/apply')
  @HttpCode(202)
  packageApply(@Body() body: Record<string, unknown>) {
    if (!body || typeof body !== 'object' || Object.keys(body).length !== 1 || !('planId' in body)) {
      throw new BadRequestException('Apply one reviewed package plan.');
    }
    return this.hostUpdates.packageApply(body.planId);
  }

  @Post('plan')
  @HttpCode(200)
  plan(@Body() body: Record<string, unknown>) {
    if (!body || Object.keys(body).length !== 1) throw new BadRequestException('Choose one release tag.');
    return this.hostUpdates.plan(body.tag);
  }

  @Post('download')
  @HttpCode(200)
  download(@Body() body: Record<string, unknown>) {
    if (!body || Object.keys(body).length !== 1) throw new BadRequestException('Choose one update plan.');
    return this.hostUpdates.download(body.planId);
  }

  @applyBody()
  @Post('apply')
  @HttpCode(202)
  apply(@Body() body: Record<string, unknown>) {
    const skip = withoutBackup(body);
    return this.hostUpdates.apply(body.planId, false, false, skip);
  }

  @ApiBody({ schema: { type: 'object', additionalProperties: false, required: ['jobId'], properties: { jobId: { type: 'string' } } } })
  @Post('cancel')
  @HttpCode(202)
  cancel(@Body() body: Record<string, unknown>) {
    return this.hostUpdates.cancel(only(body, 'jobId', 'Choose the update that is backing up.').jobId);
  }

  @Post('recover')
  @HttpCode(202)
  recover(@Body() body: Record<string, unknown>) {
    if (!body || Object.keys(body).length !== 1) throw new BadRequestException('Choose one interrupted job.');
    return this.hostUpdates.recover(body.jobId);
  }
}
