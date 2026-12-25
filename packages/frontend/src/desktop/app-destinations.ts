import type { GetAppDto } from '@/api-client';
import { appUrl } from './app-opening';
import { secureAccessOrigin } from './secure-access';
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
  const result: { label: string; url: string }[] = [];
  const suffix = info.url_suffix || '/';
  if (!/^\/(?!\/)[!-~]*$/.test(suffix) || suffix.includes('\\')) return [];
  const add = (label: string, address: string | null) => {
    if (!address) return;
    const base = appUrl(address);
    if (!base || base.href !== `${base.origin}/`) return;
    const url = new URL(suffix, base);
    if (url.origin === base.origin && !result.some((item) => item.url === url.href)) result.push({ label, url: url.href });
  };
  if (!app.enableAuth && (app.openPort || !info.dynamic_config)) {
    const addPort = (label: string, address: string) => {
      const port = app.port ?? info.port;
      if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535) return;
      const host = address.includes(':') && !address.startsWith('[') ? `[${address}]` : address;
      if (!/^(?:[a-z0-9.-]+|\[[a-f0-9:]+\])$/i.test(host)) return;
      add(label, `${info.https ? 'https' : 'http'}://${host}:${port}`);
    };
    if (hostname) addPort('Server address', hostname);
    if (settings.internalIp) addPort('LAN address', settings.internalIp);
  }
  if (app.exposedLocal && metadata.localSubdomain && !metadata.localSubdomain.includes('.') && settings.localDomain)
    add('Local domain', secureAccessOrigin(`${metadata.localSubdomain}.${settings.localDomain}`, settings.sslPort));
  if (app.exposed && app.domain) add('Domain', secureAccessOrigin(app.domain, settings.sslPort));
  if (access?.status?.mode === 'custom-domain') {
    const publicIndex = result.findIndex(({ label }) => label === 'Domain');
    if (publicIndex > 0) result.unshift(...result.splice(publicIndex, 1));
  }
  return result;
}
