import { isRecord } from '@/common/values';
import { BadRequestException, Body, Controller, Get, HttpCode, Param, Post, Req, Res, UseGuards } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import type { Request, Response } from 'express';
import { AuthGuard } from '../auth/auth.guard';
import { backupCredentials, backupOperator, optionalBackupCredentials } from './backup-access';
import { BackupRestoresService } from './backup-restores.service';

export function restoreRequest(body: unknown) {
  if (!isRecord(body)) throw new BadRequestException('Confirm the reviewed backup before restoring.');
  const { importId, manifestSha256, confirmation, ...credentials } = body as Record<string, unknown>;
  if (
    typeof importId !== 'string' ||
    !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(importId) ||
    typeof manifestSha256 !== 'string' ||
    !/^[a-f0-9]{64}$/.test(manifestSha256) ||
    confirmation !== 'replace-server'
  )
    throw new BadRequestException('Confirm the exact reviewed backup before restoring.');
  return { importId, manifestSha256, credentials: Object.keys(credentials).length ? backupCredentials(credentials) : undefined };
}
@Controller('system-backups/restores')
@UseGuards(AuthGuard)
export class BackupRestoresController {
  constructor(private readonly restores: BackupRestoresService) {}
  @Get()
  status(@Req() request: Request, @Res({ passthrough: true }) response: Response) {
    backupOperator(request);
    response.setHeader('Cache-Control', 'no-store');
    return this.restores.status();
  }
  @Post()
  @HttpCode(202)
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  start(@Req() request: Request, @Body() body: unknown) {
    const { importId, manifestSha256, credentials } = restoreRequest(body);
    return this.restores.start(importId, backupOperator(request), request, credentials, manifestSha256);
  }
  @Post(':id/cancel')
  @HttpCode(202)
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  cancel(@Req() request: Request, @Param('id') id: string, @Body() body: unknown) {
    return this.restores.cancel(id, backupOperator(request), request, optionalBackupCredentials(body));
  }
  @Post(':id/reuse')
  @HttpCode(201)
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  reuse(@Req() request: Request, @Param('id') id: string) {
    return this.restores.reuse(id, backupOperator(request));
  }
}
