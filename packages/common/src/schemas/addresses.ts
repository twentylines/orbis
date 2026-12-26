export function secureAccessOrigin(hostname: unknown, sslPort: unknown = 443): string | null {
  if (typeof hostname !== 'string' || hostname.length > 253 || /[\s/:@?#\\%]/.test(hostname)) return null;
  if (typeof sslPort !== 'number' || !Number.isInteger(sslPort) || sslPort < 1 || sslPort > 65535) return null;
  try {
    const address = new URL(`https://${hostname}`);
    const host = address.hostname;
    if (!host.includes('.') || /^[\d.]+$/.test(host) || host.endsWith('.invalid')) return null;
    if (!host.split('.').every((label) => /^[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?$/i.test(label))) return null;
    return `https://${host}${sslPort === 443 ? '' : `:${sslPort}`}`;
  } catch {
    return null;
  }
}

export function localDestinations(
  app: { enableAuth?: boolean; openPort?: boolean; port?: number | null; exposedLocal?: boolean; exposed?: boolean; domain?: string | null },
  info: { dynamic_config?: boolean; https?: boolean; port?: number; url_suffix?: string },
  metadata: { localSubdomain?: string },
  settings: { internalIp?: string; localDomain?: string; sslPort?: number },
  hostname?: string,
) {
  const result: { label: string; url: string }[] = [];
  const suffix = info.url_suffix || '/';
  if (!/^\/(?!\/)[!-~]*$/.test(suffix) || suffix.includes('\\')) return [];
  const add = (label: string, address: string | null) => {
    if (!address) return;
    let base: URL;
    try {
      base = new URL(address);
    } catch {
      return;
    }
    if (base.username || base.password || base.href !== `${base.origin}/`) return;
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
  return result;
}
