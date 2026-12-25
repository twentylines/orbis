import { BadRequestException, Body, Controller, Get, HttpCode, Param, Post, Req, Res, StreamableFile, UseGuards } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { type } from 'arktype';
import type { Request, Response } from 'express';
import { castAppUrn } from '@/common/helpers/app-helpers';
import { AuthGuard } from '../auth/auth.guard';
import { backupCredentials, backupOperator, optionalBackupCredentials } from './backup-access';
import { HistoryService } from './history.service';

const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const app = /^[^/:\s.][^/:\s]*:[^/:\s.][^/:\s]*$/;
const schedule = type({
  '+': 'reject',
  every: "'never' | 'day' | 'week'",
  day: '0 <= number.integer <= 6',
  hour: '0 <= number.integer <= 23',
  minute: '0 <= number.integer <= 59',
});
const spot = type({ moment: uuid, 'app?': app, path: 'string <= 4096', 'credentials?': 'object' });
const back = type({ '+': 'reject', moment: uuid, 'app?': app, confirmation: "'replace'", 'credentials?': 'object' });
const look = type({ '+': 'reject', moment: uuid, 'app?': app });
const saved = type({ '+': 'reject', end: '1 <= string <= 20' });
const unlock = type({ '+': 'reject', key: '1 <= string <= 100', credentials: 'object' });
const place = type({ '+': 'reject', folder: '1 <= string <= 4096 | null', credentials: 'object' });
const one = type({ '+': 'reject', moment: uuid, 'credentials?': 'object' });

function asked<T>(schema: (value: unknown) => T | type.errors, body: unknown): T {
  const value = schema(body);
  if (value instanceof type.errors) throw new BadRequestException('Choose something from the history and try again.');
  return value;
}

const urn = (value?: string) => (value === undefined ? undefined : castAppUrn(value));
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
    const { moment, app } = asked(look, body);
    return this.history.check(moment, urn(app));
  }

  @Post('back')
  @HttpCode(202)
  @Throttle(few)
  goBack(@Req() request: Request, @Body() body: unknown) {
    const { moment, app, credentials } = asked(back, body);
    return this.history.goBack(backupOperator(request), request, moment, urn(app), optionalBackupCredentials(credentials));
  }

  @Post('forget')
  @HttpCode(200)
  @Throttle(few)
  forget(@Req() request: Request, @Body() body: unknown) {
    const { moment, credentials } = asked(one, body);
    return this.history.forget(backupOperator(request), request, moment, optionalBackupCredentials(credentials));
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
    const { key, credentials } = asked(unlock, body);
    return this.history.unlock(backupOperator(request), backupCredentials(credentials), key);
  }

  @Post('place')
  @HttpCode(200)
  @Throttle(few)
  move(@Req() request: Request, @Body() body: unknown) {
    const { folder, credentials } = asked(place, body);
    return this.history.move(backupOperator(request), backupCredentials(credentials), folder);
  }

  @Post('new')
  @HttpCode(200)
  @Throttle(few)
  beginNew(@Req() request: Request, @Body() body: unknown) {
    return this.history.beginNew(backupOperator(request), backupCredentials(body));
  }

  @Post('browse')
  @HttpCode(200)
  browse(@Req() request: Request, @Body() body: unknown) {
    backupOperator(request);
    const { moment, app, path } = asked(spot, body);
    return this.history.browse({ moment, app: urn(app), path });
  }

  @Post('take')
  @HttpCode(202)
  take(@Req() request: Request, @Body() body: unknown) {
    const { moment, app, path, credentials } = asked(spot, body);
    return this.history.take(backupOperator(request), request, { moment, app: urn(app), path }, optionalBackupCredentials(credentials));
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
