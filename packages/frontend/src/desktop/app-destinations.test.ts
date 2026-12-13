/// <reference types="bun" />
import { expect, spyOn, test } from 'bun:test';
import type { GetAppDto } from '@/api-client';
import { appDestinations } from './app-destinations';
import { projectPairedPrivateAppAccess } from './cluster-platform-access';
import {
  allowsAppAddress,
  appsOnDashboardTailnet,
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
  endpointsOnDashboardTailnet,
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

test('app endpoints must match the currently verified Dashboard tailnet', () => {
  const dashboard = 'https://orbis.test-tailnet.ts.net/';
  const current = 'https://photos.test-tailnet.ts.net:8443/library?recent=1';
  const entry = (url: string) => ({ state: 'ready', url, reason: null });
  const apps = parsePrivateAppAccess({
    version: 1,
    apps: {
      'photos:store': entry(current),
      'foreign:store': entry('https://photos.previous-tailnet.ts.net/'),
      'dashboard:store': entry('https://orbis.test-tailnet.ts.net:9443/app'),
      'waiting:store': { state: 'unavailable', url: null, reason: 'checking' },
    },
  });
  const verified = appsOnDashboardTailnet(apps, dashboard);
  expect(verified.get('photos:store')?.url).toBe(current);
  expect(verified.get('foreign:store')?.reason).toBe('route-conflict');
  expect(verified.get('dashboard:store')?.reason).toBe('route-conflict');
  expect(verified.get('waiting:store')?.reason).toBe('checking');
  expect(appsOnDashboardTailnet(apps, 'https://public.example.org/').size).toBe(0);
});

test('provides recovery guidance for pending verification, protected apps and redirects', () => {
  const apps = parsePrivateAppAccess({
    version: 1,
    apps: {
      'checking:store': { state: 'unavailable', url: null, reason: 'checking' },
      'protected:store': { state: 'unavailable', url: null, reason: 'auth-required' },
      'redirect:store': { state: 'unavailable', url: null, reason: 'redirect-outside-private-origin' },
    },
  });
  expect(privateAppAccessMessage(apps.get('checking:store'))).toContain('Checking this app’s private Tailscale address');
  expect(privateAppAccessMessage(apps.get('protected:store'))).toContain('preserves this app’s Orbis sign-in');
  expect(privateAppAccessMessage(apps.get('redirect:store'))).toContain('check this app’s base URL');
  expect(allowsAppAddress({ restricted: true, apps }, 'redirect:store', 'https://photos.home.test/')).toBe(false);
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
  expect(parsePlatformAccess({ ...status, dashboard: 'conflict' }).dashboardUrl).toBeNull();
  expect(parsePlatformAccess({ ...status, dashboardUrl: 'https://public.example.net/' }).dashboard).toBe('unavailable');
  expect(parsePlatformAccess({ ...status, dashboardUrl: `${status.dashboardUrl}?unexpected=1` }).dashboardUrl).toBeNull();
  expect(parsePlatformAccess({ ...status, state: 'needs-approval' }).dashboardUrl).toBeNull();
  expect(tailscaleSetupMessage(parsePlatformAccess({ ...status, dashboard: 'not-configured' }))).toContain(
    'rerun the installer with Tailscale access enabled',
  );
  expect(tailscaleSetupMessage(parsePlatformAccess({ ...status, dashboard: 'conflict' }))).toContain('existing Tailscale Serve route');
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
  expect(tailscaleSetupMessage(status)).toContain('Check that its service is running on the server');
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
test('paired app routes require current membership and cannot alias local or other paired hosts', () => {
  const endpoint = (host: string) => `https://${host}.fixture-tailnet.ts.net/`;
  const entry = (url: string) => ({ state: 'ready', url, reason: null }) as const;
  const urn = 'photos:store';
  const localApps = parsePrivateAppAccess({ version: 1, apps: { [urn]: entry(endpoint('local-app')) } });
  const tcpHost = 'orbis-app-0123456789abcdef01234567.fixture-tailnet.ts.net';
  const tcp = new Map([['native:store', [{ protocol: 'tcp', host: tcpHost, port: 25565 } as const]]]);
  const payload = {
    version: 1,
    servers: {
      first: {
        dashboardUrl: endpoint('peer-one'),
        apps: {
          [urn]: entry(endpoint('peer-app')),
          'local-alias:store': entry(endpoint('local-app')),
          'cross-alias:store': entry(endpoint('shared-app')),
          'tcp-alias:store': entry(`https://${tcpHost}/`),
        },
      },
      second: { dashboardUrl: endpoint('peer-two'), apps: { 'duplicate:store': entry(endpoint('shared-app')) } },
      removed: { dashboardUrl: endpoint('removed-peer'), apps: { [urn]: entry(endpoint('removed-app')) } },
    },
  };
  const paired = projectPairedPrivateAppAccess(payload, new Set(['first', 'second']), endpoint('local-dashboard'), localApps, tcp);
  const scope = { restricted: true, apps: localApps, pairedApps: paired.apps };
  expect(allowsAppAddress(scope, urn, endpoint('local-app'))).toBe(true);
  expect(allowsAppAddress(scope, `first/${urn}`, endpoint('peer-app'))).toBe(true);
  expect(allowsAppAddress(scope, `first/${urn}`, endpoint('local-app'))).toBe(false);
  expect(paired.apps.get('first/local-alias:store')?.reason).toBe('route-conflict');
  expect(paired.apps.get('first/cross-alias:store')?.reason).toBe('route-conflict');
  expect(paired.apps.get('first/tcp-alias:store')?.reason).toBe('route-conflict');
  expect(paired.apps.get('second/duplicate:store')?.reason).toBe('route-conflict');
  expect(allowsAppAddress(scope, `removed/${urn}`, endpoint('removed-app'))).toBe(false);
  expect(allowsAppAddress({ ...scope, pairedApps: new Map() }, urn, endpoint('local-app'))).toBe(true);
});

test('requires numeric TCP ports on verified service aliases in the Dashboard tailnet', () => {
  const service = 'orbis-app-0123456789abcdef01234567';
  const host = `${service}.fixture-tailnet.ts.net`;
  const dashboard = 'dashboard.fixture-tailnet.ts.net';
  const endpoint = { protocol: 'tcp', host, port: 65535 } as const;
  const invalid = [
    { ...endpoint, port: 0 },
    { ...endpoint, port: 65536 },
    { ...endpoint, port: 2.5 },
    { ...endpoint, port: '3456' },
    { ...endpoint, host: '100.64.0.7' },
    { ...endpoint, host: `${service}.other-tailnet.ts.net` },
    { ...endpoint, host: dashboard },
    { ...endpoint, host: 'https://untrusted.example.org' },
    { ...endpoint, host: `${host}.` },
    { ...endpoint, protocol: 'udp' },
  ];
  const routes = parsePrivateAppRoutes({
    version: 1,
    apps: { 'web:store': { state: 'ready', url: 'https://web.fixture-tailnet.ts.net/', reason: null } },
    tcpEndpoints: {
      ...Object.fromEntries(invalid.map((candidate, index) => [`invalid-${index}:store`, [candidate]])),
      'native:store': [endpoint, { ...endpoint, port: 1 }],
      'peer/native:store': [endpoint],
    },
  });
  const verified = endpointsOnDashboardTailnet(routes.tcpEndpoints, `https://${dashboard}/`);
  expect([...verified.entries()]).toEqual([['native:store', [endpoint, { ...endpoint, port: 1 }]]]);
  expect(endpointsOnDashboardTailnet(routes.tcpEndpoints, null).size).toBe(0);
  expect(allowsAppAddress({ restricted: true, apps: routes.apps }, 'native:store', `https://${host}:65535/`)).toBe(false);
  expect(allowsAppAddress({ restricted: true, apps: routes.apps }, 'web:store', 'https://web.fixture-tailnet.ts.net/')).toBe(true);
});

test('paired native connections stay on the member and never act as browser launches', () => {
  const endpoint = (host: string) => `https://${host}.fixture-tailnet.ts.net/`;
  const tcp = (label: string, family = 'tcp') => ({
    protocol: 'tcp' as const,
    host: `orbis-${family}-${label.repeat(24)}.fixture-tailnet.ts.net`,
    port: 1883,
  });
  const web = { state: 'ready', url: endpoint('broker'), reason: null };
  const headless = { state: 'unavailable', url: null, reason: 'no-web-interface' };
  const localTcp = new Map([['local:store', [tcp('a', 'app')]]]);
  const value = {
    version: 1,
    servers: {
      first: {
        dashboardUrl: endpoint('first'),
        apps: { 'broker:store': web, 'duplicated:store': headless, 'local:store': headless },
        tcpEndpoints: { 'broker:store': [tcp('b')], 'duplicated:store': [tcp('c', 'app')], 'local:store': [tcp('a', 'app')] },
      },
      second: { dashboardUrl: endpoint('second'), apps: { 'other:store': headless }, tcpEndpoints: { 'other:store': [tcp('c', 'app')] } },
      withdrawn: { dashboardUrl: endpoint('withdrawn'), apps: { 'orphan:store': headless }, tcpEndpoints: { 'orphan:store': [tcp('e', 'app')] } },
    },
  };
  const paired = projectPairedPrivateAppAccess(value, new Set(['first', 'second']), endpoint('hub'), undefined, localTcp);
  expect([...paired.tcpEndpoints]).toEqual([['first/broker:store', [tcp('b')]]]);
  const scope = { restricted: true, pairedApps: paired.apps };
  expect(allowsAppAddress(scope, 'first/broker:store', endpoint('broker'))).toBe(true);
  expect(allowsAppAddress(scope, 'first/broker:store', `https://${tcp('b').host}:1883/`)).toBe(false);
});

test('keeps web routes when native endpoint metadata is absent or malformed', () => {
  const payload = { version: 1, apps: { 'web:store': { state: 'ready', url: 'https://web.fixture-tailnet.ts.net/', reason: null } } };
  for (const value of [payload, { ...payload, tcpEndpoints: ['invalid'], udpEndpoints: ['invalid'] }]) {
    const routes = parsePrivateAppRoutes(value);
    expect(routes.tcpEndpoints.size).toBe(0);
    expect(routes.udpEndpoints.size).toBe(0);
    expect(routes.apps.get('web:store')?.url).toBe('https://web.fixture-tailnet.ts.net/');
  }
});

test('keeps UDP distinct from web and TCP destinations and scopes it to the current paired tailnet', () => {
  const dashboard = 'https://hub.fixture-tailnet.ts.net/';
  const udp = (label: string) => ({ protocol: 'udp' as const, host: `orbis-udp-${label.repeat(24)}.fixture-tailnet.ts.net`, port: 25565 });
  const web = { state: 'ready', url: 'https://game.fixture-tailnet.ts.net/', reason: null };
  const headless = { state: 'unavailable', url: null, reason: 'no-web-interface' };
  const foreign = { ...udp('d'), host: udp('d').host.replace('fixture-tailnet', 'other-tailnet') };
  const peer = {
    dashboardUrl: 'https://peer.fixture-tailnet.ts.net/',
    apps: { 'game:store': web, 'collision:store': headless, 'wrong-protocol:store': headless, 'foreign:store': headless },
    udpEndpoints: {
      'game:store': [udp('a')],
      'collision:store': [udp('b')],
      'wrong-protocol:store': [{ ...udp('c'), protocol: 'tcp' }],
      'foreign:store': [foreign],
    },
  };
  const local = new Map([['local:store', [udp('b')]]]);
  const routes = parsePrivateAppRoutes({ version: 1, ...peer, tcpEndpoints: { 'game:store': [udp('a')] } });
  expect([...endpointsOnDashboardTailnet(routes.udpEndpoints, dashboard).keys()]).toEqual(['game:store', 'collision:store']);
  expect(routes.tcpEndpoints.size).toBe(0);
  const payload = { version: 1, servers: { member: peer } };
  const paired = projectPairedPrivateAppAccess(payload, new Set(['member']), dashboard, undefined, undefined, local);
  expect([...paired.udpEndpoints]).toEqual([['member/game:store', [udp('a')]]]);
  expect(allowsAppAddress({ restricted: true, pairedApps: paired.apps }, 'member/game:store', web.url)).toBe(true);
  expect(projectPairedPrivateAppAccess(payload, new Set(), dashboard).udpEndpoints.size).toBe(0);
});
