import { dashboardFetch } from '@/lib/dashboard-session-transport';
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
const appReasons = [
  'not-configured',
  'offline',
  'route-conflict',
  'redirect-outside-private-origin',
  'no-web-interface',
  'app-stopped',
  'checking',
  'auth-required',
] as const;

export type PlatformAccessStatus = {
  version: 1;
  state: (typeof connectionStates)[number];
  dashboard: (typeof dashboardStates)[number];
  dashboardUrl: string | null;
  keyExpiresAt: string | null;
  dashboardSetup?: 'enable-https';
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

function parsePrivateEndpoints<T extends PrivateTransport>(
  records: unknown,
  webHosts: ReadonlySet<string | undefined>,
  protocol: T,
): PrivateTransportEndpoints<T> {
  const result = new Map<string, PrivateTransportEndpoint<T>[]>();
  if (!isRecord(records) || Object.keys(records).length > 2048) return result;
  const alias = protocol === 'tcp' ? /^orbis-(?:app|tcp)-[a-f0-9]{24}\./ : /^orbis-udp-[a-f0-9]{24}\./;
  const serviceOwners = new Map<string, string>();
  for (const [urn, candidates] of Object.entries(records)) {
    if (
      urn.length > 256 ||
      !/^[A-Za-z0-9_-]+:[A-Za-z0-9_-]+$/.test(urn) ||
      !Array.isArray(candidates) ||
      candidates.length < 1 ||
      candidates.length > 32
    )
      continue;
    const endpoints = new Map<number, PrivateTransportEndpoint<T>>();
    let serviceHost: string | undefined;
    for (const endpoint of candidates) {
      if (!isRecord(endpoint) || endpoint.protocol !== protocol) break;
      const { host, port } = endpoint;
      if (
        typeof host !== 'string' ||
        host.length > 253 ||
        !isTailscaleHostname(host) ||
        !alias.test(host) ||
        host.endsWith('.') ||
        host !== host.toLowerCase() ||
        (serviceHost && host !== serviceHost) ||
        webHosts.has(host) ||
        typeof port !== 'number' ||
        !Number.isInteger(port) ||
        port < 1 ||
        port > 65535 ||
        endpoints.has(port)
      )
        break;
      serviceHost = host;
      endpoints.set(port, { protocol, host, port });
    }
    if (!serviceHost || endpoints.size !== candidates.length) continue;
    const owner = serviceOwners.get(serviceHost);
    if (owner) {
      result.delete(owner);
      continue;
    }
    serviceOwners.set(serviceHost, urn);
    result.set(urn, [...endpoints.values()]);
  }
  return result;
}

export function parsePrivateAppRoutes(value: unknown) {
  const apps = parsePrivateAppAccess(value);
  const webHosts = new Set(Array.from(apps.values(), (entry) => privateTailscaleUrl(entry.url)?.hostname));
  const payload = isRecord(value) ? value : {};
  return {
    apps,
    tcpEndpoints: parsePrivateEndpoints(payload.tcpEndpoints, webHosts, 'tcp'),
    udpEndpoints: parsePrivateEndpoints(payload.udpEndpoints, webHosts, 'udp'),
  };
}

function matchesDashboardTailnet(host: string, dashboardHost: string) {
  return host !== dashboardHost && host.slice(host.indexOf('.') + 1) === dashboardHost.slice(dashboardHost.indexOf('.') + 1);
}

export function appsOnDashboardTailnet(apps: PrivateAppAccessList, dashboardUrl: string): PrivateAppAccessList {
  const dashboard = privateTailscaleUrl(dashboardUrl);
  if (!dashboard) return new Map();
  const result = new Map(apps);
  for (const [urn, app] of apps) {
    if (app.state !== 'ready') continue;
    const endpoint = privateTailscaleUrl(app.url);
    if (!endpoint || !matchesDashboardTailnet(endpoint.hostname, dashboard.hostname))
      result.set(urn, { state: 'unavailable', url: null, reason: 'route-conflict' });
  }
  return result;
}

export function endpointsOnDashboardTailnet<T extends PrivateTransport>(
  endpoints: PrivateTransportEndpoints<T>,
  dashboardUrl: string | null | undefined,
): PrivateTransportEndpoints<T> {
  const dashboard = privateTailscaleUrl(dashboardUrl);
  const result = new Map<string, PrivateTransportEndpoint<T>[]>();
  if (!dashboard) return result;
  for (const [urn, values] of endpoints) {
    const sameTailnet = values.filter(({ host }) => matchesDashboardTailnet(host, dashboard.hostname));
    if (sameTailnet.length) result.set(urn, sameTailnet);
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
    const response = await dashboardFetch(`/api/system/platform-access${part}`, {
      credentials: 'same-origin',
      cache: 'no-store',
      redirect: 'error',
      signal: controller.signal,
    });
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
        return 'Ask a tailnet administrator to enable HTTPS certificates in Tailscale Admin → DNS. Then rerun Orbis setup with Tailscale enabled.';
      }
      switch (status.dashboard) {
        case 'conflict':
          return 'Ask the Orbis host operator to review the existing Tailscale Serve route before enabling Orbis private access.';
        case 'not-configured':
          return 'Ask the Orbis host operator to rerun the installer with Tailscale access enabled. Check that HTTPS is enabled in the tailnet.';
        case 'unavailable':
          return 'Refresh after Orbis finishes setting up the private HTTPS route. If it stays unavailable, ask the Orbis host operator to check the installer result.';
        default:
          return 'Connect this device to the same tailnet, then open the private Dashboard and sign in.';
      }
    }
    case 'disconnected':
      return 'Ask an operator to reconnect Tailscale on the server, then refresh the status.';
    case 'needs-login':
      return 'Ask an operator to sign the server in to Tailscale, then refresh the status.';
    case 'needs-approval':
      return 'Ask a tailnet administrator to approve this server in the Tailscale admin console.';
    case 'key-expired':
      return 'Ask an operator to reauthenticate this server in Tailscale, then refresh the status.';
    case 'connecting':
      return 'Wait for Tailscale to connect on the server, then refresh the status.';
    case 'not-installed':
      return 'Ask a host operator to run the Orbis installer with Tailscale access enabled.';
    default:
      return status?.nativeInstalled
        ? 'Tailscale is installed. Check that its service is running on the server, then refresh the status.'
        : 'Check the server’s Tailscale service and refresh the status.';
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
      return 'Ask an operator to review this app’s private Tailscale Serve route. Its configured address could not be verified.';
    case 'redirect-outside-private-origin':
      return 'Ask an operator to check this app’s base URL so it keeps users on the private HTTPS address';
    case 'no-web-interface':
      return 'This app does not have a web interface.';
    case 'app-stopped':
      return 'Start this app from its details page, then try opening it again.';
    case 'checking':
      return 'Checking this app’s private Tailscale address. Try again in a moment.';
    case 'auth-required':
      return 'Ask an operator to configure a private route that preserves this app’s Orbis sign-in.';
    default:
      return 'Ask an operator to configure a private Tailscale Serve address for this app.';
  }
}
