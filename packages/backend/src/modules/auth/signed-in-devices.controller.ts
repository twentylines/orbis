import { Body, Controller, Delete, ForbiddenException, Get, Header, Param, Put, Req, UseGuards } from '@nestjs/common';
import type { Request } from 'express';
import { AuthGuard } from './auth.guard';
import { SignedInDevicesService } from './signed-in-devices.service';

function person(request: Request) {
  if (request.authMethod !== 'session' || !request.dashboardSessionId || !request.user || request.agent)
    throw new ForbiddenException('Sign in to Orbis to see your devices.');
  return [request.user.id, request.dashboardSessionId] as const;
}

@Controller('auth/devices')
@UseGuards(AuthGuard)
export class SignedInDevicesController {
  constructor(private readonly devices: SignedInDevicesService) {}

  @Get()
  @Header('Cache-Control', 'private, no-store')
  read(@Req() request: Request) {
    return this.devices.read(...person(request));
  }

  @Put()
  async choose(@Req() request: Request, @Body() body: unknown) {
    const [user, current] = person(request);
    await this.devices.choose(user, body);
    return this.devices.read(user, current);
  }

  @Delete()
  async signOutOthers(@Req() request: Request) {
    const [user, current] = person(request);
    await this.devices.signOut(user, current);
    return this.devices.read(user, current);
  }

  @Delete(':id')
  async signOut(@Req() request: Request, @Param('id') id: string) {
    const [user, current] = person(request);
    await this.devices.signOut(user, current, id);
    return this.devices.read(user, current);
  }
}
