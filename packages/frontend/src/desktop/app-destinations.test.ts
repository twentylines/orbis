/// <reference types="bun" />
import { expect, spyOn, test } from 'bun:test';
import type { GetAppDto } from '@/api-client';
import { appDestinations } from './app-destinations';
import { projectPairedPrivateAppAccess } from './cluster-platform-access';
import {
  allowsAppAddress,
  appsOnDashboard,
  hasNativeTailscale,
  isTailscaleAddress,
  parsePlatformAccess,
  parsePrivateAppAccess,
  parsePrivateAppRoutes,
  privateAppAccessMessage,
  readPlatformAccess,
  tailscaleHybridCapability,
  tailscaleSetupMessage,
  tailscaleStatusLabel,
  tailscaleServiceAvailable,
  endpointsOnDashboard,
} from './platform-access';
import { primaryAppAddress } from './app-opening';

const fixture = () =>
  ({
    app: { status: 'running', port: 8081, openPort: true, exposedLocal: true, exposed: true, domain: 'photos.example.test' },
    info: { port: 80, dynamic_config: true, https: false, no_gui: false, url_suffix: '/photos?view=grid' },
    metadata: { localSubdomain: 'photos' },
  }) as GetAppDto & { app: NonNullable<GetAppDto['app']> };
const settings = { localDomain: 'home.test', sslPort: 443 };

test('reports capability for supported release versions without inferring a peer handshake', () => {
  expect(tailscaleHybridCapability('1.106.3-tcd47bbd27-g31ea84788')).toBe('capable');
  expect(tailscaleHybridCapability('1.108.0')).toBe('capable');
  expect(tailscaleHybridCapability('1.104.7')).toBe('unsupported');
  for (const version of [null, '1.106.2', '1.107.0', '1.108.0-dev', '2.0.0', 'unreported']) {
    expect(tailscaleHybridCapability(version)).toBe('unknown');
  }
});

test('uses the installed port, configured domains and app path', () => {
  expect(appDestinations(fixture(), settings, '192.0.2.10')).toEqual([
    { label: 'Server address', url: 'http://192.0.2.10:8081/photos?view=grid' },
    { label: 'Local domain', url: 'https://photos.home.test/photos?view=grid' },
    { label: 'Domain', url: 'https://photos.example.test/photos?view=grid' },
  ]);
});
test('prefers the configured app domain from a custom-domain dashboard', () => {
  const data = fixture();
  const hostname = 'orbis.example.test';
  const options = { ...settings, internalIp: '192.168.1.20', sslPort: 8443 };
  const destination = appDestinations(data, options, hostname, { restricted: false, status: { mode: 'custom-domain' } });
  expect(primaryAppAddress(destination, `https://${hostname}`)).toBe('https://photos.example.test:8443/photos?view=grid');
  expect(destination.some(({ label }) => label === 'LAN address')).toBe(true);
  const local = appDestinations(data, options, options.internalIp, { restricted: false, status: { mode: 'lan' } });
  expect(primaryAppAddress(local, `http://${options.internalIp}`)).toBe('http://192.168.1.20:8081/photos?view=grid');
});
test('formats IPv6 and a nonstandard TLS port', () => {
  const data = fixture();
  data.info.https = true;
  const addresses = appDestinations(data, { ...settings, sslPort: 8443 }, '2001:db8::1');
  expect(addresses[0]?.url).toBe('https://[2001:db8::1]:8081/photos?view=grid');
  expect(addresses[1]?.url).toBe('https://photos.home.test:8443/photos?view=grid');
});
test('does not launch stopped, missing or headless apps', () => {
  const data = fixture();
  data.app.status = 'stopped';
  expect(appDestinations(data, settings, 'localhost')).toEqual([]);
  data.app.status = 'running';
  data.info.no_gui = true;
  expect(appDestinations(data, settings, 'localhost')).toEqual([]);
  expect(appDestinations({ ...data, app: null }, settings, 'localhost')).toEqual([]);
});
test('only offers enabled routes and does not invent a missing local domain', () => {
  const data = fixture();
  data.app.openPort = false;
  data.app.exposed = false;
  expect(appDestinations(data, {}, 'localhost')).toEqual([]);
});
test('rejects malformed saved addresses and embedded credentials', () => {
  const data = fixture();
  data.app.domain = 'user:password@example.test';
  expect(appDestinations(data, {}, '').map(({ label }) => label)).toEqual([]);
});
test('only accepts an app path rooted on its intended host and valid domain labels', () => {
  const data = fixture();
  for (const suffix of ['//other.test', '/\\other.test', '@other.test', 'evil', ':9999/', '/one\ntwo']) {
    data.info.url_suffix = suffix;
    expect(appDestinations(data, settings, '192.168.1.8')).toEqual([]);
  }
  data.info.url_suffix = '/';
  for (const label of ['evil.test/', 'evil.test', 'evil@other', '-evil', 'evil-', 'x'.repeat(64)]) {
    data.metadata.localSubdomain = label;
    expect(appDestinations(data, settings, undefined).map(({ label }) => label)).toEqual(['Domain']);
  }
  data.app.port = 1.5;
  expect(appDestinations(data, { sslPort: 65536 }, '192.168.1.8')).toEqual([]);
});

test('deduplicates equivalent local and public addresses', () => {
  const data = fixture();
  data.app.openPort = false;
  data.app.domain = 'photos.home.test';
  expect(appDestinations(data, settings, 'localhost')).toHaveLength(1);
});

test('offers the configured LAN address only when the host port is available', () => {
  const data = fixture();
  const addresses = { ...settings, internalIp: '192.168.1.20' };
  expect(appDestinations(data, addresses, 'orbis.home.test')[1]).toEqual({
    label: 'LAN address',
    url: 'http://192.168.1.20:8081/photos?view=grid',
  });
  expect(appDestinations(data, addresses, addresses.internalIp).some(({ label }) => label === 'LAN address')).toBe(false);
  data.app.openPort = false;
  expect(appDestinations(data, addresses, 'orbis.home.test').some(({ label }) => label === 'LAN address')).toBe(false);
});

test('Tailscale launches use only the current verified app endpoint and fail closed without one', () => {
  const data = fixture();
  data.info.urn = 'photos:store';
  const url = 'https://photos.example-tailnet.ts.net/photos?view=grid#recent';
  const privateApps = parsePrivateAppAccess({
    version: 1,
    apps: { [data.info.urn]: { state: 'ready', url, reason: null } },
  });
  const scope = { restricted: true, apps: privateApps };
  expect(appDestinations(data, settings, '192.168.1.20', scope)).toEqual([{ label: 'Tailscale', url }]);
  expect(appDestinations(data, settings, 'dashboard.example-tailnet.ts.net', { restricted: true })).toEqual([]);
  expect(allowsAppAddress(scope, data.info.urn, url)).toBe(true);
  expect(allowsAppAddress(scope, `peer/${data.info.urn}`, url)).toBe(false);
  expect(allowsAppAddress(scope, data.info.urn, 'https://photos.example.test/photos')).toBe(false);
  expect(allowsAppAddress(scope, data.info.urn, 'https://photos.example-tailnet.ts.net/photos?view=list#recent')).toBe(false);
  data.app.status = 'stopped';
  expect(appDestinations(data, settings, '192.168.1.20', scope)).toEqual([]);
});

test('refuses public, insecure or credential-bearing Tailscale destinations', () => {
  const urls = [
    'https://photos.example.net/',
    'http://photos.example-tailnet.ts.net/',
    'https://user@photos.example-tailnet.ts.net/',
    'https://100.64.0.7/',
  ];
  const apps = parsePrivateAppAccess({
    version: 1,
    apps: Object.fromEntries(urls.map((url, index) => [`app-${index}`, { state: 'ready', url, reason: null }])),
  });
  expect([...apps.values()].every(({ url, state }) => state === 'unavailable' && url === null)).toBe(true);
  expect(privateAppAccessMessage(undefined, false, true)).toContain('Refresh Tailscale status');
});

test('app addresses must live under the current Dashboard', () => {
  const dashboard = 'https://orbis.test-tailnet.ts.net/';
  const current = 'https://photos.orbis.test-tailnet.ts.net:8443/library?recent=1';
  const entry = (url: string) => ({ state: 'ready', url, reason: null });
  const apps = parsePrivateAppAccess({
    version: 1,
    apps: {
      'photos:store': entry(current),
      'neighbour:store': entry('https://photos.test-tailnet.ts.net/'),
      'dashboard:store': entry('https://orbis.test-tailnet.ts.net:9443/app'),
      'opened:store': entry('https://orbis.test-tailnet.ts.net:21004/app'),
      'waiting:store': { state: 'unavailable', url: null, reason: 'names-off' },
    },
  });
  const verified = appsOnDashboard(apps, dashboard);
  expect(verified.get('photos:store')?.url).toBe(current);
  expect(verified.get('neighbour:store')?.reason).toBe('route-conflict');
  expect(verified.get('dashboard:store')?.reason).toBe('route-conflict');
  expect(verified.get('opened:store')?.url).toBe('https://orbis.test-tailnet.ts.net:21004/app');
  expect(verified.get('waiting:store')?.reason).toBe('names-off');
  expect(privateAppAccessMessage(verified.get('waiting:store'))).toContain('not opened a private address');
  expect(appsOnDashboard(apps, 'https://public.example.org/').size).toBe(0);
});

test('shows the authenticated Dashboard URL only while its private route is ready', () => {
  const status = {
    version: 1,
    state: 'connected',
    dashboard: 'ready',
    dashboardUrl: 'https://orbis.example-tailnet.ts.net/',
    keyExpiresAt: null,
    mode: 'lan',
  };
  expect(parsePlatformAccess(status).dashboardUrl).toBe(status.dashboardUrl);
  const ports = { ...status, dashboard: 'unavailable', appPortsOnly: true, nativeNode: { hostname: 'orbis.example-tailnet.ts.net' } };
  expect(parsePlatformAccess(ports)).toMatchObject({ dashboardUrl: null, appPortsOnly: true });
  expect(parsePlatformAccess({ ...ports, state: 'disconnected' }).appPortsOnly).toBeUndefined();
  expect(parsePlatformAccess({ ...ports, nativeNode: { hostname: 'other.example.com' } }).appPortsOnly).toBeUndefined();
  expect(parsePlatformAccess({ ...status, dashboard: 'conflict' }).dashboardUrl).toBeNull();
  expect(parsePlatformAccess({ ...status, dashboardUrl: 'https://public.example.net/' }).dashboard).toBe('unavailable');
  expect(parsePlatformAccess({ ...status, dashboardUrl: `${status.dashboardUrl}?unexpected=1` }).dashboardUrl).toBeNull();
  expect(parsePlatformAccess({ ...status, state: 'needs-approval' }).dashboardUrl).toBeNull();
  expect(tailscaleSetupMessage(parsePlatformAccess({ ...status, dashboard: 'not-configured' }))).toContain('Set up a private address');
  expect(tailscaleSetupMessage(parsePlatformAccess({ ...status, dashboard: 'conflict' }))).toContain('Tailscale Serve already uses');
  expect(tailscaleSetupMessage(parsePlatformAccess(status))).toContain('open the private Dashboard');
});

test('recognizes tailnet names and addresses before the authenticated API responds', () => {
  for (const host of ['orbis.example-tailnet.ts.net', '100.64.0.7', '100.127.255.255', '[fd7a:115c:a1e0::7]'])
    expect(isTailscaleAddress(host)).toBe(true);
  for (const host of ['orbis.local', 'orbis.example.net', '100.63.255.255', '100.128.0.0', '[fd7b:115c:a1e0::7]'])
    expect(isTailscaleAddress(host)).toBe(false);
});

test('keeps detected native access available for troubleshooting when the daemon is unreachable', () => {
  const outage = {
    version: 1,
    state: 'unavailable',
    dashboard: 'ready',
    dashboardUrl: 'https://orbis.example-tailnet.ts.net/',
    mode: 'lan',
  };
  const status = parsePlatformAccess({ ...outage, nativeInstalled: true });
  expect(hasNativeTailscale(status)).toBe(true);
  expect(status.mode).toBe('lan');
  expect(status.dashboardUrl).toBeNull();
  expect(tailscaleStatusLabel(status)).toBe('Service unavailable');
  expect(tailscaleServiceAvailable(status)).toBe(false);
  expect(tailscaleServiceAvailable({ ...status, state: 'connected' })).toBe(true);
  expect(tailscaleSetupMessage(status)).toContain('Run setup to start Tailscale');
  expect(hasNativeTailscale(parsePlatformAccess(outage))).toBe(false);
  expect(hasNativeTailscale(parsePlatformAccess({ ...outage, nativeInstalled: 'true' }))).toBe(false);
  expect(hasNativeTailscale(parsePlatformAccess({ ...outage, state: 'not-installed', nativeInstalled: true }))).toBe(false);
});

test('a request canceled by the session ignores stale data and releases its abort listeners', async () => {
  const session = new AbortController();
  const query = new AbortController();
  const listeners = [spyOn(session.signal, 'removeEventListener'), spyOn(query.signal, 'removeEventListener')];
  const fetch = spyOn(globalThis, 'fetch').mockImplementation(
    Object.assign(
      async (_path: RequestInfo | URL, request?: RequestInit) => {
        session.abort();
        expect(request?.signal?.aborted).toBe(true);
        return Response.json({ stale: true });
      },
      { preconnect: globalThis.fetch.preconnect },
    ),
  );
  try {
    await expect(readPlatformAccess('/apps', (value) => value, [session.signal, query.signal])).rejects.toHaveProperty('name', 'AbortError');
    expect(fetch).toHaveBeenCalledTimes(1);
    for (const listener of listeners) expect(listener).toHaveBeenCalledTimes(1);
    await expect(readPlatformAccess('', (value) => value, [session.signal])).rejects.toHaveProperty('name', 'AbortError');
    expect(fetch).toHaveBeenCalledTimes(1);
  } finally {
    fetch.mockRestore();
    for (const listener of listeners) listener.mockRestore();
  }
});
const pairedUrl = (host: string) => `https://${host}.fixture-tailnet.ts.net/`;
const readyAt = (host: string) => ({ state: 'ready', url: pairedUrl(host), reason: null }) as const;

test('paired apps need a current pairing and stay under the name of their own server', () => {
  const urn = 'photos:store';
  const port = (host: string, protocol: 'tcp' | 'udp' = 'tcp') => ({ protocol, host: `${host}.fixture-tailnet.ts.net`, port: 25565 });
  const payload = {
    version: 1,
    servers: {
      first: {
        dashboardUrl: pairedUrl('one'),
        apps: {
          [urn]: readyAt('photos.one'),
          'local:store': readyAt('photos.hub'),
          'other:store': readyAt('photos.two'),
          'stopped:store': { state: 'unavailable', url: null, reason: 'app-stopped' },
          'game:store': { state: 'unavailable', url: null, reason: 'no-web-interface' },
        },
        tcpEndpoints: { 'game:store': [port('one')], 'stopped:store': [port('one')], [urn]: [port('two')], 'missing:store': [port('one')] },
        udpEndpoints: { 'game:store': [port('one', 'udp')] },
      },
      second: { dashboardUrl: pairedUrl('hub'), apps: { [urn]: readyAt('photos.hub') } },
      removed: { dashboardUrl: pairedUrl('removed'), apps: { [urn]: readyAt('photos.removed') } },
    },
  };
  const paired = projectPairedPrivateAppAccess(payload, new Set(['first', 'second']), pairedUrl('hub'));
  const scope = { restricted: true, apps: parsePrivateAppAccess({ version: 1, apps: { [urn]: readyAt('photos.hub') } }), pairedApps: paired.apps };
  expect([...paired.dashboards.keys()]).toEqual(['first']);
  expect(allowsAppAddress(scope, urn, pairedUrl('photos.hub'))).toBe(true);
  expect(allowsAppAddress(scope, `first/${urn}`, pairedUrl('photos.one'))).toBe(true);
  expect(allowsAppAddress(scope, `first/${urn}`, pairedUrl('photos.hub'))).toBe(false);
  expect(allowsAppAddress(scope, `removed/${urn}`, pairedUrl('photos.removed'))).toBe(false);
  expect(paired.apps.get('first/local:store')?.reason).toBe('route-conflict');
  expect(paired.apps.get('first/other:store')?.reason).toBe('route-conflict');
  expect([...paired.tcpEndpoints]).toEqual([['first/game:store', [port('one')]]]);
  expect([...paired.udpEndpoints]).toEqual([['first/game:store', [port('one', 'udp')]]]);
  expect(projectPairedPrivateAppAccess(payload, new Set(), pairedUrl('hub')).apps.size).toBe(0);
});

test('only offers real ports on the current Dashboard address', () => {
  const host = 'dashboard.fixture-tailnet.ts.net';
  const endpoint = { protocol: 'tcp', host, port: 65535 } as const;
  const invalid = [
    { ...endpoint, port: 0 },
    { ...endpoint, port: 65536 },
    { ...endpoint, port: 2.5 },
    { ...endpoint, port: '3456' },
    { ...endpoint, host: '100.64.0.7' },
    { ...endpoint, host: 'dashboard.other-tailnet.ts.net' },
    { ...endpoint, host: `app.${host}` },
    { ...endpoint, host: 'https://untrusted.example.org' },
    { ...endpoint, host: `${host}.` },
    { ...endpoint, protocol: 'udp' },
  ];
  const routes = parsePrivateAppRoutes({
    version: 1,
    apps: { 'web:store': readyAt('web.dashboard') },
    tcpEndpoints: {
      ...Object.fromEntries(invalid.map((candidate, index) => [`invalid-${index}:store`, [candidate]])),
      'native:store': [endpoint, { ...endpoint, port: 1 }],
      'peer/native:store': [endpoint],
    },
    udpEndpoints: ['invalid'],
  });
  const verified = endpointsOnDashboard(routes.tcpEndpoints, `https://${host}/`);
  expect([...verified.entries()]).toEqual([['native:store', [endpoint, { ...endpoint, port: 1 }]]]);
  expect(endpointsOnDashboard(routes.tcpEndpoints, null).size).toBe(0);
  expect(routes.udpEndpoints.size).toBe(0);
  expect(routes.apps.get('web:store')?.url).toBe(pairedUrl('web.dashboard'));
  expect(allowsAppAddress({ restricted: true, apps: routes.apps }, 'native:store', `https://${host}:65535/`)).toBe(false);
});

test('never offers a bare port around a protected entrance', () => {
  const data = fixture();
  data.app.enableAuth = true;
  expect(appDestinations(data, settings, '10.0.0.2').map(({ label }) => label)).toEqual(['Local domain', 'Domain']);
});
