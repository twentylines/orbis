import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { settingsSchema } from '@/app.dto';
import { type LogLevel, LoggerService } from '@/core/logger/logger.service';
import { EnvUtils } from '@/modules/env/env.utils';
import dotenv from 'dotenv';
import { DATA_DIR, INTERNAL_FORWARD_AUTH_URL } from '../constants';
import { type } from 'arktype';
import { getCliSecret } from './permissions-helpers';
import { overwriteFile, replaceFile } from './replace-file';
import { validationDiagnostic } from './validation-diagnostics';

const OLD_DEFAULT_REPO_URL = 'https://github.com/meienberger/runtipi-appstore';
export const DEFAULT_REPO_URL = 'https://github.com/runtipi/runtipi-appstore';

// Dashboard-only preferences do not belong in the host-bound .env file.
let startupBackupBeforeAppUpdate = true;
export const backupBeforeAppUpdateAtStartup = () => startupBackupBeforeAppUpdate;
let startupBackupBeforeOrbisUpdate = false;
export const backupBeforeOrbisUpdateAtStartup = () => startupBackupBeforeOrbisUpdate;
let startupEnvironmentPrepared = false;
export const hasPreparedStartupEnvironment = () => startupEnvironmentPrepared;

type PostgresConnectionField = 'POSTGRES_HOST' | 'POSTGRES_DBNAME' | 'POSTGRES_USERNAME' | 'POSTGRES_PORT';
const postgresConnectionValue = (field: PostgresConnectionField, existing: string | undefined, fallback: string, fileValue?: string): string => {
  const invalid = () => new Error(`Invalid ${field} configuration.`);
  const unsafe = (value: string) => /[\r\n\0]/.test(value);
  const decoded = (encoded: string) => {
    const parsed = dotenv.parse(`${field}=${encoded}`);
    return Object.keys(parsed).length === 1 ? parsed[field] : undefined;
  };
  if (fileValue && unsafe(fileValue)) throw invalid();
  if (existing) {
    if (unsafe(existing)) throw invalid();
    const value = decoded(existing);
    if (value === undefined || unsafe(value)) throw invalid();
    if (value) return existing;
  }
  const value = process.env[field] || fallback;
  if (unsafe(value)) throw invalid();
  for (const encoded of [value, `'${value}'`, `"${value}"`, `\`${value}\``]) {
    if (decoded(encoded) === value) return encoded;
  }
  throw invalid();
};

/**
 * Generates a random seed if it does not exist yet
 */
const generateSeed = async () => {
  const seedFilePath = path.join(DATA_DIR, 'state', 'seed');
  if (!fs.existsSync(seedFilePath)) {
    const randomBytes = crypto.randomBytes(32);
    const seed = randomBytes.toString('hex');
    await replaceFile(seedFilePath, seed);
  }
};

/**
 * Returns the architecture of the current system
 */
const getArchitecture = () => {
  const arch = os.arch();

  if (arch === 'arm64') return 'arm64';
  if (arch === 'x64') return 'amd64';

  throw new Error(`Unsupported architecture: ${arch}`);
};

/** Apps keep their data in the folder app-data below this one. */
export const appDataBase = (value: string) => value.trim().replace(/(?:\/(?:app-data(?=\/|$))?)+$/, '');

export const generateSystemEnvFile = async (): Promise<Map<string, string>> => {
  await getCliSecret(DATA_DIR);
  const logger = new LoggerService('backend', path.join(path.join(DATA_DIR, 'logs')), process.env.LOG_LEVEL as LogLevel);
  logger.info('Generating system env file');

  const envUtils = new EnvUtils();

  await fs.promises.mkdir(path.join(DATA_DIR, 'state'), { recursive: true });

  const settingsFilePath = path.join(DATA_DIR, 'state', 'settings.json');
  const envFilePath = path.join(DATA_DIR, '.env');

  if (!fs.existsSync(envFilePath)) {
    await fs.promises.writeFile(envFilePath, '');
  }

  const envFile = await fs.promises.readFile(envFilePath, 'utf-8');

  const envMap: Map<string, string> = envUtils.envStringToMap(envFile);

  const { NODE_ENV } = process.env;
  envMap.set('NODE_ENV', NODE_ENV || 'production');

  if (!fs.existsSync(settingsFilePath)) {
    await replaceFile(settingsFilePath, JSON.stringify({}));
  }

  const settingsFile = await fs.promises.readFile(settingsFilePath, 'utf-8');

  const settings = settingsSchema.partial()(JSON.parse(settingsFile));

  if (settings instanceof type.errors) {
    throw new Error(validationDiagnostic('Invalid settings.json file', settings, (field) => settingsSchema.keyof().allows(field)));
  }

  await generateSeed();

  if (settings.appsRepoUrl === OLD_DEFAULT_REPO_URL) {
    settings.appsRepoUrl = DEFAULT_REPO_URL;
  }

  const jwtSecret = envMap.get('JWT_SECRET') || envUtils.deriveEntropy('jwt_secret');

  const repoUrl = settings.appsRepoUrl || envMap.get('APPS_REPO_URL') || DEFAULT_REPO_URL;
  const hash = crypto.createHash('sha256');
  hash.update(repoUrl);
  const repoId = hash.digest('hex');

  const rootFolderHost = envMap.get('ROOT_FOLDER_HOST') || process.env.ROOT_FOLDER_HOST;
  const internalIp = envMap.get('INTERNAL_IP') || '127.0.0.1';

  if (!rootFolderHost) {
    throw new Error(
      'Failed to determine root folder host. If you are not running via the CLI, please set the ROOT_FOLDER_HOST environment variable.',
    );
  }

  // This container was made with the folder named in .env, whatever settings.json says by now.
  const appDataPath = appDataBase(envMap.get('RUNTIPI_APP_DATA_PATH') || settings.appDataPath || '');

  envMap.set('ROOT_FOLDER_HOST', rootFolderHost);
  envMap.set('APPS_REPO_ID', repoId);
  envMap.set('APPS_REPO_URL', settings.appsRepoUrl || envMap.get('APPS_REPO_URL') || DEFAULT_REPO_URL);
  envMap.set('TZ', settings.timeZone || envMap.get('TZ') || Intl.DateTimeFormat().resolvedOptions().timeZone);
  // Host writes the network settings here and makes them work. Whatever settings.json says about them can be older.
  envMap.set('INTERNAL_IP', internalIp);
  envMap.set('DNS_IP', settings.dnsIp || envMap.get('DNS_IP') || '9.9.9.9');
  envMap.set('ARCHITECTURE', getArchitecture());
  envMap.set('JWT_SECRET', jwtSecret);
  envMap.set('DOMAIN', envMap.get('DOMAIN') || settings.domain || 'example.com');
  envMap.set('RUNTIPI_APP_DATA_PATH', appDataPath || rootFolderHost);
  envMap.set('RUNTIPI_FORWARD_AUTH_URL', envMap.get('RUNTIPI_FORWARD_AUTH_URL') || INTERNAL_FORWARD_AUTH_URL);
  const fileValues = dotenv.parse(envFile);
  envMap.set('POSTGRES_HOST', postgresConnectionValue('POSTGRES_HOST', envMap.get('POSTGRES_HOST'), 'runtipi-db', fileValues.POSTGRES_HOST));
  envMap.set('POSTGRES_DBNAME', postgresConnectionValue('POSTGRES_DBNAME', envMap.get('POSTGRES_DBNAME'), 'tipi', fileValues.POSTGRES_DBNAME));
  envMap.set(
    'POSTGRES_USERNAME',
    postgresConnectionValue('POSTGRES_USERNAME', envMap.get('POSTGRES_USERNAME'), 'tipi', fileValues.POSTGRES_USERNAME),
  );
  envMap.set('POSTGRES_PORT', postgresConnectionValue('POSTGRES_PORT', envMap.get('POSTGRES_PORT'), String(5432), fileValues.POSTGRES_PORT));
  envMap.set('DEMO_MODE', typeof settings.demoMode === 'boolean' ? String(settings.demoMode) : envMap.get('DEMO_MODE') || 'false');
  envMap.set(
    'GUEST_DASHBOARD',
    typeof settings.guestDashboard === 'boolean' ? String(settings.guestDashboard) : envMap.get('GUEST_DASHBOARD') || 'false',
  );
  envMap.set('LOCAL_DOMAIN', envMap.get('LOCAL_DOMAIN') || settings.localDomain || 'tipi.lan');
  envMap.set(
    'ALLOW_AUTO_THEMES',
    typeof settings.allowAutoThemes === 'boolean' ? String(settings.allowAutoThemes) : envMap.get('ALLOW_AUTO_THEMES') || 'true',
  );
  envMap.delete('ALLOW_ERROR_MONITORING');
  envMap.set(
    'PERSIST_TRAEFIK_CONFIG',
    typeof settings.persistTraefikConfig === 'boolean' ? String(settings.persistTraefikConfig) : envMap.get('PERSIST_TRAEFIK_CONFIG') || 'false',
  );
  envMap.set('RUNTIPI_TRUSTED_PROXY_IPS', envMap.get('RUNTIPI_TRUSTED_PROXY_IPS') ?? settings.trustedProxyIps ?? '');
  envMap.set(
    'QUEUE_TIMEOUT_IN_MINUTES',
    typeof settings.eventsTimeout === 'number' ? String(settings.eventsTimeout) : envMap.get('QUEUE_TIMEOUT_IN_MINUTES') || '5',
  );
  envMap.set('MAX_BACKUPS', typeof settings.maxBackups === 'number' ? String(settings.maxBackups) : envMap.get('MAX_BACKUPS') || '0');
  envMap.set(
    'ADVANCED_SETTINGS',
    typeof settings.advancedSettings === 'boolean' ? String(settings.advancedSettings) : envMap.get('ADVANCED_SETTINGS') || 'false',
  );
  envMap.set('LOG_LEVEL', settings.logLevel || envMap.get('LOG_LEVEL') || 'info');
  envMap.set('EXPERIMENTAL_INSECURE_COOKIE', settings.experimental_insecureCookie ? 'true' : 'false');
  envMap.set('THEME_BASE', settings.themeBase || envMap.get('THEME_BASE') || 'gray');
  envMap.set('THEME_COLOR', settings.themeColor || envMap.get('THEME_COLOR') || 'blue');

  const generated = envUtils.envMapToString(envMap);
  const generatedValues = dotenv.parse(generated);
  const previousKeys = Object.keys(fileValues);
  if (previousKeys.length !== Object.keys(generatedValues).length || previousKeys.some((key) => fileValues[key] !== generatedValues[key])) {
    await overwriteFile(envFilePath, generated);
  }
  dotenv.config({ path: envFilePath, override: true, quiet: true });

  startupBackupBeforeAppUpdate = settings.backupBeforeAppUpdate !== false;
  startupBackupBeforeOrbisUpdate = settings.backupBeforeOrbisUpdate === true;
  startupEnvironmentPrepared = true;
  return envMap;
};
