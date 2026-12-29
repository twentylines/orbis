import { ConfigurationService } from '@/core/config/configuration.service';
import { GUARDS_METADATA } from '@nestjs/common/constants';
import type { SSEService } from '@/core/sse/sse.service';
import type { LoggerService } from '@/core/logger/logger.service';
import type Dockerode from 'dockerode';
import { mkdir, mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { Subject } from 'rxjs';
import { isDoorKey } from '@/common/door-key';
import { dockerAppHash } from '../docker-apps/docker-apps.model';
import { appNames } from './tailnet-routes';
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
const dashboardOrigin = new URL(dashboardUrl).origin;
const status = { version: 1, state: 'connected', dashboard: 'ready', dashboardUrl, keyExpiresAt: '2027-01-01T00:00:00Z', appNames: true };
type Info = { no_gui?: boolean; url_suffix?: string; https?: boolean; port?: number };
let id = 0;
const installed = (appName: string, status = 'running', enableAuth = false, more = {}) => ({
  id: ++id,
  appName,
  appStoreSlug: 'test',
  status,
  enableAuth,
  port: null as number | null,
  localSubdomain: null,
  ...more,
});
const container = (app: string, ports: object[], more = {}) => ({
  Names: [`/${app}`],
  State: 'running',
  Labels: { 'runtipi.managed': 'true', 'runtipi.appurn': `${app}:test`, 'com.docker.compose.service': 'web' },
  Ports: ports,
  HostConfig: { NetworkMode: 'bridge' },
  NetworkSettings: { Networks: { runtipi_tipi_main_network: { Gateway: '172.18.0.1' } } },
  ...more,
});
const web = (port: number, inside = 80) => ({ IP: '0.0.0.0', PrivatePort: inside, PublicPort: port, Type: 'tcp' });
const ready = (url: string) => ({ state: 'ready', url, reason: null });
const unavailable = (reason: string) => ({ state: 'unavailable', url: null, reason });
let area: string | undefined;
let server: http.Server | undefined;

function service(apps = [installed('notes')], info: Record<string, Info> = {}, containers: object[] = [], main: Record<string, object> = {}) {
  const events = new Subject<never>();
  const access = new PlatformAccessService(
    {
      getApps: vi.fn().mockResolvedValue(apps),
      getAppByUrn: (urn: string) => Promise.resolve(apps.find((app) => `${app.appName}:${app.appStoreSlug}` === urn)),
    } as unknown as AppsRepository,
    { get: (key: string) => (key === 'directories' ? { dataDir: area } : { localDomain: 'orbis.home' }) } as unknown as ConfigurationService,
    {
      getInstalledAppInfo: (urn: string) => Promise.resolve(info[urn] ?? {}),
      getSourceDockerComposeYaml: (urn: string) =>
        main[urn]
          ? Promise.resolve({ content: { services: { web: { 'x-runtipi': { is_main: true, ...main[urn] } } } } })
          : Promise.reject(new Error()),
    } as unknown as AppFilesManager,
    { getTopicObservable: () => events } as unknown as SSEService,
    { warn: vi.fn() } as unknown as LoggerService,
    { info: () => Promise.resolve({ ID: 'daemon' }), listContainers: vi.fn().mockResolvedValue(containers) } as unknown as Dockerode,
  );
  return access;
}

async function startHost(reply: unknown, doors?: { asked?: object[] }, others: object[] = []) {
  area = await mkdtemp(path.join(await realpath(tmpdir()), 'a-'));
  await mkdir(path.join(area, 'traefik/dynamic'), { recursive: true });
  const socket = path.join(area, 'h');
  const calls: string[] = [];
  server = http.createServer(async (req, res) => {
    calls.push(req.url ?? '');
    if (req.url === '/v1/tailscale/containers') return res.end(JSON.stringify({ version: 1, containers: others }));
    if (req.url !== '/v1/tailscale/apps') return res.end(JSON.stringify(reply));
    const { apps, key } = JSON.parse(Buffer.concat(await req.toArray()).toString());
    expect(isDoorKey(key)).toBe(true);
    if (!doors) return res.writeHead(404).end('{}');
    doors.asked = apps;
    const opened = apps.map((app: { id: string }, index: number) => [app.id, `${dashboardUrl.slice(0, -1)}:${21000 + index}`]);
    res.end(JSON.stringify({ version: 1, apps: { ...Object.fromEntries(opened), 'elsewhere:test': 'https://other.example-tailnet.ts.net:21000' } }));
  });
  await new Promise<void>((resolve, reject) => server?.once('error', reject).listen(socket, resolve));
  vi.stubEnv('ORBIS_HOST_SOCKET', socket);
  return calls;
}

const proxyFile = () => readFile(path.join(area ?? '', 'traefik/dynamic/orbis-tailnet-apps.yml'), 'utf8').then(JSON.parse, () => null);

afterEach(async () => {
  if (server) await new Promise<void>((resolve, reject) => server?.close((error) => (error ? reject(error) : resolve())));
  if (area) await rm(area, { recursive: true, force: true });
  server = undefined;
  area = undefined;
  vi.unstubAllEnvs();
});

it('gives every running app its own name below the Dashboard and tells the proxy', async () => {
  await startHost(status);
  const apps = [
    installed('photos', 'running', true, { port: 8123 }),
    installed('unsafe', 'running', false, { port: 8124 }),
    installed('headless'),
    installed('stopped', 'stopped'),
    installed('closed'),
    installed('labelled', 'running', false, { localSubdomain: 'My-Wiki' }),
    installed('shared', 'running', false, { port: 8200 }),
  ];
  const access = service(
    apps,
    {
      'photos:test': { url_suffix: '/library?view=grid#recent', https: true },
      'unsafe:test': { url_suffix: '//outside.example/path' },
      'headless:test': { no_gui: true },
    },
    [
      container('photos', [web(8123, 443)]),
      container('unsafe', [web(8124)]),
      container('headless', [{ ...web(25565, 25565) }, { ...web(25565, 25565), Type: 'udp' }, { ...web(9000), IP: '127.0.0.1' }]),
      container('labelled', [{ PrivatePort: 3000, Type: 'tcp' }], {
        Labels: {
          'runtipi.managed': 'true',
          'runtipi.appurn': 'labelled:test',
          'traefik.http.services.labelled-test.loadbalancer.server.port': '3000',
        },
      }),
      container('shared', [], { HostConfig: { NetworkMode: 'host' }, NetworkSettings: { Networks: { host: {} } } }),
    ],
  );
  const port = (protocol: string) => ({ protocol, host: 'orbis.example-tailnet.ts.net', port: 25565 });
  const view = {
    version: 1,
    apps: {
      'photos:test': ready('https://photos.orbis.example-tailnet.ts.net/library?view=grid#recent'),
      'unsafe:test': unavailable('route-conflict'),
      'headless:test': unavailable('no-web-interface'),
      'stopped:test': unavailable('app-stopped'),
      'closed:test': unavailable('not-configured'),
      'labelled:test': ready('https://my-wiki.orbis.example-tailnet.ts.net/'),
      'shared:test': ready('https://shared.orbis.example-tailnet.ts.net/'),
    },
  };
  await expect(access.launches(dashboardOrigin)).resolves.toEqual({
    ...view,
    tcpEndpoints: { 'headless:test': [port('tcp')] },
    udpEndpoints: { 'headless:test': [port('udp')] },
  });
  await expect(access.launches('http://192.168.1.100')).resolves.toEqual(view);
  const { http } = await proxyFile();
  expect(http.routers['orbis-tailnet-photos']).toEqual({
    rule: 'Host(`photos.orbis.example-tailnet.ts.net`)',
    entryPoints: ['websecure'],
    service: 'orbis-tailnet-photos',
    tls: {},
    middlewares: ['runtipi@docker'],
  });
  expect(http.services['orbis-tailnet-photos'].loadBalancer).toEqual({
    servers: [{ url: 'https://photos:443' }],
    serversTransport: 'insecuretransport@file',
  });
  expect(http.routers['orbis-tailnet-my-wiki']).not.toHaveProperty('middlewares');
  expect(http.services['orbis-tailnet-my-wiki'].loadBalancer.servers).toEqual([{ url: 'http://labelled:3000' }]);
  expect(http.services['orbis-tailnet-shared'].loadBalancer.servers).toEqual([{ url: 'http://172.18.0.1:8200' }]);
  expect(Object.keys(http.routers)).toHaveLength(4);
});

it('offers the open port of an app until its name works, and forgets names that no longer do', async () => {
  const reply = { ...status };
  await startHost(reply);
  const access = service([installed('notes', 'running', false, { port: 8123 })], {}, [container('notes', [web(8123)])]);
  await access.launches();
  expect(await proxyFile()).not.toBeNull();
  reply.appNames = false;
  vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 5000 });
  try {
    await expect(access.launches(dashboardOrigin)).resolves.toEqual({
      version: 1,
      apps: { 'notes:test': unavailable('names-off') },
      tcpEndpoints: { 'notes:test': [{ protocol: 'tcp', host: 'orbis.example-tailnet.ts.net', port: 8123 }] },
    });
  } finally {
    vi.useRealTimers();
  }
  expect(await proxyFile()).toBeNull();
});

it('gives every app a port on the name of the server until Tailscale can give out more names', async () => {
  const doors: { asked?: object[] } = {};
  await startHost({ ...status, appNames: false }, doors);
  const apps = [
    installed('photos', 'running', true, { port: 8123 }),
    installed('notes', 'running', false, { port: 8124 }),
    installed('closed'),
    installed('headless'),
    installed('stopped', 'stopped'),
  ];
  const elsewhere = { NetworkSettings: { Networks: { own: {} } } };
  const access = service(
    apps,
    { 'photos:test': { https: true, url_suffix: '/library' }, 'headless:test': { no_gui: true } },
    [
      container('photos', [web(8123, 443)]),
      container('notes', [web(8124)], elsewhere),
      container('closed', [{ PrivatePort: 3000, Type: 'tcp' }], elsewhere),
      container('headless', [web(25565)]),
    ],
    { 'closed:test': { internal_port: 3000 } },
  );
  const at = (port: number, path = '/') => `${dashboardOrigin}:${port}${path}`;
  const host = 'orbis.example-tailnet.ts.net';
  await expect(access.launches(dashboardOrigin)).resolves.toEqual({
    version: 1,
    apps: {
      'photos:test': ready(at(21000, '/library')),
      'notes:test': ready(at(21001)),
      'closed:test': ready(at(21002)),
      'headless:test': unavailable('no-web-interface'),
      'stopped:test': unavailable('app-stopped'),
    },
    tcpEndpoints: { 'headless:test': [{ protocol: 'tcp', host, port: 25565 }] },
  });
  expect(doors.asked).toEqual([
    { id: 'photos:test', container: 'photos', port: 443, published: 8123, secure: true, signIn: true },
    { id: 'notes:test', container: 'notes', port: 80, published: 8124, secure: false, signIn: false },
    { id: 'closed:test', container: 'closed', port: 3000, secure: false, signIn: true },
  ]);
  expect(await proxyFile()).toBeNull();
  const route = (port: number) => access.privateAppRoute(`${dashboardOrigin}:${port}`);
  await expect(route(21001)).resolves.toMatchObject({ urn: 'notes:test', requiresSignIn: false });
  await expect(route(21002)).resolves.toMatchObject({ urn: 'closed:test', requiresSignIn: true });
  await expect(route(21003)).resolves.toBeNull();
});

it('keeps independent app ports available when the proxy fails dashboard TLS verification', async () => {
  const reply = {
    ...status,
    dashboard: 'unavailable',
    dashboardUrl: null,
    appBaseUrl: dashboardUrl,
    nativeNode: { hostname: new URL(dashboardUrl).hostname },
  };
  await startHost(reply, {});
  const apps = [installed('notes', 'running', false, { port: 8123 }), installed('photos', 'running', true, { port: 8124 })];
  const access = service(apps, {}, [container('notes', [web(8123)]), container('photos', [web(8124)])]);
  const result = await access.status(undefined);
  expect(result).toMatchObject({ dashboard: 'unavailable', dashboardUrl: null, appPortsOnly: true });
  expect(result).not.toHaveProperty('appBaseUrl');
  await expect(access.isVerifiedDashboardOrigin(dashboardOrigin)).resolves.toBe(false);
  expect((await access.launches()).apps).toEqual({
    'notes:test': ready(`${dashboardOrigin}:21000/`),
    'photos:test': unavailable('offline'),
  });
  await expect(access.privateAppRoute(`${dashboardOrigin}:21000`)).resolves.toMatchObject({ requiresSignIn: false });
  await expect(access.privateAppRoute(`${dashboardOrigin}:21001`)).resolves.toBeNull();
  reply.appBaseUrl = 'https://other.example-tailnet.ts.net/';
  expect((await service(apps).launches()).apps['notes:test']).toEqual(unavailable('not-configured'));
});

it('keeps the names while Tailscale is away', async () => {
  const reply = { ...status };
  await startHost(reply);
  const access = service([installed('notes', 'running', false, { port: 8123 })], {}, [container('notes', [web(8123)])]);
  await access.launches();
  Object.assign(reply, { state: 'unavailable', nativeInstalled: true });
  const later = service([installed('notes')]);
  later.onModuleInit();
  await expect(later.launches()).resolves.toEqual({ version: 1, apps: { 'notes:test': unavailable('offline') } });
  later.onModuleDestroy();
  expect(await proxyFile()).not.toBeNull();
});

it('gives two apps with one name different addresses that stay the same', () => {
  const app = (id: number, appStoreSlug: string) => ({ ...installed('notes'), id, appStoreSlug });
  expect([...appNames([app(9, 'other'), app(4, 'test')])]).toEqual([
    [4, 'notes'],
    [9, 'notes-other'],
  ]);
});

it('requires an authenticated request before returning any platform access information', () => {
  expect(Reflect.getMetadata(GUARDS_METADATA, PlatformAccessController)).toEqual([AuthGuard]);
});

it('reports a detected native installation during a daemon outage without offering its old Dashboard address', async () => {
  await startHost({ ...status, state: 'unavailable', nativeInstalled: true });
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
  await startHost({
    ...status,
    dashboard: 'not-configured',
    nativeNode: {
      hostname: 'orbis.example-tailnet.ts.net',
      version: '1.94.1-tfixture',
      addresses: ['100.64.8.10', 'fd7a:115c:a1e0::9', '100.64.8.10', '100.128.8.10', '192.168.8.10', '100.64.999.9'],
      token: 'fixture-private-field',
    },
  });
  const access = service();
  const view = await access.status('http://192.168.50.2');
  expect(view).toMatchObject({ mode: 'lan', dashboard: 'not-configured', dashboardUrl: null });
  expect(view.nativeNode).toEqual({
    hostname: 'orbis.example-tailnet.ts.net',
    version: '1.94.1-tfixture',
    addresses: ['100.64.8.10', 'fd7a:115c:a1e0::9'],
  });
});

it('reports the current client mode per origin and shares one bounded Host status read', async () => {
  const calls = await startHost(status);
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
  const { appNames: _, ...connected } = status;
  const beforeHttps = { ...connected, dashboard: 'unavailable', dashboardSetup: 'enable-https' };
  await startHost(beforeHttps);
  await expect(service().status('http://192.168.1.10:8080')).resolves.toEqual({
    ...beforeHttps,
    dashboardUrl: null,
    mode: 'lan',
  });
});

it('knows which app a private name belongs to and whether it needs a sign-in', async () => {
  await startHost(status);
  const app = installed('photos', 'running', true, { port: 8123 });
  const access = service([app, installed('stopped', 'stopped')], {}, [container('photos', [web(8123)])]);
  const origin = 'https://photos.orbis.example-tailnet.ts.net';
  const route = { appOrigin: origin, dashboardOrigin, urn: 'photos:test', requiresSignIn: true };
  await expect(access.privateAppRoute(origin)).resolves.toEqual(route);
  app.enableAuth = false;
  await expect(access.privateAppRoute(origin)).resolves.toEqual({ ...route, requiresSignIn: false });
  for (const other of [
    `${origin}:8443`,
    origin.replace('https', 'http'),
    origin.replace('photos', 'stopped'),
    origin.replace('photos', 'unknown'),
    dashboardOrigin,
  ])
    await expect(access.privateAppRoute(other)).resolves.toBeNull();
});

it('lists the containers that run without Orbis like the list of Docker apps does', async () => {
  const url = `${dashboardOrigin}:21007`;
  await startHost(status, undefined, [
    { name: 'wiki-web-1', port: 8090, url },
    { name: 'gone', port: 8091, url: `${dashboardOrigin}:21008` },
    { name: 'wiki-web-1', port: 8092, url: 'https://elsewhere.example-tailnet.ts.net:21009' },
  ]);
  const labels = {
    'com.docker.compose.project': 'wiki',
    'com.docker.compose.service': 'web',
    'com.docker.compose.project.working_dir': '/srv/wiki',
    'com.docker.compose.project.config_files': '/srv/wiki/compose.yml',
  };
  const access = service([], {}, [{ ...container('wiki-web-1', [web(8090)]), Id: 'a'.repeat(64), Labels: labels }]);
  const id = dockerAppHash(['daemon', ['compose', 'wiki', '/srv/wiki', '/srv/wiki/compose.yml']]);
  expect((await access.launches(dashboardOrigin)).apps).toEqual({ [`docker:${id}:8090`]: ready(`${url}/`) });
});
