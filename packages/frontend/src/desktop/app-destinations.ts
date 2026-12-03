import type { GetAppDto } from '@/api-client';
import type { AppAccessScope } from './platform-access';

type ServerAddresses = { internalIp?: string; localDomain?: string; sslPort?: number };
export type AppDestinationData = {
  app?: Pick<NonNullable<GetAppDto['app']>, 'status' | 'openPort' | 'port' | 'exposedLocal' | 'exposed' | 'domain'> | null;
  info: Pick<GetAppDto['info'], 'no_gui' | 'url_suffix' | 'https' | 'dynamic_config' | 'port'> & Partial<Pick<GetAppDto['info'], 'urn'>>;
  metadata: Pick<GetAppDto['metadata'], 'localSubdomain'>;
};
export function appDestinations({ app, info, metadata }: AppDestinationData, settings: ServerAddresses, hostname: string, access?: AppAccessScope) {
  if (!app || app.status !== 'running' || info.no_gui) return [];
  if (access?.restricted) {
    const privateAccess = info.urn ? access.apps?.get(info.urn) : undefined;
    return privateAccess?.state === 'ready' ? [{ label: 'Tailscale', url: privateAccess.url }] : [];
  }
  const result: { label: string; url: string }[] = [];
  const tlsPort = settings.sslPort && settings.sslPort !== 443 ? `:${settings.sslPort}` : '';
  const suffix = info.url_suffix || '';
  const add = (label: string, address: string) => {
    try {
      const url = new URL(address);
      if (['http:', 'https:'].includes(url.protocol) && !url.username && !url.password && !result.some((item) => item.url === url.href)) {
        result.push({ label, url: url.href });
      }
    } catch {
      /* An incomplete saved address is not a launch destination. */
    }
  };
  if (app.openPort || !info.dynamic_config) {
    const addPort = (label: string, address: string) => {
      const host = address.includes(':') && !address.startsWith('[') ? `[${address}]` : address;
      add(label, `${info.https ? 'https' : 'http'}://${host}:${app.port ?? info.port}${suffix}`);
    };
    addPort('Server address', hostname);
    if (settings.internalIp) addPort('LAN address', settings.internalIp);
  }
  if (app.exposedLocal && metadata.localSubdomain && settings.localDomain)
    add('Local domain', `https://${metadata.localSubdomain}.${settings.localDomain}${tlsPort}${suffix}`);
  if (app.exposed && app.domain) add('Domain', `https://${app.domain}${tlsPort}${suffix}`);
  if (access?.status?.mode === 'custom-domain') {
    const publicIndex = result.findIndex(({ label }) => label === 'Domain');
    if (publicIndex > 0) result.unshift(...result.splice(publicIndex, 1));
  }
  return result;
}
