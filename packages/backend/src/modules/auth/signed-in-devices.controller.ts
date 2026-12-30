import { Body, Controller, Delete, ForbiddenException, Get, Header, Param, Put, Query, Req, UseGuards } from '@nestjs/common';
import type { Request } from 'express';
import { AuthGuard } from './auth.guard';
import { SignedInDevicesService } from './signed-in-devices.service';
import { SignInGuard } from './sign-in-guard';

function person(request: Request) {
  if (request.authMethod !== 'session' || !request.dashboardSessionId || !request.user || request.agent)
    throw new ForbiddenException('Sign in to Orbis to see your devices.');
  return [request.user.id, request.dashboardSessionId, request.user.operator === true] as const;
}

@Controller('auth/devices')
@UseGuards(AuthGuard)
export class SignedInDevicesController {
  constructor(
    private readonly devices: SignedInDevicesService,
    private readonly guard: SignInGuard,
  ) {}

  @Get()
  @Header('Cache-Control', 'private, no-store')
  read(@Req() request: Request) {
    return this.devices.read(...person(request));
  }

  @Put()
  async choose(@Req() request: Request, @Body() body: unknown) {
    const [user, current, operator] = person(request);
    await this.devices.choose(user, body);
    return this.devices.read(user, current, operator);
  }

  @Delete()
  async signOutOthers(@Req() request: Request) {
    const [user, current, operator] = person(request);
    await this.devices.signOut(user, current);
    return this.devices.read(user, current, operator);
  }

  /** For `orbis unlock` on the server itself. */
  @Delete('locked')
  async unlockHere(@Req() request: Request, @Query('device') device?: unknown) {
    if (request.authMethod !== 'cli') throw new ForbiddenException();
    const { since } = await this.guard.readLockdown();
    const unlocked = await this.guard.unlock(typeof device === 'string' && device ? device : undefined);
    return { unlocked, lockdown: !device && since ? 'ended' : since ? 'on' : null };
  }

  @Delete('locked/:id')
  async unlock(@Req() request: Request, @Param('id') id: string) {
    const [user, current, operator] = person(request);
    if (!operator) throw new ForbiddenException();
    await this.guard.unlock(id);
    return this.devices.read(user, current, operator);
  }

  @Delete(':id')
  async signOut(@Req() request: Request, @Param('id') id: string) {
    const [user, current, operator] = person(request);
    await this.devices.signOut(user, current, id);
    return this.devices.read(user, current, operator);
  }
}

@Controller('auth/lockdown')
@UseGuards(AuthGuard)
export class LockdownController {
  constructor(private readonly guard: SignInGuard) {}

  @Get()
  @Header('Cache-Control', 'private, no-store')
  read(@Req() request: Request) {
    if (!request.user?.operator) throw new ForbiddenException();
    return this.guard.readLockdown();
  }

  @Put()
  async choose(@Req() request: Request, @Body() body: unknown) {
    if (!request.user?.operator) throw new ForbiddenException();
    await this.guard.chooseLockdown(body);
    return this.guard.readLockdown();
  }

  @Delete()
  end(@Req() request: Request) {
    if (!request.user?.operator) throw new ForbiddenException();
    this.guard.endLockdown();
    return this.guard.readLockdown();
  }
}
