import { credentialWriters } from '@/modules/auth/credential-writers';
import { overwriteFile, replaceFile } from '@/common/helpers/replace-file';
import fs from 'node:fs';
import path from 'node:path';
import { type UserSettingsBody, settingsSchema } from '@/app.dto';
import { APP_DATA_DIR, APP_DIR, ARCHITECTURES, DATA_DIR } from '@/common/constants';
import { TranslatableError } from '@/common/error/translatable-error';
import { EnvUtils } from '@/modules/env/env.utils';
import { ConflictException, HttpStatus, Injectable, InternalServerErrorException } from '@nestjs/common';
import { type } from 'arktype';
import dotenv from 'dotenv';
import isIP from 'validator/lib/isIP.js';
import isIPRange from 'validator/lib/isIPRange.js';
import { validationDiagnostic } from '@/common/helpers/validation-diagnostics';
import {
  appDataBase,
  backupBeforeAppUpdateAtStartup,
  backupBeforeOrbisUpdateAtStartup,
  hasPreparedStartupEnvironment,
} from '@/common/helpers/env-helpers';
import { readCliSecret } from '@/common/helpers/permissions-helpers';
import { LOG_LEVEL_ENUM, type LogLevel, LoggerService } from '../logger/logger.service';

const envSchema = type({
  POSTGRES_HOST: 'string',
  POSTGRES_DBNAME: 'string',
  POSTGRES_USERNAME: 'string',
  POSTGRES_PASSWORD: 'string',
  POSTGRES_PORT: type('number | string.numeric.parse').default(5432),
  RABBITMQ_HOST: 'string = ""',
  RABBITMQ_USERNAME: 'string = ""',
  RABBITMQ_PASSWORD: 'string = ""',
  ARCHITECTURE: type.enumerated(...ARCHITECTURES).default('amd64'),
  INTERNAL_IP: 'string',
  TIPI_VERSION: 'string',
  JWT_SECRET: 'string',
  APPS_REPO_ID: 'string',
  APPS_REPO_URL: 'string',
  DOMAIN: 'string',
  LOCAL_DOMAIN: 'string',
  DNS_IP: 'string = "9.9.9.9"',
  RUNTIPI_APP_DATA_PATH: 'string',
  RUNTIPI_HOST_MEMORY_TOTAL: type('number | string.numeric.parse')
    .narrow((value) => Number.isSafeInteger(value) && value >= 0)
    .default(0),
  RUNTIPI_FORWARD_AUTH_URL: 'string',
  DEMO_MODE: 'string',
  GUEST_DASHBOARD: 'string',
  ALLOW_AUTO_THEMES: 'string',
  PERSIST_TRAEFIK_CONFIG: 'string',
  RUNTIPI_TRUSTED_PROXY_IPS: 'string = ""',
  ORBIS_LISTEN_IP: 'string = "0.0.0.0"',
  QUEUE_TIMEOUT_IN_MINUTES: type('number | string.numeric.parse').default(5),
  LOG_LEVEL: 'string = "info"',
  TZ: 'string',
  ROOT_FOLDER_HOST: 'string',
  NGINX_PORT: type('number | string.numeric.parse').default(80),
  NGINX_PORT_SSL: type('number | string.numeric.parse').default(443),
  ADVANCED_SETTINGS: 'string',
  THEME_BASE: 'string',
  THEME_COLOR: 'string',
  MAX_BACKUPS: type('number | string.numeric.parse').default(0),
  EXPERIMENTAL_INSECURE_COOKIE: 'string',
});

/** Host makes these work and writes them to `.env`, which is what counts. `settings.json` only repeats them. */
export const NETWORK_SETTINGS = ['port', 'sslPort', 'listenIp', 'internalIp', 'domain', 'localDomain', 'forwardAuthUrl', 'trustedProxyIps'] as const;
export type NetworkSettings = Required<Pick<typeof settingsSchema.infer, (typeof NETWORK_SETTINGS)[number]>>;

export function checkExpectedSettings(changes: object, current: Record<string, unknown>, expected?: Record<string, unknown>) {
  if (expected && Object.keys(changes).some((key) => !Object.hasOwn(expected, key) || current[key] !== expected[key]))
    throw new ConflictException('Those settings changed since the original edit. Orbis kept their newer values.');
}

export const runtimeUserSettingsSchema = settingsSchema
  .merge({ experimental: type({ insecureCookie: 'boolean' }).onUndeclaredKey('reject') })
  .onDeepUndeclaredKey('reject');

export const isValidIpOrCidr = (value: string) => {
  return isIP(value) || isIPRange(value);
};

export const parseTrustedProxyIps = (value: string) => {
  const trustedProxyIps: string[] = [];
  const invalidProxyIps: string[] = [];

  for (const token of value.split(',')) {
    const trimmedToken = token.trim();
    if (!trimmedToken) {
      continue;
    }

    if (isValidIpOrCidr(trimmedToken)) {
      trustedProxyIps.push(trimmedToken);
    } else {
      invalidProxyIps.push(trimmedToken);
    }
  }

  return { trustedProxyIps, invalidProxyIps };
};

@Injectable()
export class ConfigurationService {
  private config: ReturnType<typeof this.configure>;
  private envPath = path.join(DATA_DIR, '.env');
  private logger: LoggerService;

  // Lowest level, cannot use any other service or module to avoid circular dependencies
  constructor(private readonly envUtils: EnvUtils) {
    // Bootstrap already applied the effective settings, including read-only starts.
    if (!hasPreparedStartupEnvironment()) dotenv.config({ path: this.envPath, override: true, quiet: true });
    this.logger = new LoggerService('backend', path.join(DATA_DIR, 'logs'), process.env.LOG_LEVEL as LogLevel);
    this.config = this.configure();
  }

  private getEnvMap() {
    let envFile = '';
    try {
      envFile = fs.readFileSync(this.envPath).toString();
    } catch (_) {
      this.logger.error('❌ .env file not found');
    }

    return this.envUtils.envStringToMap(envFile.toString());
  }

  private configure() {
    const envMap = this.getEnvMap();
    const conf = { ...Object.fromEntries(envMap), ...process.env } as Record<string, string>;

    const env = envSchema(conf);
    if (env instanceof type.errors) {
      const message = validationDiagnostic('Invalid server configuration', env, (field) => envSchema.keyof().allows(field));
      this.logger.error(message);
      throw new Error(message);
    }

    const logLevel = (Object.values(LOG_LEVEL_ENUM) as string[]).includes(env.LOG_LEVEL) ? (env.LOG_LEVEL as LogLevel) : 'info';
    this.logger = new LoggerService('backend', path.join(DATA_DIR, 'logs'), logLevel);

    const { NODE_ENV } = process.env;
    const { trustedProxyIps, invalidProxyIps } = parseTrustedProxyIps(env.RUNTIPI_TRUSTED_PROXY_IPS);
    if (invalidProxyIps.length) {
      this.logger.warn('Dropped invalid RUNTIPI_TRUSTED_PROXY_IPS entries', { count: invalidProxyIps.length });
    }

    return {
      database: {
        host: env.POSTGRES_HOST,
        port: env.POSTGRES_PORT,
        username: env.POSTGRES_USERNAME,
        password: env.POSTGRES_PASSWORD,
        database: env.POSTGRES_DBNAME,
      },
      queue: {
        host: env.RABBITMQ_HOST,
        username: env.RABBITMQ_USERNAME,
        password: env.RABBITMQ_PASSWORD,
      },
      directories: {
        dataDir: DATA_DIR,
        appDataDir: APP_DATA_DIR,
        appDir: APP_DIR,
      },
      logLevel,
      hostMemoryTotal: env.RUNTIPI_HOST_MEMORY_TOTAL,
      version: env.TIPI_VERSION,
      isProduction: NODE_ENV === 'production',
      userSettings: {
        allowAutoThemes: env.ALLOW_AUTO_THEMES.toLowerCase() === 'true',
        demoMode: env.DEMO_MODE.toLowerCase() === 'true',
        guestDashboard: env.GUEST_DASHBOARD.toLowerCase() === 'true',
        timeZone: env.TZ,
        domain: env.DOMAIN,
        localDomain: env.LOCAL_DOMAIN,
        port: env.NGINX_PORT || 80,
        sslPort: env.NGINX_PORT_SSL || 443,
        listenIp: env.ORBIS_LISTEN_IP,
        internalIp: env.INTERNAL_IP,
        appsRepoUrl: env.APPS_REPO_URL,
        postgresPort: env.POSTGRES_PORT,
        dnsIp: env.DNS_IP,
        appDataPath: env.RUNTIPI_APP_DATA_PATH,
        forwardAuthUrl: env.RUNTIPI_FORWARD_AUTH_URL,
        trustedProxyIps: trustedProxyIps.join(', '),
        persistTraefikConfig: env.PERSIST_TRAEFIK_CONFIG.toLowerCase() === 'true',
        eventsTimeout: env.QUEUE_TIMEOUT_IN_MINUTES,
        advancedSettings: env.ADVANCED_SETTINGS.toLowerCase() === 'true',
        logLevel,
        maxBackups: env.MAX_BACKUPS,
        backupBeforeAppUpdate: backupBeforeAppUpdateAtStartup(),
        backupBeforeOrbisUpdate: backupBeforeOrbisUpdateAtStartup(),
        themeBase: env.THEME_BASE,
        themeColor: env.THEME_COLOR,
        experimental: {
          insecureCookie: env.EXPERIMENTAL_INSECURE_COOKIE.toLowerCase() === 'true',
        },
      },
      traefik: {
        trustedProxyIps,
      },
      deprecatedAppsRepoId: env.APPS_REPO_ID, // @deprecated
      deprecatedAppsRepoUrl: env.APPS_REPO_URL, // @deprecated
      architecture: env.ARCHITECTURE,
      demoMode: env.DEMO_MODE.toLowerCase() === 'true',
      rootFolderHost: env.ROOT_FOLDER_HOST,
      envFilePath: this.envPath,
      internalIp: env.INTERNAL_IP,
      jwtSecret: env.JWT_SECRET,
      cliSecret: readCliSecret(DATA_DIR),
      __prod__: NODE_ENV === 'production',
    };
  }

  public getConfig() {
    return this.config;
  }

  public get<T extends keyof ReturnType<typeof this.configure>>(key: T) {
    return this.config[key];
  }

  public async setUserSettings({ expected, ...settings }: UserSettingsBody) {
    return credentialWriters.run(async () => {
      if (this.config.demoMode) {
        throw new TranslatableError('SERVER_ERROR_NOT_ALLOWED_IN_DEMO');
      }

      checkExpectedSettings(settings, this.config.userSettings, expected);
      const { appDataPath } = this.config.userSettings;
      // Apps would start with an empty folder while Orbis and its backups keep using the old one.
      if (settings.appDataPath !== undefined && appDataBase(settings.appDataPath) !== appDataBase(appDataPath)) {
        throw new TranslatableError('SETTINGS_GENERAL_APP_DATA_PATH_KEPT', { path: appDataPath }, HttpStatus.CONFLICT);
      }

      try {
        const settingsPath = path.join(DATA_DIR, 'state', 'settings.json');

        const fileContent = await fs.promises.readFile(settingsPath, 'utf8');
        const parsedContent = JSON.parse(fileContent);
        if (parsedContent && typeof parsedContent === 'object') delete parsedContent.allowErrorMonitoring;
        const updatedSettings = settingsSchema.partial().onUndeclaredKey('delete').assert(settings);
        const currentSettingsResult = settingsSchema.partial()(parsedContent);
        if (currentSettingsResult instanceof type.errors) {
          throw currentSettingsResult.summary;
        }
        const currentSettings = currentSettingsResult;

        delete updatedSettings.appDataPath;
        if (currentSettings.appDataPath !== undefined) currentSettings.appDataPath = appDataPath;

        await replaceFile(settingsPath, JSON.stringify({ ...currentSettings, ...updatedSettings }, null, 2));
        const { trustedProxyIps = this.config.userSettings.trustedProxyIps, ...others } = updatedSettings;
        this.config.userSettings = { ...this.config.userSettings, ...others, trustedProxyIps };
      } catch {
        this.logger.error('Failed to set user settings');
        throw new InternalServerErrorException('Failed to set user settings');
      }
    });
  }

  public networkSettings(): NetworkSettings {
    const { port, sslPort, listenIp, internalIp, domain, localDomain, forwardAuthUrl, trustedProxyIps = '' } = this.config.userSettings;
    return { port, sslPort, listenIp, internalIp, domain, localDomain, forwardAuthUrl, trustedProxyIps };
  }

  /** Takes over what Host has just made work, without a restart. */
  public async adoptNetworkSettings(changes: Partial<NetworkSettings>) {
    this.config.userSettings = { ...this.config.userSettings, ...changes };
    const { internalIp, trustedProxyIps } = this.networkSettings();
    this.config.internalIp = internalIp;
    this.config.traefik.trustedProxyIps = parseTrustedProxyIps(trustedProxyIps).trustedProxyIps;
    await this.setUserSettings(changes);
  }

  /** Apps take their folder from here when they start. It is written down last, so a cut leaves the difference to be seen again. */
  public async settleAppDataPath(appDataPath: string, restartApps: () => Promise<void>) {
    const { userSettings } = this.config;
    this.config.userSettings = { ...userSettings, appDataPath };
    try {
      await restartApps();
    } catch (error) {
      this.config.userSettings = { ...this.config.userSettings, appDataPath: userSettings.appDataPath };
      throw error;
    }
    const utils = new EnvUtils();
    const env = utils.envStringToMap(await fs.promises.readFile(this.envPath, 'utf8'));
    await overwriteFile(this.envPath, utils.envMapToString(env.set('RUNTIPI_APP_DATA_PATH', appDataPath)));
  }

  public async adoptRestoredUserSettingsRuntime(value: unknown) {
    return credentialWriters.run(async () => {
      const restored = structuredClone(value);
      if (restored && typeof restored === 'object' && 'allowErrorMonitoring' in restored) delete restored.allowErrorMonitoring;
      const parsed = runtimeUserSettingsSchema.assert(restored);
      this.config.userSettings = {
        ...parsed,
        // Settings from another server do not move the apps' data of this one.
        appDataPath: this.config.userSettings.appDataPath,
        backupBeforeAppUpdate: parsed.backupBeforeAppUpdate !== false,
        backupBeforeOrbisUpdate: parsed.backupBeforeOrbisUpdate === true,
        themeBase: parsed.themeBase ?? 'light',
        themeColor: parsed.themeColor ?? 'blue',
        ...this.networkSettings(),
      };
    });
  }
}
