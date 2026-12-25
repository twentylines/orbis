import { describe, expect, test, mock } from 'bun:test';
import type { Cluster, ClusterServer } from './cluster';
import { approvePairedAddress } from './app-opening';
import { pairedServers } from './cluster-data';
import { clusterApp, pairedDashboard, pairedPinIsGone, serverAppsQuery, type ClusterManagedApp, type ServerApps } from './paired-apps';
import { serverState } from './server-state';

const hades: ClusterServer = { id: 'hades', name: 'Hades', url: 'https://192.168.0.20', role: 'member', local: false };
const home: ClusterServer = { id: 'home', name: 'Home', url: 'https://home.test', role: 'admin', local: true };
const admin: ClusterServer = { ...hades, url: '', role: 'admin' };
const entry = (app: object = {}, info: object = {}, metadata: object = {}): ClusterManagedApp => ({
  app: {
    id: 1,
    createdAt: 1,
    status: 'running',
    version: 1,
    ignoredVersion: null,
    port: 8091,
    openPort: true,
    exposed: false,
    exposedLocal: false,
    domain: null,
    ...app,
  },
  info: {
    urn: 'photos:store',
    name: 'Photos',
    available: true,
    categories: [],
    no_gui: false,
    port: 8091,
    https: false,
    dynamic_config: true,
    ...info,
  },
  metadata: { latestVersion: 1, localSubdomain: 'photos', ...metadata },
});
const inventory: ServerApps = { installed: [], addresses: { internalIp: '192.168.0.20', port: 80, localDomain: 'b.lan', sslPort: 443 } };
const none = { apps: new Map(), dashboards: new Map(), tcpEndpoints: new Map(), udpEndpoints: new Map(), pending: false, failed: false };
const lan = { access: { restricted: false, appsPending: false, appsFailed: false }, paired: none, location: new URL('http://192.168.0.10/') };
const tailnet = {
  ...lan,
  access: { ...lan.access, restricted: true },
  paired: {
    ...none,
    apps: new Map([['hades/photos:store', { state: 'ready' as const, url: 'https://photos.hades.tail1.ts.net/', reason: null }]]),
    dashboards: new Map([['hades', 'https://hades.tail1.ts.net/']]),
  },
  location: new URL('https://home.tail1.ts.net/'),
};
const open = (server: ClusterServer, app = entry(), browser: typeof lan | typeof tailnet = lan, list = inventory, stale = false) =>
  clusterApp(server, app, list, stale, browser);

describe('opening apps of paired servers', () => {
  test('uses the address of the server the app runs on, never that of this one', () => {
    expect(open(hades).request).toMatchObject({
      urn: 'hades/photos:store',
      serverName: 'Hades',
      launchUrl: 'http://192.168.0.20:8091/',
      manageUrl: 'https://192.168.0.20/apps/store/photos',
    });
    expect(open(home, entry(), lan, { ...inventory, addresses: {} }).request).toMatchObject({
      urn: 'photos:store',
      launchUrl: 'http://192.168.0.10:8091/',
      manageUrl: '/apps/store/photos',
    });
  });
  test('a member opens the apps of its admin server at the address that server sent', () => {
    expect(open(admin).request?.launchUrl).toBe('http://192.168.0.20:8091/');
    expect(pairedDashboard(admin, inventory.addresses, lan)).toBe('http://192.168.0.20');
  });
  test('a secure page prefers the domain, because it cannot show a plain address in a window', () => {
    const app = entry({ exposed: true, domain: 'photos.test' });
    expect(open(hades, app, { ...lan, location: new URL('https://home.test/') }).request?.launchUrl).toBe('https://photos.test/');
  });
  test('on Tailscale only the private address counts', () => {
    expect(open(hades, entry(), tailnet).request?.launchUrl).toBe('https://photos.hades.tail1.ts.net/');
    const missing = open(hades, entry(), { ...tailnet, paired: { ...none, dashboards: tailnet.paired.dashboards } });
    expect(missing.request).toBeUndefined();
    expect(missing.reason).toBeTruthy();
    expect(pairedDashboard(hades, inventory.addresses, tailnet)).toBe('https://hades.tail1.ts.net');
  });
  test('a server paired over Tailscale is opened at its local address from outside the tailnet', () => {
    const paired = { ...hades, url: 'https://hades.tail1.ts.net' };
    expect(open(paired).request?.launchUrl).toBe('http://192.168.0.20:8091/');
    const old = open(paired, entry(), lan, { ...inventory, addresses: {} });
    expect(old.request).toBeUndefined();
    expect(old.reason).toBe('Update Orbis on Hades to open its apps from here.');
  });
  test('can open an exposed domain even when the paired Tailscale host has no LAN address', () => {
    const paired = { ...hades, url: 'https://hades.tail1.ts.net' };
    const app = entry({ exposed: true, domain: 'photos.test' });
    expect(open(paired, app, lan, { installed: [], addresses: {} }).request?.launchUrl).toBe('https://photos.test/');
  });
  test('never falls back to LAN routes from a public dashboard, even while access is loading', () => {
    const outside = { ...lan, location: new URL('https://home.myserver.org/') };
    const addresses = { ...inventory.addresses, domain: 'hades.myserver.org', sslPort: 8443 };
    expect(pairedDashboard(admin, addresses, outside)).toBe('https://hades.myserver.org:8443');
    expect(pairedDashboard(admin, inventory.addresses, outside)).toBeUndefined();
    expect(pairedDashboard(hades, inventory.addresses, outside)).toBeUndefined();
    expect(open(hades, entry({ exposedLocal: true }), outside).request).toBeUndefined();
    expect(open(admin, entry({ exposed: true, domain: 'photos.myserver.org' }), outside, { installed: [], addresses }).request).toMatchObject({
      launchUrl: 'https://photos.myserver.org:8443/',
      manageUrl: 'https://hades.myserver.org:8443/apps/store/photos',
    });
    expect(pairedDashboard(admin, addresses, tailnet)).toBe('https://hades.tail1.ts.net');
  });
  test('rejects public, loopback and malformed LAN candidates', () => {
    for (const internalIp of ['127.0.0.1', '203.0.113.7', '192.168.1.10@outside.org', '192.168.1.10/other']) {
      expect(open(admin, entry(), lan, { installed: [], addresses: { internalIp } }).request).toBeUndefined();
    }
  });
  test('checks an alternate origin on first use and again after a port or pairing change', () => {
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'window');
    const confirm = mock(() => true).mockReturnValueOnce(false);
    Object.defineProperty(globalThis, 'window', { value: { confirm }, configurable: true });
    try {
      expect(approvePairedAddress(hades, 'http://192.168.0.20:8081')).toBe(true);
      expect(confirm).not.toHaveBeenCalled();
      expect(approvePairedAddress(hades, 'https://photos.test')).toBe(false);
      expect(confirm).toHaveBeenCalledWith(expect.stringContaining('https://photos.test'));
      expect(approvePairedAddress(hades, 'https://photos.test')).toBe(true);
      expect(approvePairedAddress(hades, 'https://photos.test/other')).toBe(true);
      expect(confirm).toHaveBeenCalledTimes(2);
      approvePairedAddress(hades, 'https://photos.test:8443');
      approvePairedAddress({ ...hades, pairing: 'next' }, 'https://photos.test');
      expect(confirm).toHaveBeenCalledTimes(4);
    } finally {
      if (descriptor) Object.defineProperty(globalThis, 'window', descriptor);
      else Reflect.deleteProperty(globalThis, 'window');
    }
  });
  test('says why a running app cannot be opened', () => {
    const app = open(hades, entry({ openPort: false }));
    expect(app.request).toBeUndefined();
    expect(app.reason).toBe('Photos has no address outside its server. Open its port or give it a domain in its settings on Hades.');
  });
  test('offers nothing for a stopped app, an app without pages or a server that is away', () => {
    for (const app of [
      open(hades, entry({ status: 'stopped' })),
      open(hades, entry({}, { no_gui: true })),
      open(hades, entry(), lan, inventory, true),
    ]) {
      expect(app.request).toBeUndefined();
      expect(app.reason).toBeUndefined();
    }
  });
  test('an address from another server cannot carry anything but a web address', () => {
    expect(pairedDashboard({ ...hades, url: 'javascript:alert(1)' }, {}, lan)).toBeUndefined();
    expect(pairedDashboard({ ...hades, url: 'https://a:b@hades.test' }, {}, lan)).toBeUndefined();
  });
});

describe('paired servers', () => {
  const cluster = (values: Partial<Cluster>): Cluster => ({ id: 'c', name: 'C', role: 'admin', localId: 'home', servers: [home, hades], ...values });
  test('does not reuse the last list after pairing the same server at the same address', () => {
    const paired = (pairing: string) =>
      pairedServers(cluster({ role: 'member', admin: { id: 'hades', name: 'Hades', apps: true, pairing } }))[0] as ClusterServer;
    expect(serverAppsQuery(paired('first')).queryKey).not.toEqual(serverAppsQuery(paired('second')).queryKey);
  });
  test('retains remote pins until removal or a complete live list confirms absence', () => {
    const pin = 'hades/photos:store';
    const list = { server: hades, inventory, stale: false };
    expect(pairedPinIsGone(pin, undefined, [])).toBe(false);
    expect(pairedPinIsGone(pin, cluster({ role: 'member', servers: [home], admin: { id: 'hades', name: 'Hades' } }), [])).toBe(false);
    expect(pairedPinIsGone(pin, cluster({}), [])).toBe(false);
    expect(pairedPinIsGone(pin, cluster({}), [{ ...list, stale: true }])).toBe(false);
    expect(pairedPinIsGone(pin, cluster({}), [{ ...list, query: { isStale: true } }])).toBe(false);
    expect(pairedPinIsGone(pin, cluster({}), [{ ...list, inventory: { ...inventory, omitted: 1 } }])).toBe(false);
    expect(pairedPinIsGone(pin, cluster({}), [{ ...list, inventory: { ...inventory, installed: [entry()] } }])).toBe(false);
    expect(pairedPinIsGone(pin, cluster({}), [list])).toBe(true);
    expect(pairedPinIsGone(pin, cluster({ servers: [home] }), [])).toBe(true);
  });
  test('the admin server knows its members, a member only an admin server that shares its apps', () => {
    expect(pairedServers(cluster({})).map(({ id }) => id)).toEqual(['hades']);
    const member = { role: 'member' as const, servers: [home] };
    expect(pairedServers(cluster({ ...member, admin: { id: 'hades', name: 'Hades', apps: true } }))).toEqual([admin]);
    expect(pairedServers(cluster({ ...member, admin: { id: 'hades', name: 'Hades' } }))).toEqual([]);
    expect(pairedServers(cluster({ role: 'standalone', servers: [home] }))).toEqual([]);
    expect(pairedServers(undefined)).toEqual([]);
  });
});

describe('server state', () => {
  const now = new Date(2026, 11, 25, 18, 0).getTime();
  const minute = 60_000;
  test('is offline since the last contact, with the day once it is not today', () => {
    expect(serverState({ offline: { since: now - 30 * minute }, now }).label).toMatch(/^Offline since 0?5:30|^Offline since 17:30/);
    expect(serverState({ offline: { since: now - 48 * 60 * minute }, now }).label).toMatch(/23/);
    expect(serverState({ offline: {}, now })).toEqual({ kind: 'offline', label: 'Offline' });
  });
  test('stays updating while Orbis restarts, but not forever', () => {
    const update = { job: { state: 'running' } };
    expect(serverState({ update, now }).kind).toBe('updating');
    expect(serverState({ update, offline: { since: now }, updateReadAt: now - minute, now }).kind).toBe('updating');
    expect(serverState({ update, offline: { since: now }, updateReadAt: now - 20 * minute, now }).kind).toBe('offline');
    expect(serverState({ update: { job: { state: 'complete' } }, now }).kind).toBe('online');
  });
});
