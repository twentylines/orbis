import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { createServer as tlsServer } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createAppUrn } from '@/common/helpers/app-helpers';
import type { ConfigurationService } from '@/core/config/configuration.service';
import { createMockApp } from '@/tests/helpers/app-mocks';
import { fromPartial } from '@total-typescript/shoehorn';
import testRequest from 'supertest';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { mock } from 'vitest-mock-extended';
import { AppFrames, carryDocument, frameHeaders } from './app-frames';
import type { AppsRepository } from './apps.repository';

const urn = createAppUrn('notes', 'store');
const target = new URL('https://notes.home.lan:8443/start?lang=en');
const parent = new URL('https://home.lan:8443');
const config = mock<ConfigurationService>();
const repository = mock<AppsRepository>();
const app = createMockApp({ status: 'running', localSubdomain: 'notes', exposedLocal: true });
let folder: string;
let frames: AppFrames;

beforeEach(async () => {
  folder = await mkdtemp(join(tmpdir(), 'orbis-app-frames-'));
  await mkdir(join(folder, 'traefik/dynamic'), { recursive: true });
  config.getConfig.mockReturnValue(
    fromPartial({
      directories: { dataDir: folder },
      userSettings: { domain: 'office.example.org', localDomain: 'home.lan', sslPort: 8443, internalIp: '10.0.0.2', port: 8080 },
    }),
  );
  repository.getAppByUrn.mockResolvedValue(app);
  frames = new AppFrames(config, repository);
});
afterEach(() => rm(folder, { recursive: true, force: true }));

it.each(['DENY', 'SAMEORIGIN'])('replaces %s with the dashboard only', (option) => {
  const headers = frameHeaders({ 'x-frame-options': option, 'content-security-policy': "script-src 'self'" }, [parent.origin]);
  expect(headers['x-frame-options']).toBeUndefined();
  expect(headers['content-security-policy']).toBe("script-src 'self', frame-ancestors https://home.lan:8443");
});

it('installs no route for a hidden app, external target, unrelated parent, or malformed name', async () => {
  expect(await frames.prepare(urn, { ...app, exposedLocal: false }, target, parent)).toBeUndefined();
  expect(await frames.prepare(urn, app, new URL('https://other.test/'), parent)).toBeUndefined();
  expect(await frames.prepare(urn, app, target, new URL('https://home.lan'))).toBeUndefined();
  expect(await frames.prepare(urn, { ...app, localSubdomain: 'notes.bad' }, target, parent)).toBeUndefined();
  await expect(readFile(join(folder, 'traefik/dynamic/orbis-app-frames.yml'))).rejects.toThrow('ENOENT');
});

it('retires frame routes from a previous dashboard before serving app windows again', async () => {
  const file = join(folder, 'traefik/dynamic/orbis-app-frames.yml');
  const previous = await frames.prepare(urn, app, target, parent);
  const restarted = new AppFrames(config, repository);
  await restarted.reset();
  await expect(readFile(file)).rejects.toThrow('ENOENT');
  const probe = await restarted.prepare(urn, app, target, parent);
  const routes = await readFile(file, 'utf8');
  expect(routes).toContain(probe);
  expect(routes).not.toContain(previous);
});

it('only accepts marked frame documents for the existing host while the app remains exposed', async () => {
  const probe = await frames.prepare(urn, app, target, parent);
  const routes = JSON.parse(await readFile(join(folder, 'traefik/dynamic/orbis-app-frames.yml'), 'utf8')).http;
  const router = routes.routers['orbis-app-frames'];
  expect(router.rule).toContain('Host(`notes.home.lan`)');
  expect(router.rule).toContain(probe);
  expect(routes.services[router.service].loadBalancer.servers).toEqual([{ url: 'http://runtipi:3000' }]);
  const marker = routes.middlewares['orbis-app-frames'].headers.customRequestHeaders;
  const server = createServer((req, res) => void frames.handle(req, res, () => res.end('original')));
  const load = (host = target.host) => testRequest(server).get('/').set('Host', host);
  await load().expect(200, 'original');
  await load().set(marker).expect(403);
  await load('other.home.lan:8443').set(marker).set('Sec-Fetch-Dest', 'iframe').expect(403);
  await load().set('X-Orbis-Frame', 'fake').set('Sec-Fetch-Dest', 'iframe').expect(403);
  await load().set('X-Orbis-Frame-Return', '1').expect(421);
  repository.getAppByUrn.mockResolvedValue({ ...app, exposedLocal: false });
  await load().set(marker).set('Sec-Fetch-Dest', 'iframe').expect(404);
});

function listen(server: Server) {
  return new Promise<number>((resolve) =>
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (address && typeof address === 'object') resolve(address.port);
    }),
  );
}

it('keeps app credentials, redirects, report-only and body intact through a TLS router', async () => {
  const cert = join(folder, 'cert');
  const key = join(folder, 'key');
  execFileSync(
    'openssl',
    [
      'req',
      '-x509',
      '-nodes',
      '-newkey',
      'ec',
      '-pkeyopt',
      'ec_paramgen_curve:prime256v1',
      '-subj',
      '/CN=notes.home.lan',
      '-days',
      '1',
      '-out',
      cert,
      '-keyout',
      key,
    ],
    { stdio: 'ignore' },
  );
  const ca = await readFile(cert);
  const received: unknown[] = [];
  const body = "<script>top.location='/'</script>";
  const upstream = tlsServer({ cert: ca, key: await readFile(key) }, async (req, res) => {
    let upload = '';
    for await (const part of req) upload += part;
    received.push({ path: req.url, headers: req.headers, upload });
    res.writeHead(302, {
      Location: target.href,
      'Set-Cookie': ['token=ok; HttpOnly; Secure; SameSite=Strict', 'theme=dark; Path=/'],
      'X-Frame-Options': 'DENY',
      'Content-Security-Policy': ["frame-ancestors 'none'; script-src 'self', FRAME-ANCESTORS *", 'img-src https:;frame-ancestors'],
      'Content-Security-Policy-Report-Only': "frame-ancestors 'none'",
      'Permissions-Policy': 'camera=()',
    });
    res.end(body);
  });
  const proxy = { hostname: '127.0.0.1', port: await listen(upstream), ca };
  try {
    const server = createServer((req, res) => carryDocument(req, res, { urn, target, parents: [parent.origin] }, proxy, req.method === 'HEAD'));
    const result = await testRequest(server)
      .post('/login?next=%2F')
      .set('Origin', target.origin)
      .set('Referer', target.href)
      .set('Cookie', 'token=mine')
      .set('Sec-Fetch-Dest', 'iframe')
      .set('X-Orbis-Frame', 'private')
      .send('file=data')
      .expect(302);
    expect(received[0]).toMatchObject({
      path: '/login?next=%2F',
      headers: { host: target.host, origin: target.origin, referer: target.href, cookie: 'token=mine' },
      upload: 'file=data',
    });
    expect(JSON.stringify(received)).not.toContain('private');
    const rule = `frame-ancestors ${parent.origin}`;
    expect(result.headers['content-security-policy']).toBe(`${rule}; script-src 'self', ${rule}, img-src https:;${rule}`);
    expect(result.headers['content-security-policy-report-only']).toBe("frame-ancestors 'none'");
    expect(result.headers['permissions-policy']).toBe('camera=()');
    expect(result.headers['set-cookie']).toEqual(['token=ok; HttpOnly; Secure; SameSite=Strict', 'theme=dark; Path=/']);
    expect(result.headers.location).toBe(target.href);
    expect(result.text).toBe(body);
    const probe = await testRequest(server).head('/probe').set('Origin', parent.origin).expect(204);
    expect(probe.headers['x-orbis-window']).toBe('ready');
    expect(probe.headers['set-cookie']).toBeUndefined();
    expect(received[1]).toMatchObject({ path: '/start?lang=en' });
  } finally {
    upstream.close();
  }
});

it('requires an enabled matching subdomain for a managed public entrance', async () => {
  const url = new URL('https://photos.office.example.org:8443/');
  const dashboard = new URL('https://office.example.org:8443');
  const shared = { ...app, exposed: true, domain: url.hostname };
  expect(await frames.prepare(urn, shared, url, parent)).toBeUndefined();
  expect(await frames.prepare(urn, { ...shared, exposed: false }, url, dashboard)).toBeUndefined();
  expect(await frames.prepare(urn, { ...shared, domain: 'news.example.org' }, new URL('https://news.example.org:8443/'), dashboard)).toBeUndefined();
  expect(await frames.prepare(urn, shared, url, dashboard)).toContain('/.well-known/orbis-frame-');
});
