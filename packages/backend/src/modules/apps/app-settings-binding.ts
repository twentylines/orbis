import { revisionOf } from '@/common/revision';
import { sha256Hex, canonicalJson } from '@/common/values';
import type { App } from '@/core/database/drizzle/types';

/** Bind the SQL app row, excluding the independently refreshed catalogue relation. */
export function appSettingsBinding(value: App) {
  const { appStore: _catalogue, ...row } = value as App & { appStore?: unknown };
  const body = canonicalJson(row);
  if (!body || Buffer.byteLength(body) > 2 * 1024 * 1024) throw new Error('Application settings could not be verified.');
  return sha256Hex(body);
}

/** Changes only with the settings themselves, not when the app starts, stops or updates. */
export const appSettingsRevision = ({
  config,
  port,
  openPort,
  exposed,
  exposedLocal,
  domain,
  localSubdomain,
  enableAuth,
  isVisibleOnGuestDashboard,
  maxBackups,
}: App) => revisionOf([config, port, openPort, exposed, exposedLocal, domain, localSubdomain, enableAuth, isVisibleOnGuestDashboard, maxBackups]);
