import { ConfigurationService } from '@/core/config/configuration.service';
import { GUARDS_METADATA } from '@nestjs/common/constants';
import { chmod, mkdtemp, realpath, rmdir, unlink } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { AppFilesManager } from '../apps/app-files-manager';
import { AppsRepository } from '../apps/apps.repository';
import { AuthGuard } from '../auth/auth.guard';
import { PlatformAccessController } from './platform-access.controller';
import { PlatformAccessService } from './platform-access.service';

const dashboardUrl = 'https://orbis.example-tailnet.ts.net/';
const status = { version: 1, state: 'connected', dashboard: 'ready', dashboardUrl, keyExpiresAt: '2027-01-01T00:00:00Z' };
const installed = (appName: string, status = 'running', enableAuth = false) => ({ appName, appStoreSlug: 'test', status, enableAuth });
const ready = (url: string) => ({ state: 'ready', url, reason: null });
const unavailable = (reason: string) => ({ state: 'unavailable', url: null, reason });
let area: string | undefined;
let server: http.Server | undefined;

function service(apps = [installed('notes')], info: Record<string, { no_gui?: boolean; url_suffix?: string }> = {}) {
  return new PlatformAccessService(
    {
      getApps: vi.fn().mockResolvedValue(apps),
      getAppByUrn: (urn: string) => Promise.resolve(apps.find((app) => `${app.appName}:${app.appStoreSlug}` === urn)),
    } as unknown as AppsRepository,
    { get: () => ({ localDomain: 'orbis.home' }) } as unknown as ConfigurationService,
    { getInstalledAppInfo: (urn: string) => Promise.resolve(info[urn] ?? {}) } as unknown as AppFilesManager,
  );
}

async function startHost(statusReply: unknown, appReply: unknown, mode = 0o600, protectedReply: unknown = null) {
  area = await mkdtemp(path.join(await realpath(tmpdir()), 'a-'));
  const socket = path.join(area, 'h');
  const calls: string[] = [];
  server = http.createServer((req, res) => {
    const route = req.url ?? '';
    calls.push(route);
    res.end(JSON.stringify(route === '/v1/tailscale/status' ? statusReply : route === '/v1/tailscale/auth-routes' ? protectedReply : appReply));
  });
  await new Promise<void>((resolve, reject) => server?.once('error', reject).listen(socket, resolve));
  await chmod(socket, mode);
  vi.stubEnv('ORBIS_HOST_SOCKET', socket);
  return calls;
}

afterEach(async () => {
  if (server) await new Promise<void>((resolve, reject) => server?.close((error) => (error ? reject(error) : resolve())));
  if (area) {
    try {
      await unlink(path.join(area, 'h'));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    await rmdir(area);
  }
  server = undefined;
  area = undefined;
  vi.unstubAllEnvs();
});

it('uses the installed web path and query only on the verified private app origin', async () => {
  await startHost(status, {
    version: 1,
    apps: {
      'photos:test': ready('https://photos.example-tailnet.ts.net/'),
      'unsafe:test': ready('https://unsafe.example-tailnet.ts.net/'),
      'headless:test': ready('https://headless.example-tailnet.ts.net/'),
    },
  });
  const access = service([installed('photos'), installed('unsafe'), installed('headless')], {
    'photos:test': { url_suffix: '/library?view=grid#recent' },
    'unsafe:test': { url_suffix: '//outside.example/path' },
    'headless:test': { no_gui: true },
  });
  await expect(access.launches()).resolves.toEqual({
    version: 1,
    apps: {
      'photos:test': ready('https://photos.example-tailnet.ts.net/library?view=grid#recent'),
      'unsafe:test': unavailable('route-conflict'),
      'headless:test': unavailable('no-web-interface'),
    },
  });
});

it('requires an authenticated request before returning any platform access information', () => {
  expect(Reflect.getMetadata(GUARDS_METADATA, PlatformAccessController)).toEqual([AuthGuard]);
});

it('reports an off-origin app redirect without giving either protected or direct apps a launch URL', async () => {
  const redirect = unavailable('redirect-outside-private-origin');
  const apps = { 'direct:test': redirect, 'protected:test': redirect };
  await startHost(status, { version: 1, apps });
  const access = service([installed('direct'), installed('protected', 'running', true)]);
  await expect(access.launches(new URL(dashboardUrl).origin)).resolves.toEqual({ version: 1, apps });
});

it('reports a detected native installation during a daemon outage without offering its old Dashboard address', async () => {
  await startHost({ ...status, state: 'unavailable', nativeInstalled: true }, null);
  const access = service();
  await expect(access.status('http://192.168.50.2')).resolves.toEqual({
    version: 1,
    state: 'unavailable',
    dashboard: 'unavailable',
    dashboardUrl: null,
    keyExpiresAt: status.keyExpiresAt,
    nativeInstalled: true,
    mode: 'lan',
  });
  await expect(access.launches()).resolves.toEqual({ version: 1, apps: { 'notes:test': unavailable('offline') } });
});

it('keeps native node details separate from route readiness and reports only private Tailscale addresses', async () => {
  await startHost(
    {
      ...status,
      dashboard: 'not-configured',
      nativeNode: {
        hostname: 'orbis.example-tailnet.ts.net',
        version: '1.94.1-tfixture',
        addresses: ['100.64.8.10', 'fd7a:115c:a1e0::9', '100.64.8.10', '100.128.8.10', '192.168.8.10', '100.64.999.9'],
        token: 'fixture-private-field',
      },
    },
    null,
  );
  const access = service();
  const view = await access.status('http://192.168.50.2');
  expect(view).toMatchObject({ mode: 'lan', dashboard: 'not-configured', dashboardUrl: null });
  expect(view.nativeNode).toEqual({
    hostname: 'orbis.example-tailnet.ts.net',
    version: '1.94.1-tfixture',
    addresses: ['100.64.8.10', 'fd7a:115c:a1e0::9'],
  });
});

it('sends private TCP endpoints only to the verified Dashboard origin for running headless apps without web authentication', async () => {
  const scopedHost = (label: string) => `orbis-app-${label.repeat(24)}.example-tailnet.ts.net`;
  const tcp = (label: string, port = 27165) => ({ protocol: 'tcp', host: scopedHost(label), port });
  await startHost(status, {
    version: 1,
    apps: { 'web:test': ready('https://web.example-tailnet.ts.net/') },
    tcpEndpoints: {
      'game:test': [tcp('a', 27166), tcp('a')],
      'stopped:test': [tcp('b')],
      'authenticated:test': [tcp('c')],
      'web:test': [tcp('d')],
      'unknown:test': [tcp('e')],
    },
  });
  const access = service([installed('game'), installed('stopped', 'stopped'), installed('authenticated', 'running', true), installed('web')], {
    'game:test': { no_gui: true },
    'stopped:test': { no_gui: true },
    'authenticated:test': { no_gui: true },
  });
  await expect(access.launches(new URL(dashboardUrl).origin)).resolves.toEqual({
    version: 1,
    apps: {
      'game:test': unavailable('no-web-interface'),
      'stopped:test': unavailable('app-stopped'),
      'authenticated:test': unavailable('auth-required'),
      'web:test': ready('https://web.example-tailnet.ts.net/'),
    },
    tcpEndpoints: { 'game:test': [tcp('a'), tcp('a', 27166)] },
  });
  for (const origin of [undefined, 'https://dashboard.example.com', 'http://192.168.1.100', 'https://other.example-tailnet.ts.net']) {
    await expect(access.launches(origin)).resolves.not.toHaveProperty('tcpEndpoints');
  }
});

it('refuses TCP hostname reuse, copied URLs, cross-tailnet hosts and mismatched protocols', async () => {
  const sameNet = `orbis-app-${'a'.repeat(24)}.example-tailnet.ts.net`;
  const tcp = (host: string, port = 1234) => ({ protocol: 'tcp', host, port });
  const withWeb = `orbis-app-${'b'.repeat(24)}.example-tailnet.ts.net`;
  await startHost(status, {
    version: 1,
    apps: { 'web:test': ready(`https://${withWeb}/`) },
    tcpEndpoints: {
      'one:test': [tcp(sameNet)],
      'two:test': [tcp(sameNet, 1235)],
      'copied:test': [tcp(`https://${sameNet}/`)],
      'foreign:test': [tcp(sameNet.replace('example-tailnet', 'other-tailnet'))],
      'invalid:test': [tcp(sameNet, 0)],
      'udp:test': [{ ...tcp(sameNet), protocol: 'udp' }],
      'reuse:test': [tcp(withWeb)],
    },
  });
  const names = ['one', 'two', 'copied', 'foreign', 'invalid', 'udp', 'reuse'];
  const access = service(
    [installed('web'), ...names.map((name) => installed(name))],
    Object.fromEntries(names.map((name) => [`${name}:test`, { no_gui: true }])),
  );
  const launch = await access.launches(new URL(dashboardUrl).origin);
  expect(launch).not.toHaveProperty('tcpEndpoints');
  expect(launch.apps['web:test']).toEqual(ready(`https://${withWeb}/`));
});

it('delivers native TCP and UDP endpoints alongside HTTPS only in the verified Tailscale session', async () => {
  const web = ready('https://broker.example-tailnet.ts.net/');
  const tcp = { protocol: 'tcp', host: `orbis-tcp-${'a'.repeat(24)}.example-tailnet.ts.net`, port: 1883 };
  const udp = (label: string) => ({ protocol: 'udp', host: `orbis-udp-${label.repeat(24)}.example-tailnet.ts.net`, port: 1883 });
  await startHost(status, {
    version: 1,
    apps: { 'broker:test': web },
    tcpEndpoints: {
      'broker:test': [tcp],
      'protected:test': [{ ...tcp, host: tcp.host.replace('aaaa', 'bbbb') }],
    },
    udpEndpoints: {
      'broker:test': [udp('a')],
      'protected:test': [udp('b')],
      'unauthorized:test': [udp('c')],
      'stopped:test': [udp('d')],
      'foreign:test': [{ ...udp('f'), host: udp('f').host.replace('example-tailnet', 'outside-tailnet') }],
      'mislabeled:test': [{ ...tcp, protocol: 'udp' }],
    },
  });
  const access = service([
    installed('broker'),
    installed('protected', 'running', true),
    installed('stopped', 'stopped'),
    installed('foreign'),
    installed('mislabeled'),
  ]);
  const apps = {
    'broker:test': web,
    'protected:test': unavailable('auth-required'),
    'stopped:test': unavailable('app-stopped'),
    'foreign:test': unavailable('not-configured'),
    'mislabeled:test': unavailable('not-configured'),
  };
  await expect(access.launches(new URL(dashboardUrl).origin)).resolves.toEqual({
    version: 1,
    apps,
    tcpEndpoints: { 'broker:test': [tcp] },
    udpEndpoints: { 'broker:test': [udp('a')] },
  });
  for (const origin of ['http://192.168.1.100', 'https://dashboard.example.com', 'https://peer.example-tailnet.ts.net']) {
    await expect(access.launches(origin)).resolves.toEqual({ version: 1, apps });
  }
});

it('reports the current client mode per origin and shares one bounded Host status read', async () => {
  const calls = await startHost(status, null);
  const access = service();
  for (const [origin, mode] of [
    ['http://192.168.1.10:8080', 'lan'],
    ['https://orbis.home', 'lan'],
    ['https://dashboard.example.com', 'custom-domain'],
    [dashboardUrl, 'tailscale'],
    ['http://100.64.2.5:8080', 'tailscale'],
    ['http://[fd7a:115c:a1e0::1234]:8080', 'tailscale'],
    ['http://100.128.1.4:8080', 'lan'],
  ]) {
    await expect(access.status(origin)).resolves.toEqual({ ...status, mode });
  }
  await expect(access.isVerifiedDashboardOrigin(new URL(dashboardUrl).origin)).resolves.toBe(true);
  await expect(access.isVerifiedDashboardOrigin('https://not-orbis.example-tailnet.ts.net')).resolves.toBe(false);
  expect(calls).toEqual(['/v1/tailscale/status']);
});

it('reports an enrolled tailnet that needs HTTPS without publishing an address', async () => {
  const beforeHttps = { ...status, dashboard: 'unavailable', dashboardSetup: 'enable-https' };
  await startHost(beforeHttps, null);
  await expect(service().status('http://192.168.1.10:8080')).resolves.toEqual({
    ...beforeHttps,
    dashboardUrl: null,
    mode: 'lan',
  });
});

it('only returns distinct same-tailnet HTTPS routes for eligible installed apps', async () => {
  const notes = ready('https://notes.example-tailnet.ts.net:9443/notes/');
  const calls = await startHost(status, {
    version: 1,
    apps: {
      'notes:test': notes,
      'shared-host:test': ready('https://orbis.example-tailnet.ts.net:8443/'),
      'crossed:test': ready('https://orbis.other-tailnet.ts.net/'),
      'public:test': ready('https://outside.example.com/'),
      'http-only:test': ready('http://notes.example-tailnet.ts.net:8080/'),
      'duplicate-first:test': ready('https://shared.example-tailnet.ts.net:443/'),
      'duplicate-second:test': ready('https://shared.example-tailnet.ts.net:8443/'),
      'stopped:test': ready('https://stopped.example-tailnet.ts.net/'),
      'unknown:test': ready('https://unknown.example-tailnet.ts.net/'),
      'headless:test': unavailable('no-web-interface'),
      'checking:test': unavailable('checking'),
      'authenticated:test': ready('https://authenticated.example-tailnet.ts.net/'),
    },
  });
  const apps = [
    'notes',
    'shared-host',
    'crossed',
    'public',
    'http-only',
    'headless',
    'checking',
    'missing',
    'duplicate-first',
    'duplicate-second',
  ].map((app) => installed(app));
  const access = service([...apps, installed('stopped', 'stopped'), installed('authenticated', 'running', true)]);
  await expect(access.launches()).resolves.toEqual({
    version: 1,
    apps: {
      'notes:test': notes,
      'shared-host:test': unavailable('route-conflict'),
      'crossed:test': unavailable('route-conflict'),
      'public:test': unavailable('route-conflict'),
      'http-only:test': unavailable('route-conflict'),
      'duplicate-first:test': unavailable('route-conflict'),
      'duplicate-second:test': unavailable('route-conflict'),
      'headless:test': unavailable('no-web-interface'),
      'checking:test': unavailable('checking'),
      'authenticated:test': unavailable('auth-required'),
      'missing:test': unavailable('not-configured'),
      'stopped:test': unavailable('app-stopped'),
    },
  });
  expect(calls).toEqual(['/v1/tailscale/status', '/v1/tailscale/routes']);
});

it('does not ask for app routes when the local status socket is not protected', async () => {
  const calls = await startHost(status, null, 0o666);
  const access = service();
  await expect(access.status(dashboardUrl)).resolves.toMatchObject({ state: 'unavailable', dashboardUrl: null, mode: 'tailscale' });
  await expect(access.launches()).resolves.toEqual({ version: 1, apps: { 'notes:test': unavailable('offline') } });
  expect(calls).toEqual([]);
});

it('only issues protected app admission and launch results for current ownership and independent readiness', async () => {
  const notes = 'https://notes.example-tailnet.ts.net/';
  const settings = 'https://settings.example-tailnet.ts.net/';
  const wrong = 'https://unrelated.example-tailnet.ts.net/';
  const privateRoute = { ...ready(notes), authentication: 'orbis' };
  const calls = await startHost(
    status,
    { version: 1, apps: { 'notes:test': privateRoute, 'settings:test': { ...ready(settings), authentication: 'orbis' } } },
    0o600,
    { version: 1, apps: { 'notes:test': notes, 'settings:test': wrong, 'stopped:test': 'https://stopped.example-tailnet.ts.net/' } },
  );
  const access = service([installed('notes', 'running', true), installed('settings', 'running', true), installed('stopped', 'stopped', true)]);
  const notesOrigin = new URL(notes).origin;
  const lookups = [access.privateAppRoute(notesOrigin), access.privateAppRoute(`${notesOrigin}:8443`)];
  const [binding, wrongPort] = await Promise.all(lookups);
  expect(binding).toEqual({
    dashboardOrigin: new URL(dashboardUrl).origin,
    appOrigin: notesOrigin,
    urn: 'notes:test',
    requiresSignIn: true,
  });
  expect(wrongPort).toBeNull();
  expect(calls).toEqual(['/v1/tailscale/status', '/v1/tailscale/auth-routes']);
  await expect(access.privateAppRoute(`${notesOrigin}:8443`)).resolves.toBeNull();
  expect(calls).toEqual(['/v1/tailscale/status', '/v1/tailscale/auth-routes', '/v1/tailscale/auth-routes']);
  await expect(access.privateAppRoute('https://stopped.example-tailnet.ts.net')).resolves.toBeNull();
  await expect(access.launches()).resolves.toEqual({
    version: 1,
    apps: {
      'notes:test': ready(notes),
      'settings:test': unavailable('auth-required'),
      'stopped:test': unavailable('app-stopped'),
    },
  });
});

it('requires current gateway ownership and an exact match with the installed app sign-in setting', async () => {
  const photos = 'https://photos.example-tailnet.ts.net/';
  const old = 'https://old.example-tailnet.ts.net/';
  const app = installed('photos');
  const replies = {
    version: 1,
    apps: {
      'photos:test': { ...ready(photos), authentication: 'application' },
      'unbound:test': { ...ready('https://unbound.example-tailnet.ts.net/'), authentication: 'application' },
      'unknown:test': { ...ready('https://unknown.example-tailnet.ts.net/'), authentication: 'unexpected' },
    },
  };
  await startHost(status, replies, 0o600, { version: 1, apps: { 'photos:test': photos, 'unbound:test': old } });
  const access = service([app, installed('unbound'), installed('unknown')]);
  const origin = new URL(photos).origin;
  await expect(access.privateAppRoute(origin)).resolves.toMatchObject({ urn: 'photos:test', requiresSignIn: false });
  await expect(access.privateAppRoute(`http://${new URL(photos).hostname}`)).resolves.toBeNull();
  await expect(access.launches()).resolves.toEqual({
    version: 1,
    apps: { 'photos:test': ready(photos), 'unbound:test': unavailable('route-conflict'), 'unknown:test': unavailable('route-conflict') },
  });
  app.enableAuth = true;
  await expect(access.privateAppRoute(origin)).resolves.toMatchObject({ urn: 'photos:test', requiresSignIn: true });
  await expect(access.launches()).resolves.toMatchObject({ apps: { 'photos:test': unavailable('auth-required') } });
  replies.apps['photos:test'].authentication = 'orbis';
  await expect(access.launches()).resolves.toMatchObject({ apps: { 'photos:test': ready(photos) } });
});
