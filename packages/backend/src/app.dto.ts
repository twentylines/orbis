import { type } from 'arktype';
import { createArkDto } from 'nestjs-arktype';

import { UserDto } from './modules/user/dto/user.dto';

import { LOG_LEVEL_ENUM } from './core/logger/logger.service';
import { AppInfoSimpleDto } from './modules/marketplace/dto/marketplace.dto';

export const settingsSchema = type({
  advancedSettings: 'boolean',
  allowAutoThemes: 'boolean',
  appDataPath: 'string.trim',
  appsRepoUrl: 'string.url',
  backupBeforeAppUpdate: 'boolean?',
  backupBeforeOrbisUpdate: 'boolean?',
  demoMode: 'boolean',
  dnsIp: 'string.ip.v4',
  domain: 'string.trim',
  eventsTimeout: type('number.integer | string.integer.parse').to('1 <= number <= 120'),
  forwardAuthUrl: 'string.url',
  guestDashboard: 'boolean',
  internalIp: 'string.ip.v4',
  listenIp: 'string.ip.v4',
  localDomain: 'string.trim',
  logLevel: type.enumerated(...Object.values(LOG_LEVEL_ENUM)),
  maxBackups: type('number.integer | string.integer.parse').to('0 <= number <= 100'),
  persistTraefikConfig: 'boolean',
  port: type('number.integer | string.integer.parse').to('0 <= number <= 65535'),
  postgresPort: type('number.integer | string.integer.parse').to('0 <= number <= 65535'),
  sslPort: type('number.integer | string.integer.parse').to('0 <= number <= 65535'),
  timeZone: 'string.trim',
  experimental_insecureCookie: 'boolean?',
  themeBase: 'string?',
  themeColor: 'string?',
  trustedProxyIps: 'string.trim?',
});

const versionSchema = type({
  current: 'string',
  latest: 'string',
  body: 'string',
  releases: type({ version: 'string', body: 'string' }).array(),
});

const appContextSchema = type({
  'assistantReady?': 'boolean',
  version: versionSchema,
  userSettings: settingsSchema,
  user: UserDto.schema,
  apps: AppInfoSimpleDto.schema.array(),
  updatesAvailable: 'number',
});

export class UserSettingsBody extends createArkDto(settingsSchema.partial().merge({ 'expected?': settingsSchema.partial() }), {
  name: 'PartialUserSettingsDto',
  input: true,
}) {}

const updatedSettingsSchema = type({ networkChange: 'string | null', tailnetAddress: 'string | null' });

export class UpdatedSettingsDto extends createArkDto(updatedSettingsSchema, { name: 'UpdatedSettingsDto' }) {}

const networkChangeSchema = type({
  id: 'string',
  state: "'running' | 'complete' | 'undone'",
  reason: 'string | null',
  tailnetAddress: 'string | null',
});

export class NetworkChangeDto extends createArkDto(networkChangeSchema, { name: 'NetworkChangeDto' }) {}

export class AppContextDto extends createArkDto(appContextSchema, { name: 'AppContextDto' }) {}

const userContextDto = type({
  version: versionSchema,
  isLoggedIn: 'boolean',
  isConfigured: 'boolean',
  isGuestDashboardEnabled: 'boolean',
  allowAutoThemes: 'boolean',
  themeColor: 'string',
  themeBase: 'string',
  localDomain: 'string',
  sslPort: 'number',
  'setupCode?': 'boolean',
});

export class UserContextDto extends createArkDto(userContextDto, { name: 'UserContextDto' }) {}
