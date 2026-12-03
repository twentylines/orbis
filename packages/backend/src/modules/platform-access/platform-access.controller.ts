import { Controller, Get, Header, Req, UseGuards } from '@nestjs/common';
import type { Request } from 'express';
import { AuthGuard, getRequestOrigin } from '../auth/auth.guard';
import { PlatformAccessService } from './platform-access.service';

@Controller('system/platform-access')
@UseGuards(AuthGuard)
export class PlatformAccessController {
  constructor(private readonly platformAccess: PlatformAccessService) {}

  @Get()
  @Header('Cache-Control', 'private, no-store')
  status(@Req() request: Request) {
    return this.platformAccess.status(getRequestOrigin(request));
  }

  @Get('apps')
  @Header('Cache-Control', 'private, no-store')
  appLaunches(@Req() request: Request) {
    return this.platformAccess.launches(getRequestOrigin(request));
  }
}
