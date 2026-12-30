import { BadRequestException, Body, Controller, Get, HttpCode, Param, Post, Req, Res, StreamableFile, UseGuards } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import type { Request, Response } from 'express';
import { AuthGuard } from '../auth/auth.guard';
import { backupCredentials, backupOperator, optionalBackupCredentials } from './backup-access';
import { asked, back, itemPath, look, one, place, saved, schedule, search, searched, spot, unlock, urn, uuid } from './history-requests';
import { HistoryService } from './history.service';

const few = { default: { limit: 5, ttl: 60_000 } };

@Controller('system-backups/history')
@UseGuards(AuthGuard)
export class HistoryController {
  constructor(private readonly history: HistoryService) {}

  @Get()
  read(@Req() request: Request, @Res({ passthrough: true }) response: Response) {
    backupOperator(request);
    response.setHeader('Cache-Control', 'no-store');
    return this.history.read();
  }

  @Get('run')
  last(@Req() request: Request, @Res({ passthrough: true }) response: Response) {
    backupOperator(request);
    response.setHeader('Cache-Control', 'no-store');
    return this.history.last();
  }

  @Post()
  @HttpCode(202)
  start(@Req() request: Request) {
    return this.history.start(backupOperator(request));
  }

  @Post('schedule')
  @HttpCode(200)
  choose(@Req() request: Request, @Body() body: unknown) {
    backupOperator(request);
    return this.history.choose(asked(schedule, body));
  }

  @Post('check')
  @HttpCode(200)
  check(@Req() request: Request, @Body() body: unknown) {
    backupOperator(request);
    const { moment, app, path } = asked(look, body);
    return this.history.check(moment, urn(app), itemPath(app, path));
  }

  @Post('back')
  @HttpCode(202)
  @Throttle(few)
  goBack(@Req() request: Request, @Body() body: unknown) {
    const owner = backupOperator(request);
    const { moment, app, path, credentials, reviewId, acceptWithoutSafety } = asked(back, body);
    return this.history.goBack(
      owner,
      request,
      { moment, app: urn(app), reviewId, acceptWithoutSafety, path: itemPath(app, path) },
      optionalBackupCredentials(credentials),
    );
  }

  @Post('forget')
  @HttpCode(200)
  @Throttle(few)
  forget(@Req() request: Request, @Body() body: unknown) {
    const owner = backupOperator(request);
    const { moment, credentials } = asked(one, body);
    return this.history.forget(owner, request, moment, optionalBackupCredentials(credentials));
  }

  @Post('key')
  @HttpCode(200)
  @Throttle(few)
  key(@Req() request: Request, @Body() body: unknown, @Res({ passthrough: true }) response: Response) {
    response.setHeader('Cache-Control', 'no-store');
    return this.history.key(backupOperator(request), backupCredentials(body));
  }

  @Post('key/saved')
  @HttpCode(200)
  @Throttle(few)
  keySaved(@Req() request: Request, @Body() body: unknown) {
    backupOperator(request);
    return this.history.keySaved(asked(saved, body).end);
  }

  @Post('unlock')
  @HttpCode(200)
  @Throttle(few)
  unlock(@Req() request: Request, @Body() body: unknown) {
    const owner = backupOperator(request);
    const { key, credentials } = asked(unlock, body);
    return this.history.unlock(owner, backupCredentials(credentials), key);
  }

  @Post('place')
  @HttpCode(200)
  @Throttle(few)
  move(@Req() request: Request, @Body() body: unknown) {
    const owner = backupOperator(request);
    const { folder, credentials, acceptSameDisk } = asked(place, body);
    return this.history.move(owner, backupCredentials(credentials), folder, acceptSameDisk);
  }

  @Post('new')
  @HttpCode(200)
  @Throttle(few)
  beginNew(@Req() request: Request, @Body() body: unknown) {
    return this.history.beginNew(backupOperator(request), backupCredentials(body));
  }

  @Post('search')
  @HttpCode(200)
  search(@Req() request: Request, @Body() body: unknown) {
    backupOperator(request);
    const { moment, name, app, limit } = searched(asked(search, body));
    return this.history.search(moment, name, limit, app);
  }

  @Post('browse')
  @HttpCode(200)
  browse(@Req() request: Request, @Body() body: unknown) {
    backupOperator(request);
    const { moment, app, path } = asked(spot, body);
    return this.history.browse({ moment, app: urn(app), path });
  }

  @Get(':id/desk')
  desk(@Req() request: Request, @Param('id') id: string) {
    const user = backupOperator(request);
    if (!uuid.test(id)) throw new BadRequestException('Choose something from the history and try again.');
    return this.history.desk(user, id);
  }

  @Get(':id/wallpaper/:hash')
  async wallpaper(@Req() request: Request, @Param('id') id: string, @Param('hash') hash: string, @Res({ passthrough: true }) response: Response) {
    const user = backupOperator(request);
    if (!uuid.test(id) || !/^[a-f0-9]{64}$/.test(hash)) throw new BadRequestException('Choose something from the history and try again.');
    const { data, mime } = await this.history.wallpaper(user, id, hash);
    response.setHeader('Cache-Control', 'private, max-age=31536000, immutable');
    response.setHeader('X-Content-Type-Options', 'nosniff');
    return new StreamableFile(data, { type: mime, length: data.length });
  }

  @Post('take')
  @HttpCode(202)
  take(@Req() request: Request, @Body() body: unknown) {
    const owner = backupOperator(request);
    const { moment, app, path, credentials } = asked(spot, body);
    return this.history.take(owner, request, { moment, app: urn(app), path }, optionalBackupCredentials(credentials));
  }

  @Get('taken/:id')
  taken(@Req() request: Request, @Param('id') id: string, @Res({ passthrough: true }) response: Response) {
    response.setHeader('Cache-Control', 'no-store');
    return this.history.taken(backupOperator(request), id);
  }

  @Post('taken/:id/download')
  @HttpCode(200)
  async download(@Req() request: Request, @Param('id') id: string, @Res({ passthrough: true }) response: Response) {
    const { stream, bytes, name } = await this.history.open(backupOperator(request), id);
    response.once('close', () => stream.destroy());
    if (response.destroyed || request.aborted) stream.destroy();
    response.setHeader('Cache-Control', 'no-store');
    // Nothing from an app may run as a part of the dashboard.
    response.setHeader('Content-Security-Policy', "sandbox; default-src 'none'");
    response.setHeader('X-Content-Type-Options', 'nosniff');
    // This also guesses a type from the name.
    response.attachment(name);
    response.type('application/octet-stream');
    return new StreamableFile(stream, { length: bytes });
  }

  @Post(':id/cancel')
  @HttpCode(200)
  cancel(@Req() request: Request, @Param('id') id: string) {
    backupOperator(request);
    if (!uuid.test(id)) throw new BadRequestException('Choose something from the history and try again.');
    return this.history.cancel(id);
  }
}
