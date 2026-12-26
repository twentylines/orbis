import { isRecord } from '@/common/values';
import { AuthGuard } from '@/modules/auth/auth.guard';
import { BadRequestException, Body, Controller, ForbiddenException, HttpCode, Post, Req, UseGuards } from '@nestjs/common';
import { ApiExcludeEndpoint } from '@nestjs/swagger';
import type { Request } from 'express';
import { HostUpdatesGuard } from './host-updates.guard';
import { HostUpdatesService } from './host-updates.service';

@UseGuards(AuthGuard, HostUpdatesGuard)
@Controller('host-updates')
export class OrbisPowerController {
  constructor(private readonly hostUpdates: HostUpdatesService) {}

  @Post('orbis/power')
  @ApiExcludeEndpoint()
  @HttpCode(202)
  orbisPower(@Req() request: Request, @Body() body: unknown) {
    const person = !request.agent && Boolean(request.dashboardSessionId);
    if (!person && !request.agent?.fullControl) throw new ForbiddenException('Full Control is required.');
    if (!isRecord(body) || Object.keys(body).length !== 1) throw new BadRequestException('Choose one power action.');
    if (person && body.action === 'poweroff') throw new ForbiddenException('Turn the server off in Sentinel.');
    return this.hostUpdates.orbisPower(body.action);
  }
}
