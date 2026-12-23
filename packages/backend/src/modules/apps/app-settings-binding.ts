import { sha256Hex, canonicalJson } from '@/common/values';
import type { App } from '@/core/database/drizzle/types';

/** Bind the SQL app row, excluding the independently refreshed catalogue relation. */
export function appSettingsBinding(value: App) {
  const { appStore: _catalogue, ...row } = value as App & { appStore?: unknown };
  const body = canonicalJson(row);
  if (!body || Buffer.byteLength(body) > 2 * 1024 * 1024) throw new Error('Application settings could not be verified.');
  return sha256Hex(body);
}
