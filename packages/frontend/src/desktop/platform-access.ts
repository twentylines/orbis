import { sendJson } from '@/lib/dashboard-json';
export type AccessMode = 'lan' | 'custom-domain' | 'tailscale';
const connectionStates = [
  'not-installed',
  'unavailable',
  'disconnected',
  'needs-login',
  'needs-approval',
  'key-expired',
  'connecting',
  'connected',
] as const;
const dashboardStates = ['not-configured', 'unavailable', 'conflict', 'ready'] as const;
const modes = ['lan', 'custom-domain', 'tailscale'] as const;
const appReasons = ['not-configured', 'offline', 'route-conflict', 'no-web-interface', 'app-stopped', 'names-off'] as const;

export type PlatformAccessStatus = {
  version: 1;
  state: (typeof connectionStates)[number];
  dashboard: (typeof dashboardStates)[number];
  dashboardUrl: string | null;
  keyExpiresAt: string | null;
  dashboardSetup?: 'enable-https';
  appNames?: boolean;
  nativeInstalled?: true;
  nativeNode?: { hostname: string | null; version: string | null; addresses: string[] };
  mode: AccessMode;
};
type AppAccessReason = (typeof appReasons)[number];
export type PrivateAppAccess = { url: string; state: 'ready'; reason: null } | { url: null; state: 'unavailable'; reason: AppAccessReason | null };
export type PrivateAppAccessList = ReadonlyMap<string, PrivateAppAccess>;
export type PrivateTransport = 'tcp' | 'udp';
export type PrivateTransportEndpoint<T extends PrivateTransport = PrivateTransport> = { protocol: T; host: string; port: number };
export type PrivateTransportEndpoints<T extends PrivateTransport = PrivateTransport> = ReadonlyMap<string, readonly PrivateTransportEndpoint<T>[]>;
export type AppAccessScope = {
  restricted: boolean;
  status?: Pick<PlatformAccessStatus, 'mode'>;
  apps?: PrivateAppAccessList;
  pairedApps?: PrivateAppAccessList;
};

export function allowsAppAddress({ restricted, apps, pairedApps }: AppAccessScope, urn: string, address: string | undefined) {
  if (!restricted) return true;
  const access = (urn.includes('/') ? pairedApps : apps)?.get(urn);
  return access?.state === 'ready' && privateTailscaleUrl(address)?.href === access.url;
}

export const tailscaleSettingsPath = '/settings?tab=integrations&setting=tailscale';
/** One line in the tailnet's access controls gives every app its own private address. */
export const tailscaleNamesSetting = '"nodeAttrs": [{"target": ["*"], "attr": ["dns-subdomain-resolve"]}],';
export const pairedPlatformAccessKey = 'orbis-cluster-platform-access';

export function isTailscaleHostname(hostname: string) {
  return /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.){2,}ts\.net\.?$/i.test(hostname) && hostname.length <= 254;
}

export function isTailscaleAddress(hostname: string) {
  if (/\.ts\.net\.?$/i.test(hostname) || /^\[?fd7a:115c:a1e0:/i.test(hostname)) return true;
  const match = /^100\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/.exec(hostname);
  return Boolean(match && Number(match[1]) >= 64 && Number(match[1]) <= 127);
}

export function tailscaleServiceAvailable(status: PlatformAccessStatus | undefined) {
  return Boolean(status && status.state !== 'not-installed' && status.state !== 'unavailable');
}

export function hasNativeTailscale(status: PlatformAccessStatus | undefined) {
  return status?.nativeInstalled === true || tailscaleServiceAvailable(status);
}

export function tailscaleHybridCapability(version: string | null | undefined) {
  const release = /^1\.(\d{1,4})\.(\d{1,4})(?:-t[\da-f]{7,40}(?:-g[\da-f]{7,40})?)?$/.exec(version ?? '');
  if (!release) return 'unknown';
  const minor = Number(release[1]);
  const patch = Number(release[2]);
  if (minor % 2 !== 0 || (minor === 106 && patch < 3)) return 'unknown';
  return minor >= 106 ? 'capable' : 'unsupported';
}

export function privateTailscaleUrl(value: unknown) {
  if (typeof value !== 'string' || value.length > 512 || /[^!-~]|\\/.test(value)) return null;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' &&
      isTailscaleHostname(url.hostname) &&
      url.port !== '0' &&
      !url.username &&
      !url.password &&
      !url.pathname.startsWith('//')
      ? url
      : null;
  } catch {
    return null;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function knownValue<T extends string>(list: readonly T[], value: unknown): value is T {
  return typeof value === 'string' && list.includes(value as T);
}

function parseNativeNode(value: unknown): PlatformAccessStatus['nativeNode'] {
  if (!isRecord(value)) return undefined;
  const hostname = typeof value.hostname === 'string' && isTailscaleHostname(value.hostname) ? value.hostname : null;
  const version =
    typeof value.version === 'string' && value.version.length <= 80 && /^\d+\.\d+\.\d+[A-Za-z0-9.+-]*$/.test(value.version) ? value.version : null;
  const addresses = Array.isArray(value.addresses)
    ? [
        ...new Set(
          value.addresses.slice(0, 8).filter((address): address is string => {
            if (typeof address !== 'string' || address.length > 45 || !/^[a-f0-9.:]+$/.test(address) || !isTailscaleAddress(address)) return false;
            const host = address.includes(':') ? `[${address}]` : address;
            try {
              return new URL(`http://${host}`).hostname === host;
            } catch {
              return false;
            }
          }),
        ),
      ]
    : [];
  return hostname || version || addresses.length ? { hostname, version, addresses } : undefined;
}

export function parsePlatformAccess(value: unknown): PlatformAccessStatus {
  if (
    !isRecord(value) ||
    value.version !== 1 ||
    !knownValue(connectionStates, value.state) ||
    !knownValue(dashboardStates, value.dashboard) ||
    !knownValue(modes, value.mode)
  ) {
    throw new Error('Orbis access status could not be read. Try again.');
  }
  const endpoint = value.state === 'connected' && value.dashboard === 'ready' ? privateTailscaleUrl(value.dashboardUrl) : null;
  const node = value.state === 'connected' ? parseNativeNode(value.nativeNode) : undefined;
  const dashboardUrl = endpoint && !endpoint.search && !endpoint.hash && ['/', '/dashboard'].includes(endpoint.pathname) ? endpoint.href : null;
  return {
    version: 1,
    state: value.state,
    dashboard: value.dashboard === 'ready' && !dashboardUrl ? 'unavailable' : value.dashboard,
    dashboardUrl,
    keyExpiresAt:
      typeof value.keyExpiresAt === 'string' && value.keyExpiresAt.length <= 35 && Number.isFinite(Date.parse(value.keyExpiresAt))
        ? value.keyExpiresAt
        : null,
    ...(value.state === 'unavailable' && value.nativeInstalled === true ? { nativeInstalled: true } : {}),
    ...(node ? { nativeNode: node } : {}),
    ...(value.state === 'connected' && value.dashboard === 'unavailable' && value.dashboardSetup === 'enable-https'
      ? { dashboardSetup: value.dashboardSetup }
      : {}),
    ...(dashboardUrl ? { appNames: value.appNames === true } : {}),
    mode: value.mode,
  };
}

export function parsePrivateAppAccess(value: unknown): PrivateAppAccessList {
  if (!isRecord(value) || value.version !== 1 || !isRecord(value.apps)) {
    throw new Error('Private app addresses could not be read. Try again.');
  }
  const apps = new Map<string, PrivateAppAccess>();
  for (const [urn, app] of Object.entries(value.apps)) {
    if (!isRecord(app)) continue;
    const url = app.state === 'ready' && app.reason === null ? privateTailscaleUrl(app.url) : null;
    apps.set(
      urn,
      url
        ? { url: url.href, state: 'ready', reason: null }
        : { url: null, state: 'unavailable', reason: knownValue(appReasons, app.reason) ? app.reason : null },
    );
  }
  return apps;
}

function parsePrivateEndpoints<T extends PrivateTransport>(records: unknown, protocol: T): PrivateTransportEndpoints<T> {
  const result = new Map<string, PrivateTransportEndpoint<T>[]>();
  if (!isRecord(records) || Object.keys(records).length > 2048) return result;
  for (const [urn, candidates] of Object.entries(records)) {
    if (urn.length > 256 || !/^[A-Za-z0-9_-]+:[A-Za-z0-9_-]+$/.test(urn) || !Array.isArray(candidates)) continue;
    const endpoints = new Map<string, PrivateTransportEndpoint<T>>();
    for (const endpoint of candidates.slice(0, 32)) {
      if (!isRecord(endpoint) || endpoint.protocol !== protocol) continue;
      const { host, port } = endpoint;
      if (typeof host !== 'string' || host !== host.toLowerCase() || host.endsWith('.') || !isTailscaleHostname(host)) continue;
      if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535) continue;
      endpoints.set(`${host}:${port}`, { protocol, host, port });
    }
    if (endpoints.size) result.set(urn, [...endpoints.values()]);
  }
  return result;
}

export function parsePrivateAppRoutes(value: unknown) {
  const apps = parsePrivateAppAccess(value);
  const payload = isRecord(value) ? value : {};
  return {
    apps,
    tcpEndpoints: parsePrivateEndpoints(payload.tcpEndpoints, 'tcp'),
    udpEndpoints: parsePrivateEndpoints(payload.udpEndpoints, 'udp'),
  };
}

/** Every app lives under the name of its own server, or on one of the ports that Orbis opens on that name. */
export function appsOnDashboard(apps: PrivateAppAccessList, dashboardUrl: string): PrivateAppAccessList {
  const dashboard = privateTailscaleUrl(dashboardUrl);
  if (!dashboard) return new Map();
  const result = new Map(apps);
  for (const [urn, app] of apps) {
    if (app.state !== 'ready') continue;
    const endpoint = privateTailscaleUrl(app.url);
    const opened = endpoint?.hostname === dashboard.hostname && /^21\d{3}$/.test(endpoint.port);
    if (!opened && !endpoint?.hostname.endsWith(`.${dashboard.hostname}`))
      result.set(urn, { state: 'unavailable', url: null, reason: 'route-conflict' });
  }
  return result;
}

export function endpointsOnDashboard<T extends PrivateTransport>(
  endpoints: PrivateTransportEndpoints<T>,
  dashboardUrl: string | null | undefined,
): PrivateTransportEndpoints<T> {
  const dashboard = privateTailscaleUrl(dashboardUrl);
  const result = new Map<string, PrivateTransportEndpoint<T>[]>();
  if (!dashboard) return result;
  for (const [urn, values] of endpoints) {
    const own = values.filter(({ host }) => host === dashboard.hostname);
    if (own.length) result.set(urn, own);
  }
  return result;
}

export async function readPlatformAccess<T>(part: '' | '/apps', parse: (value: unknown) => T, signals: AbortSignal[]) {
  const controller = new AbortController();
  const abort = () => controller.abort();
  const assertActive = () => {
    if (controller.signal.aborted) throw new DOMException('Access status request ended.', 'AbortError');
  };
  const deadline = setTimeout(abort, 8000);
  try {
    for (const signal of signals) {
      if (signal.aborted) abort();
      signal.addEventListener('abort', abort, { once: true });
    }
    assertActive();
    const response = await sendJson(`/api/system/platform-access${part}`, { signal: controller.signal });
    assertActive();
    if (!response.ok) throw new Error('Access status could not be read. Try again.');
    const data: unknown = await response.json();
    assertActive();
    return parse(data);
  } finally {
    clearTimeout(deadline);
    for (const signal of signals) signal.removeEventListener('abort', abort);
  }
}

export const accessModeLabel = { lan: 'Local network', 'custom-domain': 'Custom domain', tailscale: 'Tailscale' } satisfies Record<
  AccessMode,
  string
>;

export function tailscaleStatusLabel(status: PlatformAccessStatus | undefined) {
  switch (status?.state) {
    case 'connected':
      return status.dashboard === 'ready' ? 'Connected' : 'Connected, Dashboard unavailable';
    case 'disconnected':
      return 'Disconnected';
    case 'needs-login':
      return 'Sign-in required';
    case 'needs-approval':
      return 'Device approval required';
    case 'key-expired':
      return 'Device key expired';
    case 'connecting':
      return 'Connecting';
    case 'not-installed':
      return 'Not installed';
    case 'unavailable':
      return status.nativeInstalled ? 'Service unavailable' : 'Status unavailable';
    default:
      return 'Status unavailable';
  }
}

export function tailscaleSetupMessage(status: PlatformAccessStatus | undefined) {
  switch (status?.state) {
    case 'connected': {
      if (status.dashboardSetup === 'enable-https') {
        return 'Ask a tailnet administrator to enable HTTPS certificates in Tailscale Admin → DNS. Then return here to finish setup.';
      }
      switch (status.dashboard) {
        case 'conflict':
          return 'Tailscale Serve already uses the ports Orbis needs. Turn one of those routes off on the server, then refresh the status.';
        case 'not-configured':
          return 'Set up a private address for Orbis and your apps on this tailnet.';
        case 'unavailable':
          return 'Run setup to reconnect your private Dashboard.';
        default:
          return status.appNames === false
            ? 'The private Dashboard is ready. To give every app its own private address, add this line to your access controls in Tailscale. Orbis finishes the rest by itself.'
            : 'Connect this device to the same tailnet, then open the private Dashboard and sign in.';
      }
    }
    case 'disconnected':
      return 'Run setup to reconnect this server to Tailscale.';
    case 'needs-login':
      return 'Sign in to Tailscale to connect this server.';
    case 'needs-approval':
      return 'Ask a tailnet administrator to approve this server in the Tailscale admin console.';
    case 'key-expired':
      return 'Sign in to Tailscale again to reconnect this server.';
    case 'connecting':
      return 'Wait for Tailscale to connect on the server, then refresh the status.';
    case 'not-installed':
      return 'Setup installs Tailscale and connects Orbis and your apps to your private network.';
    default:
      return status?.nativeInstalled
        ? 'Run setup to start Tailscale and reconnect this server.'
        : 'Refresh to check the connection or run setup to connect this server.';
  }
}

export function privateAppAccessMessage(access: PrivateAppAccess | undefined, loading = false, failed = false, status?: PlatformAccessStatus) {
  if (loading) return 'Checking this app’s private Tailscale address. Try again in a moment.';
  if (status && (status.state !== 'connected' || status.dashboard !== 'ready')) return tailscaleSetupMessage(status);
  if (failed) return 'Private app addresses could not be checked. Refresh Tailscale status in Settings and retry.';
  switch (access?.reason) {
    case 'offline':
      return 'Reconnect the server to Tailscale, then refresh its status in Settings.';
    case 'route-conflict':
      return 'This app’s private address could not be read. Ask an operator to check the web path in its settings.';
    case 'names-off':
      return 'Private app addresses are not turned on for this tailnet yet. An operator can do that in the Tailscale settings.';
    case 'no-web-interface':
      return 'This app does not have a web interface.';
    case 'app-stopped':
      return 'Start this app from its details page, then try opening it again.';
    default:
      return 'This app does not offer a web address yet. Open its port or give it a local address in its settings.';
  }
}
