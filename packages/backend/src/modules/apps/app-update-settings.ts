import { randomBytes } from 'node:crypto';
import { sha256Hex, canonicalJson } from '@/common/values';
import { type } from 'arktype';
import type { AppInfo } from '@runtipi/common/schemas';
import type { appFormSchema } from '../app-lifecycle/dto/app-lifecycle.dto';
import { getAppConfigUpdate } from '../app-lifecycle/services/app-config';

/** The saved request and normalized target settings travel with the update's existing receipt. */
export const appUpdateSettingsSchema = type({
  sourceSha256: '/^[a-f0-9]{64}$/',
  values: type({
    exposed: 'boolean',
    exposedLocal: 'boolean',
    openPort: 'boolean',
    'port?': 'number',
    domain: 'string | null',
    localSubdomain: 'string | null',
    config: { '[string]': 'unknown' },
    isVisibleOnGuestDashboard: 'boolean',
    enableAuth: 'boolean',
    maxBackups: 'number | null',
  }).onUndeclaredKey('reject'),
}).onUndeclaredKey('reject');
export type AppUpdateSettings = typeof appUpdateSettingsSchema.infer;

export function appUpdateInputHash(value: unknown) {
  const bytes = canonicalJson(value);
  if (typeof bytes !== 'string' || Buffer.byteLength(bytes) > 2 * 1024 * 1024) throw new Error('App update settings could not be verified.');
  return sha256Hex(bytes);
}

export function appUpdateSettings(info: AppInfo, original: unknown, validated: typeof appFormSchema.infer): AppUpdateSettings {
  const result = appUpdateSettingsSchema.assert({
    sourceSha256: appUpdateInputHash(original),
    values: JSON.parse(JSON.stringify(getAppConfigUpdate(info, validated))),
  });
  appUpdateInputHash(result);
  return structuredClone(result);
}

/** Umbrel shows a password to its users that Orbis asks for. An app that already uses one keeps it. One that needs it for the first time gets a new one. */
export async function keepSavedPasswords(info: AppInfo, form: typeof appFormSchema.infer, readEnvironment: () => Promise<{ content: string }>) {
  const missing = (info.form_fields ?? []).filter(
    ({ type, required, env_variable }) => type === 'password' && required && [undefined, null, ''].includes(form[env_variable] as string),
  );
  if (!missing.length) return;
  const saved = new Map((await readEnvironment()).content.split(/\r?\n/).map((line) => [line.split('=', 1)[0], line.slice(line.indexOf('=') + 1)]));
  for (const { env_variable } of missing) {
    const password = saved.get(env_variable) || (info.catalog_format === 'umbrel' && randomBytes(18).toString('base64url'));
    if (password) form[env_variable] = password;
  }
}

export function matchesAppUpdateSettings(row: object, settings: AppUpdateSettings, committed: boolean) {
  const parsed = appUpdateSettingsSchema.assert(settings);
  return committed
    ? Object.entries(parsed.values).every(([key, value]) => appUpdateInputHash(Reflect.get(row, key)) === appUpdateInputHash(value))
    : appUpdateInputHash(Reflect.get(row, 'config')) === parsed.sourceSha256;
}
