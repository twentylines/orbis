import { afterEach, expect, test } from 'bun:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import {
  createMaintenanceServer,
  maintenanceState,
  permittedDuringMaintenance,
  readRootCoreProgress,
  coreProgressSocketIdentity,
  validateCoreUpdateProgress,
  sentinelCaptureRoute,
  validateSentinelCapture,
  readSentinelCapture,
} from './orbis-host-maintenance-responder.mjs';

const cleanups: (() => Promise<void>)[] = [];
const progress = {
  version: 1,
  job: { id: '11111111-1111-4111-8111-111111111111', state: 'running', targetTag: 'v0.2.0-beta.3', phase: 'verifying' },
};
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

test('root active state wins; unavailable authority remains checking', async () => {
  expect(await maintenanceState(async (route: string) => (route.includes('retained') ? 'restoring' : 'updating'))).toEqual({ state: 'restoring' });
  expect(await maintenanceState(async (route: string) => (route.includes('retained') ? 'idle' : 'downgrading'))).toEqual({ state: 'downgrading' });
  expect(
    await maintenanceState(async () => {
      throw new Error('private fixture');
    }),
  ).toEqual({ state: 'checking' });
});

test('the private route probe authenticates the bound responder without granting controls', async () => {
  const binding = [progress.job.id, progress.job.targetTag, 'a'.repeat(64)].join(':');
  const challenge = 'b'.repeat(64);
  const server = createMaintenanceServer({ coreProgressBinding: binding, privateProbe: challenge });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  cleanups.push(
    () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  );
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('No fixture port');
  const origin = `http://127.0.0.1:${address.port}`;
  const probe = `${origin}/_orbis/private-update-readiness`;
  const headers = { 'X-Orbis-Private-Update-Probe': challenge };
  expect((await fetch(probe, { method: 'HEAD' })).status).toBe(404);
  expect((await fetch(probe, { method: 'HEAD', headers: { 'X-Orbis-Private-Update-Probe': 'c'.repeat(64) } })).status).toBe(404);
  expect((await fetch(probe, { method: 'POST', headers })).status).toBe(404);
  expect((await fetch(`${probe}?state=draining`, { method: 'HEAD', headers })).status).toBe(404);
  const ready = await fetch(probe, { method: 'HEAD', headers });
  expect(ready.status).toBe(204);
  expect(ready.headers.get('Cache-Control')).toBe('no-store');
  expect((await fetch(`${origin}/_orbis/responder-readiness?state=draining`, { method: 'POST' })).status).toBe(204);
  expect((await fetch(probe, { method: 'HEAD', headers })).status).toBe(503);
});

test('only authentication, recovery, health and sanitized status bypass active maintenance', () => {
  for (const [method, pathname] of [
    ['GET', '/api/user-context'],
    ['GET', '/api/host-updates/versions'],
    ['GET', '/api/system/sentinel'],
    ['GET', '/api/system/sentinel/update-progress'],
    ['POST', '/api/auth/login'],
    ['GET', '/api/system/build'],
    ['POST', '/api/host-updates/recover'],
    ['POST', '/api/system-backups/restores/11111111-1111-4111-8111-111111111111/recover'],
    ['POST', '/api/system-backups/time-machine/points/11111111-1111-4111-8111-111111111111/recover'],
  ]) {
    expect(permittedDuringMaintenance(method, pathname)).toBeTrue();
  }
  for (const [method, pathname] of [
    ['POST', '/api/auth/register'],
    ['POST', '/api/host-updates/versions/plan'],
    ['POST', '/api/host-updates/versions/apply'],
    ['POST', '/api/apps/start'],
    ['GET', '/api/app-context'],
    ['DELETE', '/api/host-updates/recover'],
  ]) {
    expect(permittedDuringMaintenance(method, pathname)).toBeFalse();
  }
});

test('actual HTTP serves SPA on direct navigation, locks API, and follows authoritative terminal', async () => {
  const directory = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'orbis-maintenance-test-')));
  cleanups.push(() => fs.rm(directory, { recursive: true, force: true }));
  await fs.writeFile(path.join(directory, 'index.html'), '<!doctype html><title>Fixture restore UI</title>');
  await fs.mkdir(path.join(directory, 'recovery'));
  await fs.writeFile(path.join(directory, 'recovery/index.html'), '<title>Orbis Sentinel</title>');
  await fs.mkdir(path.join(directory, 'assets'));
  await fs.writeFile(path.join(directory, 'assets/app.js'), 'fixture();');
  await fs.symlink(path.join(directory, 'index.html'), path.join(directory, 'linked.html'));
  let state = 'restoring';
  let proxied = 0;
  const server = createMaintenanceServer({
    assets: directory,
    readState: async () => ({ state }),
    proxy: (_request: unknown, response: { writeHead: (status: number) => void; end: (body: string) => void }) => {
      proxied++;
      response.writeHead(201);
      response.end('fixture authenticated upstream');
    },
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  cleanups.push(() => new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve()))));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('fixture port unavailable');
  const base = `http://127.0.0.1:${address.port}`;
  const direct = await fetch(`${base}/dashboard/settings`, { headers: { accept: 'text/html' } });
  expect(direct.status).toBe(200);
  expect(await (await fetch(`${base}/recovery/`, { headers: { accept: 'text/html' } })).text()).toContain('Orbis Sentinel');
  expect(await direct.text()).toContain('Fixture restore UI');
  expect(await (await fetch(`${base}/api/system/operation-status`)).json()).toEqual({ state: 'restoring' });
  expect((await fetch(`${base}/api/apps/start`, { method: 'POST' })).status).toBe(503);
  expect(proxied).toBe(0);
  expect((await fetch(`${base}/api/auth/login`, { method: 'POST' })).status).toBe(201);
  expect(await (await fetch(`${base}/api/health`)).json()).toEqual({ status: 'ok', maintenance: true });
  expect((await fetch(`${base}/linked.html`)).status).toBe(503);
  state = 'checking';
  expect((await fetch(`${base}/api/app-context`)).status).toBe(503);
  state = 'idle';
  expect((await fetch(`${base}/api/app-context`)).status).toBe(201);
  expect((await fetch(`${base}/api/health`)).status).toBe(201);
});

test('Sentinel capture paths are read-only, exact and available before Main state', async () => {
  const point = '11111111-1111-4111-8111-111111111111';
  const page = `/sentinel/captures/${point}`;
  const progress = `/sentinel/api/v1/captures/${point}/progress`;
  expect(sentinelCaptureRoute(page)).toBe('text/html; charset=utf-8');
  expect(sentinelCaptureRoute(progress)).toBe('application/json');
  for (const route of [
    `${page}?x=1`,
    `${page}\n`,
    `${page}/`,
    page.replace(point, `../${point}`),
    '/sentinel/api/v1/telemetry',
    '/sentinel/capture-assets/other.js',
  ])
    expect(sentinelCaptureRoute(route)).toBeNull();
  let calls = 0;
  const server = createMaintenanceServer({
    readState: async () => {
      throw Error('Main is unavailable');
    },
    readSentinel: async (route: string) => {
      calls++;
      expect(route).toBe(page);
      return { body: Buffer.from('<!doctype html><title>Sentinel fixture</title>'), contentType: 'text/html; charset=utf-8' };
    },
    proxy: () => {
      throw Error('Must not forward to Main');
    },
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  cleanups.push(
    () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  );
  const address = server.address();
  if (!address || typeof address === 'string') throw Error('No fixture port');
  const base = `http://127.0.0.1:${address.port}`;
  const response = await fetch(base + page);
  expect(response.status).toBe(200);
  expect(await response.text()).toContain('Sentinel fixture');
  expect(response.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
  expect((await fetch(base + page, { method: 'POST' })).status).toBe(404);
  expect((await fetch(`${base}${page}?x=1`)).status).toBe(404);
  expect(calls).toBe(1);
});

test('Sentinel public progress rejects private fields, stale success and false completion', () => {
  const point = '11111111-1111-4111-8111-111111111111';
  const progress = { version: 1, id: point, state: 'complete', phase: 'complete', completedBytes: 0, totalBytes: null, restartVerified: true };
  const envelope = { schema: 'orbis-sentinel.capture-progress.v1', id: point, available: true, progress, ageMs: 0, sourceState: 'ready' };
  expect(validateSentinelCapture(envelope, point)).toEqual(envelope);
  for (const value of [
    { ...envelope, private: 'fixture' },
    { ...envelope, ageMs: 5001 },
    { ...envelope, sourceState: 'stale' },
    { ...envelope, progress: { ...progress, restartVerified: false } },
    { ...envelope, progress: { ...progress, totalBytes: false } },
    { ...envelope, progress: { ...progress, currentPath: 'fixture' } },
  ])
    expect(() => validateSentinelCapture(value, point)).toThrow();
  expect(validateSentinelCapture({ ...envelope, available: false, progress: null }, point).available).toBeFalse();
});

test('Sentinel Unix bridge validates content type, size, deadline and socket replacement', async () => {
  const directory = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'sentinel-bridge-')));
  const before = process.cwd();
  process.chdir(directory);
  cleanups.push(async () => {
    process.chdir(before);
    await fs.rm(directory, { recursive: true, force: true });
  });
  let mode = 'valid';
  const point = '11111111-1111-4111-8111-111111111111';
  const route = `/sentinel/api/v1/captures/${point}/progress`;
  const envelope = {
    schema: 'orbis-sentinel.capture-progress.v1',
    id: point,
    available: false,
    progress: null,
    ageMs: null,
    sourceState: 'starting',
  };
  const server = http.createServer((request, response) => {
    expect(request.method).toBe('GET');
    expect(request.url).toBe(route);
    response.setHeader('content-type', mode === 'wrong-type' ? 'text/html' : 'application/json');
    if (mode === 'trickle') {
      const timer = setInterval(() => response.write(' '), 5);
      response.on('close', () => clearInterval(timer));
      return;
    }
    response.end(mode === 'oversize' ? 'x'.repeat(65537) : JSON.stringify(mode === 'private' ? { ...envelope, private: 'fixture' } : envelope));
  });
  await new Promise<void>((resolve) => server.listen('s', resolve));
  cleanups.push(
    () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  );
  const options = { socket: 's', identity: async () => 'fixture-seal' };
  expect(JSON.parse((await readSentinelCapture(route, options)).body.toString())).toEqual(envelope);
  let reads = 0;
  await expect(readSentinelCapture(route, { ...options, identity: async () => String(reads++) })).rejects.toThrow();
  for (mode of ['wrong-type', 'oversize', 'private', 'trickle'])
    await expect(readSentinelCapture(route, { ...options, deadlineMs: 40 })).rejects.toThrow();
});

test('progress remains readable while Orbis is unavailable and never forwards actions or exposes private fields', async () => {
  let value: unknown = progress;
  let forwarded = 0;
  const server = createMaintenanceServer({
    readState: async () => {
      throw new Error('Orbis is down');
    },
    readProgress: async () => value,
    proxy: () => {
      forwarded++;
    },
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  cleanups.push(
    () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  );
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('No fixture port');
  const url = `http://127.0.0.1:${address.port}/api/system/core-update-progress`;
  const response = await fetch(url);
  expect(response.status).toBe(200);
  expect(response.headers.get('cache-control')).toBe('no-store');
  expect(await response.json()).toEqual(progress);
  expect((await fetch(url, { method: 'POST' })).status).toBe(405);
  for (const invalid of [
    { ...progress, private: 'PRIVATE_FIXTURE' },
    { ...progress, job: { ...progress.job, message: 'PRIVATE_FIXTURE' } },
    { ...progress, job: { ...progress.job, phase: 'staged' } },
    { ...progress, job: { ...progress.job, state: 'healthy' } },
  ]) {
    value = invalid;
    const rejected = await fetch(url);
    expect(rejected.status).toBe(503);
    expect(await rejected.text()).not.toContain('PRIVATE_FIXTURE');
  }
  expect(forwarded).toBe(0);
  expect(() => validateCoreUpdateProgress({ ...progress, job: { ...progress.job, download: { secret: 'PRIVATE_FIXTURE' } } })).toThrow();
  const download = {
    schema: 'orbis.download-progress.v1',
    phase: 'downloading',
    currentBytes: 5,
    totalBytes: 10,
    totalKnown: true,
    alreadyCached: false,
    layersComplete: 0,
    layersTotal: 1,
    updatedAt: 1700000000,
  };
  expect(validateCoreUpdateProgress({ ...progress, job: { ...progress.job, download } }).job.download).toEqual(download);
  expect(validateCoreUpdateProgress({ ...progress, job: { ...progress.job, state: 'complete', phase: null } }).job.phase).toBeNull();
  for (const invalid of [
    { ...download, currentBytes: 11 },
    { ...download, updatedAt: Number.POSITIVE_INFINITY },
    { ...download, private: 'PRIVATE_FIXTURE' },
  ])
    expect(() => validateCoreUpdateProgress({ ...progress, job: { ...progress.job, download: invalid } })).toThrow();
});

test('progress socket transport enforces a body cap, absolute deadline and stable socket seal', async () => {
  const directory = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'orbis-progress-socket-')));
  cleanups.push(() => fs.rm(directory, { recursive: true, force: true }));
  const socket = path.join(directory, 'host.sock');
  let mode = 'valid';
  const routes: (string | undefined)[] = [];
  const server = http.createServer((request, response) => {
    expect(request.method).toBe('GET');
    routes.push(request.url);
    if (request.url === '/v2/core-operation/progress' && mode === 'legacy') {
      response.writeHead(404).end();
      return;
    }
    if (request.url === '/v2/core-operation/progress' && mode === 'old-worker') {
      response.writeHead(400).end('{"error":"Unavailable"}');
      return;
    }
    if (request.url === '/v2/core-operation/progress' && mode === 'unavailable') {
      response.writeHead(503).end();
      return;
    }
    if (mode === 'oversized') {
      response.end(' '.repeat(16385));
      return;
    }
    if (mode === 'trickle') {
      response.writeHead(200);
      const timer = setInterval(() => response.write(' '), 5);
      response.on('close', () => clearInterval(timer));
      return;
    }
    response.end(JSON.stringify(progress));
  });
  await new Promise<void>((resolve) => server.listen(socket, resolve));
  await fs.chmod(socket, 0o600);
  cleanups.push(
    () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  );
  const identity = async () => 'fixture-protected-socket';
  await fs.chmod(socket, 0o644);
  await expect(coreProgressSocketIdentity(socket)).rejects.toThrow();
  await fs.chmod(socket, 0o600);
  expect(await readRootCoreProgress({ socket, identity })).toEqual(progress);
  expect(routes.splice(0)).toEqual(['/v2/core-operation/progress']);
  mode = 'legacy';
  expect(await readRootCoreProgress({ socket, identity })).toEqual(progress);
  expect(routes.splice(0)).toEqual(['/v2/core-operation/progress', '/v1/core-operation/progress']);
  mode = 'old-worker';
  await expect(readRootCoreProgress({ socket, identity })).rejects.toThrow();
  expect(routes.splice(0)).toEqual(['/v2/core-operation/progress']);
  expect(await readRootCoreProgress({ socket, identity, legacyObserver: true })).toEqual(progress);
  expect(routes.splice(0)).toEqual(['/v2/core-operation/progress', '/v1/core-operation/progress']);
  mode = 'unavailable';
  await expect(readRootCoreProgress({ socket, identity, legacyObserver: true })).rejects.toThrow();
  expect(routes.splice(0)).toEqual(['/v2/core-operation/progress']);
  mode = 'valid';
  let reads = 0;
  await expect(readRootCoreProgress({ socket, identity: async () => String(reads++) })).rejects.toThrow();
  mode = 'oversized';
  await expect(readRootCoreProgress({ socket, identity })).rejects.toThrow();
  mode = 'trickle';
  const started = Date.now();
  await expect(readRootCoreProgress({ socket, identity, deadlineMs: 40 })).rejects.toThrow();
  expect(Date.now() - started).toBeLessThan(1000);
});

test('bound maintenance progress follows the same worker during Host downtime', async () => {
  const endpoint = 'f'.repeat(64);
  const binding = [progress.job.id, progress.job.targetTag, endpoint].join(':');
  const directory = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'ow-')));
  cleanups.push(() => fs.rm(directory, { recursive: true, force: true }));
  const socket = path.join(directory, 'p.sock');
  let worker = progress;
  const unix = http.createServer((request, response) => {
    expect(request.method).toBe('GET');
    expect(request.url).toBe('/v2/core-operation/progress');
    response.end(JSON.stringify(worker));
  });
  await new Promise<void>((resolve) => unix.listen(socket, resolve));
  cleanups.push(() => new Promise<void>((resolve) => unix.close(() => resolve())));
  let host: typeof progress | null = null;
  let seal = 0;
  let replaced = false;
  let workerReads = 0;
  const server = createMaintenanceServer({
    coreProgressBinding: binding,
    readProgress: async () => {
      if (!host) throw new Error('Host is unavailable');
      return host;
    },
    readWorkerProgress: async (options) => {
      workerReads++;
      expect(options.socket).toBe(`/run/orbis/upgrade-progress/${endpoint}.sock`);
      return readRootCoreProgress({
        ...options,
        socket,
        identity: async () => String(replaced ? seal++ : seal),
      });
    },
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  cleanups.push(
    () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  );
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('No fixture port');
  const url = `http://127.0.0.1:${address.port}/api/system/core-update-progress`;
  const active = await fetch(url);
  expect(active.status).toBe(200);
  expect(await active.json()).toEqual(progress);
  for (const change of [{ id: '22222222-2222-4222-8222-222222222222' }, { targetTag: 'v0.2.0' }, { state: 'complete' }]) {
    worker = { ...progress, job: { ...progress.job, ...change } };
    expect((await fetch(url)).status).toBe(503);
  }
  worker = progress;
  replaced = true;
  expect((await fetch(url)).status).toBe(503);
  expect(workerReads).toBe(5);
  host = { ...progress, job: { ...progress.job, state: 'complete' } };
  expect(await (await fetch(url)).json()).toEqual(host);
  expect(workerReads).toBe(5);
  expect(() => createMaintenanceServer({ coreProgressBinding: `${binding}\n` })).toThrow();
});

test('a bound update serves the independent recovery bundle even if Host and the dashboard go offline', async () => {
  const directory = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'orbis-bound-recovery-')));
  cleanups.push(() => fs.rm(directory, { recursive: true, force: true }));
  await fs.mkdir(path.join(directory, 'recovery'));
  const bundle = ['index.html', 'index-a_1.js', 'index-b.css', 'source-sans-3.woff2'];
  for (const file of bundle) await fs.writeFile(path.join(directory, 'recovery', file), file);
  let reads = 0;
  const access = {
    version: 1,
    state: 'configured',
    unitState: 'active',
    enrollment: 'activated',
    portalUrl: 'https://127.0.0.1:8443/sentinel/recovery/',
  };
  const server = createMaintenanceServer({
    readPortal: async () => access,
    assets: directory,
    coreProgressBinding: [progress.job.id, progress.job.targetTag, 'a'.repeat(64)].join(':'),
    readState: async () => {
      reads++;
      throw Error('offline');
    },
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  cleanups.push(
    () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  );
  const address = server.address();
  if (!address || typeof address === 'string') throw Error();
  const origin = `http://127.0.0.1:${address.port}`;
  const headers = { accept: 'text/html' };
  for (const route of ['/recovery', '/recovery/?from=update', ...bundle.map((file) => `/recovery/${file}`)]) {
    const response = await fetch(origin + route, { headers });
    expect(response.headers.get('x-orbis-update')).toBeNull();
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.text()).toBe(bundle.find((file) => route.endsWith(file)) ?? 'index.html');
  }
  const portal = () => fetch(`${origin}/_orbis/sentinel-portal`).then((r) => r.json());
  expect(await portal()).toEqual({ url: access.portalUrl });
  access.enrollment = 'pending';
  expect(await portal()).toEqual({ url: null });
  access.enrollment = 'activated';
  access.portalUrl = 'https://unrelated.test/sentinel/recovery/';
  expect(await portal()).toEqual({ url: null });
  expect(reads).toBe(0);
  expect((await fetch(`${origin}/updates`, { headers })).headers.get('x-orbis-update')).toBe('1');
  expect((await fetch(`${origin}/api/host-updates/versions/apply`, { method: 'POST' })).status).toBe(503);
});
