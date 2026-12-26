import { AppPorts } from './services/app-ports';
import { castAppUrn } from '@/common/helpers/app-helpers';
import {
  BadRequestException,
  Optional,
  Body,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  Headers,
  Header,
  Param,
  Patch,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { AuthGuard } from '../auth/auth.guard';
import { MeantInstallation } from './app-installation.decorator';
import { type AppInstallation, AppLifecycleService } from './app-lifecycle.service';
import {
  AppFormBody,
  AppJobDto,
  FinishUpdateBody,
  LifecycleRequestDto,
  UnfinishedUpdateDto,
  RestoreAppBody,
  UninstallAppBody,
  UpdateAppBody,
} from './dto/app-lifecycle.dto';
import { ApiHeader, ApiQuery, ApiResponse } from '@nestjs/swagger';
import { detailsFor } from '../tasks/task-failure';
import { AppJobService } from './services/app-job.service';
import type { Request } from 'express';
import { InstallRecoveryReviewService } from './services/install-recovery-review.service';

@UseGuards(AuthGuard)
@Controller('app-lifecycle')
export class AppLifecycleController {
  constructor(
    private readonly appLifecycleService: AppLifecycleService,
    private readonly installRecoveryReview: InstallRecoveryReviewService,
    private readonly jobs: AppJobService,
    @Optional() private readonly ports?: AppPorts,
  ) {}

  @Get(':urn/job')
  @Header('Cache-Control', 'private, no-store')
  @ApiResponse({ type: AppJobDto })
  @ApiQuery({ name: 'requestId', required: false, type: String })
  async getAppJob(@Param('urn') urn: string, @Query('requestId') requestId?: string) {
    if (requestId && !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(requestId))
      throw new BadRequestException('Invalid operation identifier.');
    return AppJobDto.parse(await this.jobs.getJob(castAppUrn(urn), requestId));
  }

  @Post(':urn/jobs/:requestId/cancel')
  @Header('Cache-Control', 'private, no-store')
  @ApiResponse({ type: AppJobDto })
  async cancelAppJob(@Param('urn') urn: string, @Param('requestId') requestId: string) {
    if (!/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(requestId))
      throw new BadRequestException('Invalid operation identifier.');
    return AppJobDto.parse(await this.jobs.cancel(castAppUrn(urn), requestId));
  }

  @Get(':urn/jobs/:requestId/install-form')
  @Header('Cache-Control', 'private, no-store')
  failedInstallForm(@Req() request: Request, @Param('urn') urn: string, @Param('requestId') requestId: string) {
    if (request.authMethod !== 'session' || request.user?.operator !== true)
      throw new ForbiddenException('An operator session is required to read what was entered for an install.');
    return { form: this.appLifecycleService.failedInstallForm(castAppUrn(urn), requestId, request.user.id) };
  }

  @Get(':urn/install-recovery')
  @Header('Cache-Control', 'private, no-store')
  reviewInterruptedInstall(@Req() request: Request, @Param('urn') urn: string) {
    if (request.authMethod !== 'session' || request.user?.operator !== true) {
      throw new ForbiddenException('An operator session is required to review an interrupted install.');
    }
    let appUrn: ReturnType<typeof castAppUrn>;
    try {
      appUrn = castAppUrn(urn);
    } catch {
      throw new BadRequestException('Invalid application identifier.');
    }
    return this.installRecoveryReview.review(appUrn);
  }

  @Post(':urn/ports')
  @Header('Cache-Control', 'private, no-store')
  async checkAppPorts(@Param('urn') urn: string, @Body() body: AppFormBody) {
    return this.ports?.preview(castAppUrn(urn), body) ?? { notices: [] };
  }

  @Post(':urn/install')
  @ApiResponse({ type: LifecycleRequestDto })
  @ApiQuery({ name: 'requireNew', required: false, type: Boolean })
  @ApiQuery({ name: 'repository', required: false, type: String })
  async installApp(
    @Req() request: Request,
    @Param('urn') urn: string,
    @Body() body: AppFormBody,
    @Query('requireNew') requireNew?: string,
    @Query('repository') repository?: string,
    @Query('previous') previous?: string,
  ) {
    const res = await this.appLifecycleService.installApp({
      appUrn: castAppUrn(urn),
      form: body,
      requireNew: requireNew === 'true',
      ...(requireNew === 'true' && { previous: previous && /^[a-f0-9]{32}$/.test(previous) ? previous : 'none' }),
      ...(repository && { repository }),
      userId: request.user?.id,
    });
    return LifecycleRequestDto.parse(res, { reportOnly: true });
  }

  @Post(':urn/start')
  @ApiResponse({ type: LifecycleRequestDto })
  async startApp(@Param('urn') urn: string, @MeantInstallation() installation?: AppInstallation) {
    const res = await this.appLifecycleService.startApp({ appUrn: castAppUrn(urn), installation });
    return LifecycleRequestDto.parse(res, { reportOnly: true });
  }

  @Post(':urn/stop')
  @ApiResponse({ type: LifecycleRequestDto })
  async stopApp(@Param('urn') urn: string, @MeantInstallation() installation?: AppInstallation) {
    const res = await this.appLifecycleService.stopApp({ appUrn: castAppUrn(urn), installation });
    return LifecycleRequestDto.parse(res, { reportOnly: true });
  }

  @Post(':urn/restart')
  @ApiResponse({ type: LifecycleRequestDto })
  async restartApp(@Param('urn') urn: string, @MeantInstallation() installation?: AppInstallation) {
    const res = await this.appLifecycleService.restartApp({ appUrn: castAppUrn(urn), installation });
    return LifecycleRequestDto.parse(res, { reportOnly: true });
  }

  @Delete(':urn/uninstall')
  @ApiResponse({ type: LifecycleRequestDto })
  async uninstallApp(@Param('urn') urn: string, @Body() body: UninstallAppBody, @MeantInstallation() installation?: AppInstallation) {
    const res = await this.appLifecycleService.uninstallApp({ appUrn: castAppUrn(urn), removeBackups: body.removeBackups, installation });
    return LifecycleRequestDto.parse(res, { reportOnly: true });
  }

  @Post(':urn/reset')
  @ApiResponse({ type: LifecycleRequestDto })
  async resetApp(@Param('urn') urn: string, @MeantInstallation() installation?: AppInstallation) {
    const res = await this.appLifecycleService.resetApp({ appUrn: castAppUrn(urn), installation });
    return LifecycleRequestDto.parse(res, { reportOnly: true });
  }

  @Post(':urn/restore')
  @ApiResponse({ type: LifecycleRequestDto })
  async restoreApp(@Param('urn') urn: string, @Body() { filename }: RestoreAppBody, @MeantInstallation() installation?: AppInstallation) {
    const res = await this.appLifecycleService.restoreApp({ appUrn: castAppUrn(urn), filename, installation });
    return LifecycleRequestDto.parse(res, { reportOnly: true });
  }

  @Patch(':urn/update')
  @ApiResponse({ type: LifecycleRequestDto })
  async updateApp(@Param('urn') urn: string, @Body() body: UpdateAppBody, @MeantInstallation() installation?: AppInstallation) {
    const res = await this.appLifecycleService.updateApp({ appUrn: castAppUrn(urn), ...body, installation });
    return LifecycleRequestDto.parse(res, { reportOnly: true });
  }

  @Get(':urn/unfinished-update')
  @Header('Cache-Control', 'private, no-store')
  @ApiResponse({ type: UnfinishedUpdateDto })
  async getUnfinishedUpdate(@Req() request: Request, @Param('urn') urn: string) {
    const unfinished = await this.appLifecycleService.unfinishedUpdate(castAppUrn(urn));
    return UnfinishedUpdateDto.parse({ unfinished: unfinished && detailsFor(request.user, unfinished) });
  }

  @Post(':urn/unfinished-update')
  @ApiResponse({ type: LifecycleRequestDto })
  async finishUpdate(@Param('urn') urn: string, @Body() body: FinishUpdateBody) {
    const res = await this.appLifecycleService.finishUpdate(castAppUrn(urn), body);
    return LifecycleRequestDto.parse(res, { reportOnly: true });
  }

  @Patch(':urn/update-config')
  @ApiHeader({ name: 'if-match', required: false, description: 'The revision the editor began with.' })
  @ApiResponse({ type: LifecycleRequestDto })
  async updateAppSettings(
    @Param('urn') urn: string,
    @Body() body: AppFormBody,
    @Headers('if-match') loaded?: string,
    @MeantInstallation() installation?: AppInstallation,
  ) {
    const res = await this.appLifecycleService.updateAppSettings({ appUrn: castAppUrn(urn), form: body, loaded, installation });
    return LifecycleRequestDto.parse(res, { reportOnly: true });
  }

  @Patch('update-all')
  @ApiResponse({
    status: 200,
    schema: { type: 'object', required: ['skipped'], properties: { skipped: { type: 'array', items: { type: 'string' } } } },
  })
  async updateAllApps() {
    return this.appLifecycleService.updateAllApps();
  }

  @Post('start-all')
  async startAllApps() {
    return this.appLifecycleService.startAllApps();
  }

  @Post('stop-all')
  async stopAllApps() {
    return this.appLifecycleService.stopAllApps();
  }

  @Post('restart-all')
  async restartAllApps() {
    return this.appLifecycleService.restartAllApps();
  }
}
