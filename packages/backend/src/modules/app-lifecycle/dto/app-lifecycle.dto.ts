import { type } from 'arktype';
import { createArkDto } from 'nestjs-arktype';
import { appJobResponseSchema } from '@runtipi/common/schemas';

export const appFormSchema = type({
  port: 'number >= 1024 & number <= 65535?',
  exposed: 'boolean?',
  exposedLocal: 'boolean?',
  openPort: 'boolean = true',
  domain: 'string?',
  isVisibleOnGuestDashboard: 'boolean?',
  enableAuth: 'boolean?',
  localSubdomain: '/^[a-zA-Z0-9-]{1,63}$/?',
  maxBackups: 'number >= 0 & number <= 100?',
  skipEnv: 'boolean = false',
  skipPull: 'boolean = false',
  skipRun: 'boolean = false',
  forcePull: 'boolean?',
  '[string]': 'unknown',
});

const uninstallAppBodySchema = type({
  removeBackups: 'boolean',
});

const updateAppBodySchema = type({
  'accessConfirmation?': /^[a-f0-9]{64}$/,
  performBackup: 'boolean',
  /** The update that was looked at. Another one, or another decision about the backup, is refused. */
  'expected?': { version: 'number', latestVersion: 'number' },
});

const restoreAppBodySchema = type({
  filename: /^[a-zA-Z0-9._:-]{1,248}\.tar\.gz$/,
});

const backSchema = type({ withData: 'boolean', keepsVolumes: 'boolean', 'snapshot?': 'string' }).or('null');
const unfinishedUpdateSchema = type({
  unfinished: type({
    requestId: 'string.uuid | null',
    error: 'string?',
    back: backSchema,
    keep: 'boolean',
  }).or('null'),
});

const finishUpdateBodySchema = type({
  choice: "'back' | 'keep'",
  requestId: 'string.uuid | null',
  /** What the user was told about going back. */
  back: backSchema.optional(),
});

const lifecycleRequestSchema = type({
  requestId: 'string.uuid',
});

export class AppFormBody extends createArkDto(appFormSchema, { name: 'AppFormBody', input: true }) {}

export class UninstallAppBody extends createArkDto(uninstallAppBodySchema, { name: 'UninstallAppBody', input: true }) {}

export class UpdateAppBody extends createArkDto(updateAppBodySchema, { name: 'UpdateAppBody', input: true }) {}

export class UnfinishedUpdateDto extends createArkDto(unfinishedUpdateSchema, { name: 'UnfinishedUpdateDto' }) {}

export class FinishUpdateBody extends createArkDto(finishUpdateBodySchema, { name: 'FinishUpdateBody', input: true }) {}
export class RestoreAppBody extends createArkDto(restoreAppBodySchema, { name: 'RestoreAppBody', input: true }) {}

export class LifecycleRequestDto extends createArkDto(lifecycleRequestSchema, { name: 'LifecycleRequestDto' }) {}
export class AppJobDto extends createArkDto(appJobResponseSchema, { name: 'AppJobDto' }) {}
