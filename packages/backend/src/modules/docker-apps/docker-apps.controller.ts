import type { Request } from 'express';
import { Body, Controller, ForbiddenException, Get, Header, Param, Post, Req, UseGuards } from '@nestjs/common';
import { createArkDto } from 'nestjs-arktype';
import { type } from 'arktype';
import { AuthGuard } from '../auth/auth.guard';
import { DockerAppsService } from './docker-apps.service';

function requireDockerOperator(request: Request) {
  if (request.authMethod !== 'session' || request.user?.operator !== true) throw new ForbiddenException('Sign in as an operator.');
}

class DockerLogsDto extends createArkDto(type({ containerId: /^[a-f0-9]{64}$/, powerKey: /^[a-f0-9]{64}$/ }).onUndeclaredKey('reject'), {
  name: 'DockerLogsDto',
}) {}

class DockerPowerDto extends createArkDto(type({ action: "'start' | 'stop' | 'restart'", powerKey: /^[a-f0-9]{64}$/ }).onUndeclaredKey('reject'), {
  name: 'DockerPowerDto',
}) {}

class UninstallDockerAppDto extends createArkDto(type({ reviewId: /^[a-f0-9]{64}$/, name: type('string').moreThanLength(0).lessThanLength(512) }), {
  name: 'UninstallDockerAppDto',
}) {}

class DockerReviewsDto extends createArkDto(
  type({
    ids: type(/^[a-f0-9]{64}$/)
      .array()
      .atLeastLength(1)
      .atMostLength(512),
  }),
  {
    name: 'DockerReviewsDto',
  },
) {}

@Controller('docker-apps')
@UseGuards(AuthGuard)
export class DockerAppsController {
  constructor(private readonly apps: DockerAppsService) {}

  @Get()
  list() {
    return this.apps.read();
  }

  @Post(':id/logs')
  @Header('Cache-Control', 'no-store')
  logs(@Req() request: Request, @Param('id') id: string, @Body() body: DockerLogsDto) {
    requireDockerOperator(request);
    return this.apps.logs(id, body.powerKey, body.containerId);
  }

  @Post(':id/power')
  power(@Req() request: Request, @Param('id') id: string, @Body() body: DockerPowerDto) {
    requireDockerOperator(request);
    return this.apps.power(id, body.powerKey, body.action);
  }

  @Get(':id/uninstall')
  review(@Param('id') id: string) {
    return this.apps.removalReview(id);
  }

  @Post('removal-reviews')
  reviews(@Body() body: DockerReviewsDto) {
    return this.apps.removalReviews(body.ids);
  }

  @Post(':id/uninstall')
  uninstall(@Param('id') id: string, @Body() body: UninstallDockerAppDto) {
    return this.apps.uninstall(id, body.reviewId, body.name);
  }
}
