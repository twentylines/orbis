import { Body, Controller, Get, HttpCode, Param, Post, Put, Req, Res, UseGuards } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import type { Request, Response } from 'express';
import { requirePerson } from '../agent-access/agent-access.controller';
import { AuthGuard } from '../auth/auth.guard';
import { HostUpdatesGuard } from '../host-updates/host-updates.guard';
import { backupCredentials } from '../system-backups/backup-access';
import { ClusterLooksService } from './cluster-looks.service';
import { ClusterMemoryLaneService } from './cluster-memory-lane.service';

@Controller('cluster/servers/:id')
export class ClusterExtrasController {
  constructor(
    private readonly looks: ClusterLooksService,
    private readonly lane: ClusterMemoryLaneService,
  ) {}

  @Get('picture')
  @UseGuards(AuthGuard)
  async picture(@Param('id') id: string, @Res() response: Response) {
    const { data, mime } = await this.looks.picture(id);
    response.set({ 'Content-Type': mime, 'Cache-Control': 'private, max-age=31536000, immutable', 'X-Content-Type-Options': 'nosniff' });
    return response.send(data);
  }

  @Put('look')
  @UseGuards(AuthGuard, HostUpdatesGuard)
  choose(@Param('id') id: string, @Body() body: unknown) {
    return this.looks.choose(id, body);
  }

  @Post('memory-lane')
  @HttpCode(200)
  @UseGuards(AuthGuard, HostUpdatesGuard)
  ask(@Req() request: Request, @Param('id') id: string, @Body() body: unknown) {
    requirePerson(request, 'open the backups of a paired server');
    return this.lane.ask(id, body);
  }

  @Get('memory-lane/:moment/wallpaper/:hash')
  @UseGuards(AuthGuard, HostUpdatesGuard)
  async wallpaper(@Param('id') id: string, @Param('moment') moment: string, @Param('hash') hash: string, @Res() response: Response) {
    const { data, mime } = await this.lane.wallpaper(id, moment, hash);
    response.set({ 'Content-Type': mime, 'Cache-Control': 'private, max-age=31536000, immutable', 'X-Content-Type-Options': 'nosniff' });
    return response.send(data);
  }

  @Post('memory-lane/back')
  @HttpCode(202)
  @UseGuards(AuthGuard, HostUpdatesGuard)
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  goBack(@Req() request: Request, @Param('id') id: string, @Body() body: Record<string, unknown>) {
    const user = requirePerson(request, 'restore an app on a paired server');
    return this.lane.goBack(user, id, body, backupCredentials(body?.credentials));
  }
}
