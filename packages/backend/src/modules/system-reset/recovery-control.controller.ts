import { BadRequestException, Body, ConflictException, Controller, Header, HttpCode, Post, Req, UseGuards } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import type { Request } from 'express';
import { acquireBackupMaintenance, backupMaintenanceActive, BackupDrainBusyError } from '@/common/backup-maintenance';
import { readOperationStatus } from '@/common/restoration-status';
import { AuthService } from '../auth/auth.service';
import { AuthGuard } from '../auth/auth.guard';
import { HostUpdatesService } from '../host-updates/host-updates.service';

@Controller('system-reset')
@UseGuards(AuthGuard)
export class RecoveryControlController {
  constructor(
    private readonly auth: AuthService,
    private readonly host: HostUpdatesService,
  ) {}

  @Post('control')
  @Header('Cache-Control', 'no-store')
  @HttpCode(202)
  @Throttle({ default: { limit: 3, ttl: 60_000 } })
  async control(@Req() request: Request, @Body() body: unknown) {
    const invalid = () => new BadRequestException('Confirm one recovery action.');
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw invalid();
    const { action, password, totpCode, confirmation } = body as Record<string, unknown>;
    if (
      (action !== 'restart' && action !== 'shutdown' && action !== 'suspend' && action !== 'stop-orbis' && action !== 'uninstall') ||
      Object.keys(body).some((key) => !['action', 'password', 'totpCode', 'confirmation'].includes(key)) ||
      typeof password !== 'string' ||
      !password ||
      password.length > 1024 ||
      (totpCode !== undefined && (typeof totpCode !== 'string' || !/^\d{6}$/.test(totpCode))) ||
      (action === 'uninstall'
        ? confirmation !== 'UNINSTALL ORBIS'
        : action === 'stop-orbis'
          ? confirmation !== 'SHUT DOWN ORBIS'
          : confirmation !== undefined)
    )
      throw invalid();

    const busy = () => new ConflictException('Wait for the current operation to finish.');
    if (backupMaintenanceActive()) throw busy();
    const actor = await this.auth.operatorActionContext(request);
    await this.auth.verifySensitiveAction(actor.userId, password, totpCode);
    if (backupMaintenanceActive() || (await readOperationStatus()).state !== 'idle') throw busy();
    // The admission request is exempt from the mutation count, like reset.
    const release = await acquireBackupMaintenance(AbortSignal.timeout(32_000)).catch((error) => {
      if (error instanceof BackupDrainBusyError) throw busy();
      throw error;
    });
    try {
      const current = await this.auth.operatorActionContext(request);
      if (
        request.aborted ||
        current.userId !== actor.userId ||
        current.sessionBinding !== actor.sessionBinding ||
        current.securityBinding !== actor.securityBinding ||
        (await readOperationStatus()).state !== 'idle'
      )
        throw busy();
      const receipt = await this.host.recoveryControl(action);
      // Hold off new writes while Host stops this process. Always release on a rejected stop.
      setTimeout(release, 15_000).unref();
      return receipt;
    } catch (error) {
      release();
      throw error;
    }
  }
}
