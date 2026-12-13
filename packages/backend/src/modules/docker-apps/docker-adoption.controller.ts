import { BadRequestException, Body, Controller, ForbiddenException, Get, Header, Param, Post, Req, UseGuards } from '@nestjs/common';
import type { Request } from 'express';
import { createArkDto } from 'nestjs-arktype';
import { type } from 'arktype';
import { castAppUrn } from '@/common/helpers/app-helpers';
import { AuthGuard } from '../auth/auth.guard';
import { DockerAdoptionService } from './docker-adoption.service';

const appUrn = /^[a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,127}:[a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,127}$/;
const installId = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
class PrepareDockerAdoptionDto extends createArkDto(type({ appUrn, form: 'object' }).onUndeclaredKey('reject'), {
  name: 'PrepareDockerAdoptionDto',
}) {}
class ReviewDockerAdoptionDto extends createArkDto(type({ appUrn, installId }).onUndeclaredKey('reject'), { name: 'ReviewDockerAdoptionDto' }) {}
class ApplyDockerAdoptionDto extends createArkDto(
  type({
    appUrn,
    installId,
    reviewId: /^[a-f0-9]{64}$/,
    sourceWritersStopped: 'true',
  }).onUndeclaredKey('reject'),
  { name: 'ApplyDockerAdoptionDto' },
) {}

class CancelDockerAdoptionDto extends createArkDto(
  type({
    appUrn,
    reviewId: /^[a-f0-9]{64}$/,
  }).onUndeclaredKey('reject'),
  { name: 'CancelDockerAdoptionDto' },
) {}

function requireOperator(request: Request) {
  if (request.authMethod !== 'session' || request.user?.operator !== true)
    throw new ForbiddenException('An operator session is required for Docker adoption.');
}

function operator(request: Request, target: string) {
  requireOperator(request);
  try {
    return castAppUrn(target);
  } catch {
    throw new BadRequestException('Invalid catalogue app identifier.');
  }
}

@Controller('docker-apps/:id/adoption')
@UseGuards(AuthGuard)
export class DockerAdoptionController {
  constructor(private readonly adoption: DockerAdoptionService) {}

  @Get('status')
  @Header('Cache-Control', 'private, no-store')
  status(@Req() request: Request, @Param('id') id: string) {
    requireOperator(request);
    return this.adoption.status(id);
  }

  @Post('prepare')
  @Header('Cache-Control', 'private, no-store')
  prepare(@Req() request: Request, @Param('id') id: string, @Body() body: PrepareDockerAdoptionDto) {
    return this.adoption.prepare(id, operator(request, body.appUrn), body.form);
  }

  @Post('review')
  @Header('Cache-Control', 'private, no-store')
  review(@Req() request: Request, @Param('id') id: string, @Body() body: ReviewDockerAdoptionDto) {
    return this.adoption.review(id, operator(request, body.appUrn), body.installId);
  }

  @Post('apply')
  @Header('Cache-Control', 'private, no-store')
  apply(@Req() request: Request, @Param('id') id: string, @Body() body: ApplyDockerAdoptionDto) {
    const urn = operator(request, body.appUrn);
    if (body.sourceWritersStopped !== true) throw new BadRequestException('Confirm that every writer to the original storage was stopped.');
    return this.adoption.apply(id, urn, body.installId, body.reviewId);
  }

  @Post('cancel')
  @Header('Cache-Control', 'private, no-store')
  cancel(@Req() request: Request, @Param('id') id: string, @Body() body: CancelDockerAdoptionDto) {
    return this.adoption.cancel(id, operator(request, body.appUrn), body.reviewId);
  }
}
