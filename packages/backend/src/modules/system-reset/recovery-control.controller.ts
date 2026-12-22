import { DockerAppsService } from '../docker-apps/docker-apps.service';
import { BadRequestException, Body, ConflictException, Controller, Get, Header, HttpCode, Post, Req, UseGuards } from '@nestjs/common';
import { requireRecovery, sameOperator, unlockRecovery } from './recovery-session';
import { Throttle } from '@nestjs/throttler';
import type { Request } from 'express';
import {
  acquireBackupMaintenance,
  backupMaintenanceActive,
  backupMaintenanceOutsideResetActive,
  BackupDrainBusyError,
  holdShutdown,
  resetOperationActive,
  resetRecoveryHeld,
} from '@/common/backup-maintenance';
import { notifyShutdown, readOperationStatus } from '@/common/restoration-status';
import { AuthService } from '../auth/auth.service';
import { AuthGuard } from '../auth/auth.guard';
import { HostUpdatesService } from '../host-updates/host-updates.service';

@Controller('system-reset')
@UseGuards(AuthGuard)
export class RecoveryControlController {
  constructor(
    private readonly auth: AuthService,
    private readonly host: HostUpdatesService,
    private readonly docker: DockerAppsService,
  ) {}

  @Get('unlock')
  @Header('Cache-Control', 'no-store')
  async requirements(@Req() request: Request) {
    await this.auth.operatorActionContext(request);
    return { requiresTotp: Boolean(request.user?.totpEnabled) };
  }

  @Post('unlock')
  @Header('Cache-Control', 'no-store')
  @HttpCode(200)
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  async unlock(@Req() request: Request, @Body() body: unknown) {
    const invalid = () => new BadRequestException('Enter your Orbis password.');
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw invalid();
    const { password, totpCode } = body as Record<string, unknown>;
    if (
      Object.keys(body).some((key) => key !== 'password' && key !== 'totpCode') ||
      typeof password !== 'string' ||
      !password ||
      password.length > 1024 ||
      (totpCode !== undefined && (typeof totpCode !== 'string' || !/^\d{6}$/.test(totpCode)))
    )
      throw invalid();
    const before = await this.auth.operatorActionContext(request);
    await this.auth.verifySensitiveAction(before.userId, password, totpCode);
    if (!sameOperator(before, await this.auth.operatorActionContext(request)) || request.aborted) throw invalid();
    return unlockRecovery(before);
  }

  @Post('session')
  @HttpCode(204)
  async session(@Req() request: Request, @Body() body: { recoveryToken?: unknown }) {
    requireRecovery(await this.auth.operatorActionContext(request), body?.recoveryToken);
  }

  @Post('lock')
  @HttpCode(204)
  async lock(@Req() request: Request, @Body() body: { recoveryToken?: unknown }) {
    requireRecovery(await this.auth.operatorActionContext(request), body?.recoveryToken, true);
  }

  @Post('settings')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  async settings(@Req() request: Request, @Body() body: { recoveryToken?: unknown; keepRunning?: unknown; docker?: unknown }) {
    requireRecovery(await this.auth.operatorActionContext(request), body?.recoveryToken);
    if (body.docker !== undefined) {
      const invalid = () => new BadRequestException('Choose a Docker app.');
      if (!body.docker || typeof body.docker !== 'object' || body.keepRunning !== undefined) throw invalid();
      const { id, powerKey, stop } = body.docker as Record<string, unknown>;
      if (typeof powerKey !== 'string' || !/^[a-f0-9]{64}$/.test(powerKey) || typeof stop !== 'boolean') throw invalid();
      if (!stop) return this.host.recoverySettings(undefined, { powerKey });
      if (typeof id !== 'string' || !/^[a-f0-9]{64}$/.test(id)) throw invalid();
      return this.docker.withDockerApp(id, async () => {
        const { app } = await this.docker.powerTarget(id, powerKey);
        requireRecovery(await this.auth.operatorActionContext(request), body.recoveryToken);
        return this.host.recoverySettings(undefined, { powerKey, name: app.name, ids: app.containers.map((container) => container.id) });
      });
    }
    const keep = body.keepRunning;
    if (
      keep !== undefined &&
      (!Array.isArray(keep) || keep.length > 128 || !keep.every((key) => typeof key === 'string' && key.length <= 256 && key.includes(':')))
    )
      throw new BadRequestException('Choose managed apps.');
    return this.host.recoverySettings(keep);
  }

  @Post('control')
  @Header('Cache-Control', 'no-store')
  @HttpCode(202)
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  async control(@Req() request: Request, @Body() body: unknown) {
    const invalid = () => new BadRequestException('Confirm one recovery action.');
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw invalid();
    const { action, password, totpCode, confirmation, recoveryToken } = body as Record<string, unknown>;
    if (action === 'interrupt') {
      const { jobId } = body as Record<string, unknown>;
      if (
        typeof jobId !== 'string' ||
        !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(jobId) ||
        confirmation !== 'STOP UPDATE' ||
        Object.keys(body).length !== 4 ||
        !recoveryToken
      )
        throw invalid();
      const actor = await this.auth.operatorActionContext(request);
      requireRecovery(actor, recoveryToken);
      if (request.aborted) throw invalid();
      return this.host.interruptUpdate(jobId);
    }
    if (
      (action !== 'restart-orbis' &&
        action !== 'restart' &&
        action !== 'shutdown' &&
        action !== 'suspend' &&
        action !== 'stop-orbis' &&
        action !== 'uninstall') ||
      Object.keys(body).some(
        (key) =>
          !(recoveryToken === undefined ? ['action', 'password', 'totpCode', 'confirmation'] : ['action', 'confirmation', 'recoveryToken']).includes(
            key,
          ),
      ) ||
      (recoveryToken === undefined && (typeof password !== 'string' || !password || password.length > 1024)) ||
      (totpCode !== undefined && (typeof totpCode !== 'string' || !/^\d{6}$/.test(totpCode))) ||
      (action === 'uninstall'
        ? confirmation !== 'UNINSTALL ORBIS'
        : action === 'stop-orbis'
          ? confirmation !== 'SHUT DOWN ORBIS'
          : confirmation !== undefined)
    )
      throw invalid();

    const busy = () => new ConflictException('Wait for the current operation to finish.');
    const stopping = action === 'stop-orbis' || action === 'restart-orbis';
    const powerOverride = stopping || action === 'suspend' || action === 'restart' || action === 'shutdown';
    // A paused/interrupted reset must never lock out Sentinel's master power controls.
    const pausedReset = resetRecoveryHeld() && !resetOperationActive();
    const blockedByMaintenance = () => (powerOverride && pausedReset ? backupMaintenanceOutsideResetActive() : backupMaintenanceActive());
    const statusBlocked = (state: string) => {
      if (stopping) return false;
      if (powerOverride && pausedReset && state === 'resetting') return false;
      return state !== 'idle';
    };
    if (!stopping && action !== 'suspend' && blockedByMaintenance()) throw busy();
    const actor = await this.auth.operatorActionContext(request);
    if (recoveryToken !== undefined) requireRecovery(actor, recoveryToken);
    else await this.auth.verifySensitiveAction(actor.userId, password as string, totpCode);
    // Wait out a brief maintenance lease within the existing drain deadline.
    // Recheck the session below before handing one request to Host.
    const drain = AbortSignal.timeout(32_000);
    if (action === 'suspend') {
      while (blockedByMaintenance() && !request.aborted && !drain.aborted) {
        await new Promise<void>((resolve) => setTimeout(resolve, 250));
      }
      if (request.aborted || drain.aborted) throw busy();
    }
    if (!stopping && (blockedByMaintenance() || statusBlocked((await readOperationStatus()).state))) throw busy();
    // The admission request is exempt from the mutation count, like reset.
    const bypassLease = stopping || (powerOverride && pausedReset);
    const release = bypassLease
      ? holdShutdown()
      : await acquireBackupMaintenance(drain).catch((error) => {
          if (error instanceof BackupDrainBusyError) throw busy();
          throw error;
        });
    try {
      const current = await this.auth.operatorActionContext(request);
      if (request.aborted || !sameOperator(current, actor) || (!stopping && statusBlocked((await readOperationStatus()).state))) throw busy();
      if (recoveryToken !== undefined) requireRecovery(current, recoveryToken);
      const receipt = await this.host.recoveryControl(action);
      if (receipt.jobId && ((action === 'stop-orbis' && receipt.state === 'accepted') || (action === 'shutdown' && receipt.state === 'restarting'))) {
        notifyShutdown(action);
      }
      // Hold off new writes while Host stops this process. Always release on a rejected stop.
      setTimeout(release, 15_000).unref();
      return receipt;
    } catch (error) {
      release();
      throw error;
    }
  }
}
