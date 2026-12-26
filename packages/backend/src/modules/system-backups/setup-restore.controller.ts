import { BadRequestException, Body, Controller, Header, HttpCode, Post, Req, UseGuards } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { type } from 'arktype';
import type { Request } from 'express';
import { UUID_V4 } from '@/common/values';
import { AuthGuard } from '../auth/auth.guard';
import { backupCredentials, backupOperator, optionalBackupCredentials } from './backup-access';
import { BackupRestoresService } from './backup-restores.service';

const folder = '1 <= string <= 4096';
const find = type({ '+': 'reject', 'folder?': folder });
const open = type({ '+': 'reject', folder, key: '1 <= string <= 100', credentials: 'object' });
const history = { history: UUID_V4, moment: UUID_V4 };
const file = { importId: UUID_V4, manifestSha256: /^[a-f0-9]{64}$/ };
const confirm = { confirmation: "'replace-server'", 'credentials?': 'object' } as const;
const check = type({ '+': 'reject', ...history }).or({ '+': 'reject', ...file });
const restore = type({ '+': 'reject', ...history, ...confirm }).or({ '+': 'reject', ...file, ...confirm });
const progress = type({ '+': 'reject', id: UUID_V4 });
const few = { default: { limit: 5, ttl: 60_000 } };

function asked<T>(schema: (value: unknown) => T | type.errors, body: unknown): T {
  const input = schema(body);
  if (input instanceof type.errors) throw new BadRequestException('Choose a backup file or a moment in the history.');
  return input;
}

@Controller('system-backups/setup')
export class SetupRestoreController {
  constructor(private readonly restores: BackupRestoresService) {}

  @Post('find')
  @UseGuards(AuthGuard)
  @HttpCode(200)
  @Throttle(few)
  find(@Req() request: Request, @Body() body: unknown) {
    backupOperator(request);
    return this.restores.find(asked(find, body));
  }

  @Post('open')
  @UseGuards(AuthGuard)
  @Header('Cache-Control', 'no-store')
  @HttpCode(200)
  @Throttle(few)
  open(@Req() request: Request, @Body() body: unknown) {
    const { folder, key, credentials } = asked(open, body);
    return this.restores.open(backupOperator(request), folder, key, backupCredentials(credentials));
  }

  @Post('check')
  @UseGuards(AuthGuard)
  @HttpCode(200)
  @Throttle(few)
  check(@Req() request: Request, @Body() body: unknown) {
    return this.restores.check(backupOperator(request), asked(check, body));
  }

  @Post('restore')
  @UseGuards(AuthGuard)
  @HttpCode(202)
  @Throttle(few)
  restore(@Req() request: Request, @Body() body: unknown) {
    const { credentials, confirmation: _confirmation, ...source } = asked(restore, body);
    return this.restores.replace(backupOperator(request), request, source, optionalBackupCredentials(credentials));
  }

  @Post('progress')
  @Header('Cache-Control', 'no-store')
  @HttpCode(200)
  @Throttle({ default: { limit: 40, ttl: 60_000 } })
  progress(@Body() body: unknown) {
    return this.restores.progress(asked(progress, body).id);
  }
}
