import type { GetAppDto } from '@/api-client';
import { localDestinations } from '@runtipi/common/schemas/addresses';
import type { AppAccessScope } from './platform-access';

type ServerAddresses = { internalIp?: string; localDomain?: string; sslPort?: number };
export type AppDestinationData = {
  app?: Pick<NonNullable<GetAppDto['app']>, 'status' | 'openPort' | 'port' | 'exposedLocal' | 'exposed' | 'domain' | 'enableAuth'> | null;
  info: Pick<GetAppDto['info'], 'no_gui' | 'url_suffix' | 'https' | 'dynamic_config' | 'port'> & Partial<Pick<GetAppDto['info'], 'urn'>>;
  metadata: Pick<GetAppDto['metadata'], 'localSubdomain'>;
};
export function appDestinations(
  { app, info, metadata }: AppDestinationData,
  settings: ServerAddresses,
  hostname: string | undefined,
  access?: AppAccessScope,
) {
  if (!app || app.status !== 'running' || info.no_gui) return [];
  if (access?.restricted) {
    const privateAccess = info.urn ? access.apps?.get(info.urn) : undefined;
    return privateAccess?.state === 'ready' ? [{ label: 'Tailscale', url: privateAccess.url }] : [];
  }
  const result = localDestinations(app, info, metadata, settings, hostname);
  if (access?.status?.mode === 'custom-domain') {
    const publicIndex = result.findIndex(({ label }) => label === 'Domain');
    if (publicIndex > 0) result.unshift(...result.splice(publicIndex, 1));
  }
  return result;
}
