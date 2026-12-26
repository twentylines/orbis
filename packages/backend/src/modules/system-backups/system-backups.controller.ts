import { Body, Controller, Delete, Get, HttpCode, Param, Post, Req, Res, StreamableFile, UseGuards } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import type { Request, Response } from 'express';
import { AuthGuard } from '../auth/auth.guard';
import { SystemBackupsService } from './system-backups.service';
import { BackupImportsService } from './backup-imports.service';
import { backupCredentials, optionalBackupCredentials, backupOperator } from './backup-access';

@Controller('system-backups')
@UseGuards(AuthGuard)
export class SystemBackupsController {
  constructor(
    private readonly backups: SystemBackupsService,
    private readonly imports: BackupImportsService,
  ) {}
  @Get()
  list(@Req() request: Request, @Res({ passthrough: true }) response: Response) {
    response.setHeader('Cache-Control', 'no-store');
    backupOperator(request);
    return this.backups.list();
  }
  @Post()
  @HttpCode(202)
  @Throttle({ default: { limit: 3, ttl: 60_000 } })
  create(@Req() request: Request, @Body() body: unknown) {
    const credentials = backupCredentials(body, true);
    return this.backups.create(backupOperator(request), request, credentials, credentials.passphrase);
  }
  @Post(':id/import')
  @HttpCode(202)
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  async importSaved(@Req() request: Request, @Param('id') id: string, @Body() body: unknown) {
    const owner = backupOperator(request);
    await this.backups.authorize(owner, request, optionalBackupCredentials(body));
    return this.imports.use(owner, id);
  }
  @Post(':id/cancel')
  @HttpCode(200)
  cancel(@Req() request: Request, @Param('id') id: string) {
    backupOperator(request);
    return this.backups.cancel(id);
  }
  @Post(':id/download')
  @HttpCode(200)
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  async download(@Req() request: Request, @Param('id') id: string, @Body() body: unknown, @Res({ passthrough: true }) response: Response) {
    const owner = backupOperator(request);
    const result = await this.backups.downloadForSession(id, owner, request, optionalBackupCredentials(body));
    const disconnected = () => result.stream.destroy();
    response.once('close', disconnected);
    result.stream.once('close', () => response.removeListener('close', disconnected));
    if (response.destroyed || request.aborted) result.stream.destroy();
    response.setHeader('Cache-Control', 'no-store');
    return new StreamableFile(result.stream, {
      type: 'application/octet-stream',
      length: result.bytes,
      disposition: `attachment; filename="orbis-${id}.orbis"`,
    });
  }
  @Delete(':id')
  remove(@Req() request: Request, @Param('id') id: string) {
    backupOperator(request);
    return this.backups.remove(id);
  }
}
