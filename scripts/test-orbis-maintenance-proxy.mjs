import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { afterEach, test } from 'node:test';
import http from 'node:http';
import { runInNewContext } from 'node:vm';
import {
  validateCoreUpdateProgress,
  permittedDuringMaintenance,
  createSuspensionServer,
  createMaintenanceServer,
  proxyToOrbis,
} from './orbis-host-maintenance-responder.mjs';

test('diagnostics admit only public stop codes on terminal failures', () => {
  const job = {
    id: 'bf3483e2-abd5-4ef4-b9fd-3572d895ba09',
    targetTag: 'v0.9.14-rc.3',
    state: 'interrupted',
    phase: 'restarting',
    issue: 'mount-table-changed',
  };
  assert.equal(validateCoreUpdateProgress({ version: 1, job }).job.issue, job.issue);
  for (const issue of ['private path', 'constructor', { message: 'private' }]) {
    const safe = validateCoreUpdateProgress({ version: 1, job: { ...job, issue } });
    assert.equal(safe.job.state, 'interrupted');
    assert.equal(Object.hasOwn(safe.job, 'issue'), false);
  }
  for (const patch of [{ state: 'running' }, { message: 'private' }]) {
    assert.throws(() => validateCoreUpdateProgress({ version: 1, job: { ...job, ...patch } }));
  }
});

const servers = [];
afterEach(async () => {
  for (const server of servers.splice(0).reverse()) {
    if (!server.listening) continue;
    await new Promise((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
      server.closeAllConnections();
    });
  }
});

async function listen(server) {
  servers.push(server);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return server.address().port;
}

async function forwardingServer(upstreamPort) {
  return listen(
    createMaintenanceServer({
      readState: async () => ({ state: 'idle' }),
      proxy: (request, response) => proxyToOrbis(request, response, { hostname: '127.0.0.1', port: upstreamPort, timeoutMs: 100 }),
    }),
  );
}

test('a draining responder remains available for the bound update', async () => {
  const id = '11111111-1111-4111-8111-111111111111';
  const tag = 'v0.9.2-beta.19';
  const progress = { version: 1, job: { id, targetTag: tag, state: 'running', phase: 'verifying' } };
  const gateway = await listen(
    createMaintenanceServer({
      coreProgressBinding: `${id}:${tag}:${'a'.repeat(64)}`,
      readProgress: async () => progress,
    }),
  );
  const base = `http://127.0.0.1:${gateway}`;
  const readiness = `${base}/_orbis/responder-readiness`;
  assert.equal((await fetch(readiness)).status, 204);
  assert.equal((await fetch(`${readiness}?state=draining`, { method: 'POST' })).status, 204);
  assert.equal((await fetch(readiness)).status, 503);
  const response = await fetch(`${base}/api/system/core-update-progress`);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), progress);
  assert.equal((await fetch(`${readiness}?state=ready`, { method: 'POST' })).status, 204);
  assert.equal((await fetch(readiness)).status, 204);
});

test('an unbound responder cannot be put into drain mode', async () => {
  const gateway = await listen(createMaintenanceServer());
  const response = await fetch(`http://127.0.0.1:${gateway}/_orbis/responder-readiness?state=draining`, { method: 'POST' });
  assert.equal(response.status, 404);
});

test('refresh loads the bound update without Orbis and returns only to verified Main', { timeout: 3000 }, async () => {
  const id = '11111111-1111-4111-8111-111111111111';
  const targetTag = 'v0.9.2-beta.19';
  let job;
  let operationReady = false;
  let queueReady = false;
  let restartOnProgress = false;
  let workspaceReady = true;
  let legacyStatus = false;
  const download = {
    schema: 'orbis.download-progress.v1',
    phase: 'downloading',
    currentBytes: 2048,
    totalBytes: null,
    totalKnown: false,
    alreadyCached: false,
    layersComplete: 0,
    layersTotal: 2,
    updatedAt: 1700000000,
  };
  const upstream = await listen(
    http.createServer((request, response) => {
      if (request.url === '/api/system/operation-status?client=1') {
        response.setHeader('content-type', 'application/json');
        response.end(JSON.stringify(legacyStatus ? { state: 'idle' } : { version: 1, status: { state: 'idle' }, resetGeneration: null }));
      } else if (request.url === '/api/health') {
        response.setHeader('content-type', 'application/json');
        response.end(JSON.stringify(queueReady ? { status: 'ok', details: { queue: { status: 'up' } } } : { status: 'ok', maintenance: true }));
      } else {
        assert.equal(request.headers.cookie, 'session=fixture');
        if (!workspaceReady) return response.writeHead(503).end();
        response.setHeader('content-type', 'text/html');
        response.end('<!doctype html><title>Normal Orbis</title>');
      }
    }),
  );
  const gateway = await listen(
    createMaintenanceServer({
      coreProgressBinding: `${id}:${targetTag}:${'a'.repeat(64)}`,
      readState: async () => {
        if (!operationReady) throw Error('Host temporarily unavailable');
        return { state: 'idle' };
      },
      readProgress: async () => {
        if (restartOnProgress) queueReady = false;
        return { version: 1, job };
      },
      readWorkerProgress: async () => {
        throw Error('No worker yet');
      },
      upstream: { hostname: '127.0.0.1', port: upstream },
    }),
  );
  const base = `http://127.0.0.1:${gateway}`;
  const pageUrl = `${base}/dashboard/settings?tab=updates`;
  const page = await fetch(pageUrl, { headers: { accept: 'text/html' } });
  assert.equal(page.status, 200);
  assert.equal(page.headers.get('cache-control'), 'no-store');
  const html = await page.text();
  const [, script] = html.match(/<script>([\s\S]+)<\/script>/);
  const [, style] = html.match(/<style>([\s\S]+)<\/style>/);
  const policy = page.headers.get('content-security-policy');
  for (const [directive, source] of [
    ['script', script],
    ['style', style],
  ]) {
    assert(policy.includes(`${directive}-src 'sha256-${createHash('sha256').update(source).digest('base64')}'`));
  }
  assert.match(html, /Checking update progress/);
  assert.ok(html.indexOf('<script>') < html.indexOf('<body>'), 'Apply appearance before streaming the scene');
  assert.match(style, /:root\[data-assembling\] :is\(main, #steps\) \{ visibility: hidden; \}/);
  assert.match(html, /<h1>Orbis 0\.9\.2<\/h1>/);
  assert.match(html, /data-target-tag="v0\.9\.2-beta\.19"/);
  assert.doesNotMatch(html, /Live from Sentinel|<summary|<select/);
  assert.match(html, /id="recovery"[^>]*>Use recovery key<\/button>/);
  assert.doesNotMatch(html, /interstellar-v1/);
  assert.match(html, /class="orbit-limb"/);
  assert.ok(
    html.includes(
      '<ol id="steps" aria-label="Update stages"><li>Checks</li><li>Sentinel</li><li>Host</li><li>Orbis</li><li>Restart</li><li>Verify</li></ol>',
    ),
  );
  assert.match(html, /<\/main>\s*<ol id="steps"/);
  assert.match(html, /id="sentinel"[^>]*><svg[\s\S]*?<\/svg>Open Sentinel<\/a>/);
  assert.match(html, /class="transfer" data-active="true" data-measured="false"/);
  const head = await fetch(pageUrl, { method: 'HEAD', headers: { accept: 'text/html' } });
  assert.equal(head.headers.get('x-orbis-update-job'), id);
  assert.equal(head.headers.get('x-orbis-update-target'), targetTag);
  assert.equal(head.headers.get('content-length'), String(Buffer.byteLength(html)));
  assert.equal(await head.text(), '');

  const reloadPage = async () => (await fetch(pageUrl, { headers: { accept: 'text/html', cookie: 'session=fixture' } })).text();
  operationReady = true;
  assert.match(await reloadPage(), /data-job-id=/, 'An idle Host alone cannot return a browser to an unready controller');
  job = { id, targetTag, state: 'running', phase: 'starting' };
  queueReady = true;
  assert.match(await reloadPage(), /data-job-id=/, 'An active bound update must survive a manual refresh even when the old controller can answer');
  job = null;
  assert.match(await reloadPage(), /data-job-id=/, 'Missing bound progress cannot return a browser to Orbis');
  const unverifiedHead = await fetch(pageUrl, { method: 'HEAD', headers: { accept: 'text/html', cookie: 'session=fixture' } });
  assert.equal(unverifiedHead.headers.get('x-orbis-update'), '1', 'Automatic reload must also wait for bound terminal progress');
  job = { id, targetTag, state: 'complete', phase: null };
  restartOnProgress = true;
  assert.match(await reloadPage(), /data-job-id=/, 'Controller health must be verified after the bound job reaches a terminal state');
  restartOnProgress = false;
  queueReady = true;
  job = { id, targetTag, state: 'failed', phase: null };
  assert.match(await reloadPage(), /Normal Orbis/, 'An idle and healthy controller remains accessible after a verified failed update');
  job = undefined;
  operationReady = false;
  queueReady = false;

  const storageSlot = 'orbis-operation-continuity-v1';
  const sentinelKey = 'orbis-update-sentinel-portal-v1';
  const marker = JSON.stringify({
    version: 1,
    jobId: id,
    targetTag,
    operation: 'update',
    phase: 'running',
    savedAt: 1000,
    corePhase: 'updating-sentinel',
  });
  const storage = new Map([
    [storageSlot, marker],
    ['orbis-update-theme-v1', JSON.stringify({ id, tint: 'rgba(237, 105, 41, 1)', accent: '#b0997e', fontSize: 20, still: true })],
    [sentinelKey, 'https://sentinel.example:8443/sentinel/recovery/'],
  ]);
  const transfer = { dataset: { active: 'true', measured: 'false' } };
  const progressAttributes = new Map();
  const elements = {
    h1: { textContent: 'Updating Orbis' },
    '#steps': {
      children: Array.from({ length: 6 }, () => ({ dataset: {}, setAttribute: () => undefined, removeAttribute: () => undefined })),
    },
    '#status': { textContent: 'Checking update progress' },
    '#detail': {},
    '#failure': {},
    '#report': {},
    '#stop-code': {},
    '#stop-phase': {},
    progress: {
      hidden: false,
      parentElement: transfer,
      setAttribute: (attribute, value) => progressAttributes.set(attribute, String(value)),
      removeAttribute: (attribute) => progressAttributes.delete(attribute),
      get value() {
        return Number(progressAttributes.get('value') ?? 0);
      },
      set value(value) {
        progressAttributes.set('value', String(value));
      },
    },
    '#sentinel': { hidden: true },
    '#return': { hidden: true, addEventListener: () => undefined },
  };
  const nextPoll = () => Promise.withResolvers();
  let scheduled = nextPoll();
  const reopened = Promise.withResolvers();
  const events = new Map();
  const deadlines = new Set();
  const pollDelays = [];
  const browserProbes = [];
  let bypassResponder = false;
  let now = 1000;
  const theme = {
    dataset: { jobId: id, targetTag },
    style: {
      setProperty(name, value) {
        this[name] = value;
      },
    },
  };
  runInNewContext(script, {
    document: {
      documentElement: theme,
      querySelector: (selector) => elements[selector],
      addEventListener: (type, listener) => events.set(type, listener),
      visibilityState: 'visible',
    },
    window: { addEventListener: (type, listener) => events.set(type, listener) },
    location: { hostname: 'orbis.example', href: pageUrl, reload: () => reopened.resolve() },
    sessionStorage: { getItem: (key) => storage.get(key) ?? null, removeItem: (key) => storage.delete(key) },
    fetch(url, options) {
      const target = new URL(url, base);
      if (target.pathname !== '/api/system/core-update-progress') {
        browserProbes.push(target.pathname);
        if (bypassResponder) target.port = upstream;
      }
      return fetch(target, { ...options, headers: { ...options.headers, cookie: 'session=fixture' } });
    },
    setTimeout(run, delay) {
      if (delay === 2500) {
        const deadline = { run };
        deadlines.add(deadline);
        return deadline;
      }
      pollDelays.push(delay);
      scheduled.resolve(run);
    },
    clearTimeout: (handle) => deadlines.delete(handle),
    URL,
    Date: { now: () => now },
    AbortController,
    AbortSignal: {},
  });
  assert.equal(theme.dataset.assembling, '');
  assert.equal(theme.style['font-size'], '20px');
  assert.equal(theme.style['--tint'], 'rgba(237, 105, 41, 1)');
  events.get('DOMContentLoaded')();
  assert.equal(theme.dataset.assembling, undefined);
  assert.equal(elements['#status'].textContent, 'Updating Sentinel');
  assert.equal(elements['#steps'].children[1].dataset.state, 'current');
  assert.equal(progressAttributes.has('value'), false, 'Never invent measured progress during handoff');

  async function advance(event) {
    const run = await scheduled.promise;
    scheduled = nextPoll();
    run();
    if (event) events.get(event)({ type: event });
    await Promise.race([
      scheduled.promise,
      reopened.promise.then(() => assert.fail('Orbis reopened before verifying the current update and workspace')),
    ]);
  }
  await scheduled.promise;
  assert.equal(elements['#status'].textContent, 'Checking update progress');
  assert.equal(theme.style['--orbit-accent'], '#b0997e');
  assert.equal(theme.dataset.still, '');
  assert.equal(elements['#sentinel'].href, storage.get(sentinelKey));
  assert.equal(elements['#sentinel'].hidden, true);

  for (const state of ['queued', 'running']) {
    job = { id, targetTag, state, phase: state === 'queued' ? null : 'preparing' };
    await advance();
    assert.equal(elements['#status'].textContent, 'Preparing update');
    assert.equal(elements['#steps'].children[0].dataset.state, 'current', 'Live progress always supersedes the handoff');
    assert.equal(elements['#detail'].textContent, 'Checking the release and available storage.');
  }

  job = {
    id,
    targetTag,
    state: 'running',
    phase: 'downloading',
    download: { ...download, phase: 'complete', alreadyCached: true, currentBytes: 0, totalBytes: 0, totalKnown: true },
  };
  await advance();
  assert.equal(elements['#status'].textContent, 'Preparing update');
  assert.equal(elements['#detail'].textContent, '');
  assert.notEqual(elements['#detail'].hidden, true);
  assert.deepEqual(transfer.dataset, { active: 'true', measured: 'false' });
  assert.equal(elements.progress.hidden, false);

  job = { id, targetTag, state: 'running', phase: 'downloading', download };
  await advance();
  assert.equal(elements['#detail'].textContent, '2.0\u00a0KiB downloaded');
  assert.deepEqual(transfer.dataset, { active: 'true', measured: 'false' });
  assert.equal(elements.progress.hidden, false);
  assert.equal(progressAttributes.has('value'), false);
  job.download = { ...download, totalBytes: 8192, totalKnown: true };
  await advance();
  assert.equal(elements['#detail'].textContent, '2.0\u00a0KiB of 8.0\u00a0KiB downloaded');
  assert.deepEqual(transfer.dataset, { active: 'true', measured: 'true' });
  assert.equal(elements.progress.hidden, false);
  assert.equal(elements.progress.value, 2048);
  assert.equal(elements.progress.max, 8192);
  const confirmedDownload = job;
  job = null;
  await advance('online');
  assert.equal(pollDelays.at(-1), 0);
  assert.equal(elements['#status'].textContent, 'Reconnecting');
  assert.equal(elements['#detail'].textContent, '2.0\u00a0KiB of 8.0\u00a0KiB downloaded');
  assert.equal(transfer.dataset.measured, 'true');
  assert.equal(progressAttributes.get('aria-label'), 'Reconnecting');
  assert.equal(elements.progress.hidden, false);
  assert.equal(elements.progress.value, 2048);
  assert.equal(deadlines.size, 0);
  now += 14_999;
  await advance();
  assert.equal(elements['#sentinel'].hidden, true);
  now += 1;
  await advance();
  assert.equal(elements['#sentinel'].hidden, false);
  job = confirmedDownload;
  job.download = { ...job.download, currentBytes: 8192, phase: 'extracting', layersComplete: 1, layersTotal: 2 };
  await advance();
  assert.equal(elements['#status'].textContent, 'Unpacking files');
  assert.equal(elements['#detail'].textContent, '1 of 2 unpacked');
  assert.equal(elements.progress.value, 1);
  assert.equal(elements.progress.hidden, false);
  assert.equal(elements.progress.max, 2);
  assert.equal(elements['#sentinel'].hidden, true);
  job.download = { ...job.download, phase: 'complete' };
  await advance();
  assert.equal(elements['#status'].textContent, 'Download complete');
  assert.equal(elements['#detail'].textContent, '8.0\u00a0KiB of 8.0\u00a0KiB downloaded');
  assert.equal(transfer.dataset.measured, 'true');
  assert.equal(elements.progress.value, 8192);
  job = { id, targetTag, state: 'failed', phase: null };
  browserProbes.length = 0;
  await advance();
  assert.equal(elements['#return'].hidden, true);
  assert.equal(storage.get(storageSlot), marker);
  assert.equal(elements['#status'].textContent, 'Update failed');
  assert.equal(elements['#detail'].textContent, '');
  assert.equal(elements['#sentinel'].hidden, false);
  job = { id, targetTag, state: 'interrupted', phase: 'preparing' };
  await advance();
  assert.equal(elements['#status'].textContent, 'Update interrupted');
  assert.equal(elements['#detail'].textContent, '');
  assert.equal(transfer.dataset.active, 'false');
  assert.equal(elements.progress.hidden, true);
  assert.equal(elements['#sentinel'].hidden, false);
  assert.match(elements['#failure'].textContent, /initial checks/);
  job = { id, targetTag, state: 'interrupted', phase: 'restarting', issue: 'mount-table-changed' };
  await advance();
  assert.match(elements['#failure'].textContent, /Storage mounts changed/);
  assert.equal(elements['#stop-code'].textContent, 'MOUNT_TABLE_CHANGED');
  assert.equal(elements['#stop-phase'].textContent, 'Restarting Orbis');
  assert.equal(elements['#report'].hidden, false);
  job = null;
  await advance();
  assert.equal(elements['#report'].hidden, false);
  assert.equal(elements['#status'].textContent, 'Update interrupted');
  job = { id, targetTag, state: 'running', phase: 'updating-sentinel' };
  await advance();
  assert.equal(elements['#report'].hidden, true);
  assert.equal(elements['#failure'].hidden, true);
  assert.equal(elements['#status'].textContent, 'Updating Sentinel');
  assert.equal(elements['#steps'].children[1].dataset.state, 'current');
  assert.deepEqual(transfer.dataset, { active: 'true', measured: 'false' });
  assert.equal(elements.progress.hidden, false);
  job.component = { completed: 1, total: 4 };
  await advance();
  assert.equal(elements.progress.value, 1);
  assert.equal(elements.progress.max, 4);
  job = { id, targetTag, state: 'running', phase: 'updating-host' };
  await advance();
  assert.equal(elements['#status'].textContent, 'Updating Orbis Host');
  assert.equal(elements['#steps'].children[2].dataset.state, 'current');
  assert.equal(transfer.dataset.measured, 'false');
  assert.equal(elements.progress.hidden, false);
  job.component = { completed: 4, total: 6 };
  await advance();
  assert.equal(elements.progress.value, 4);
  assert.equal(elements.progress.max, 6);
  job = { id, targetTag, state: 'running', phase: 'restarting' };
  await advance();
  assert.equal(elements['#status'].textContent, 'Restarting Orbis');
  assert.equal(elements['#detail'].textContent, '');
  assert.notEqual(elements['#detail'].hidden, true);
  job = { id, targetTag, state: 'running', phase: 'starting' };
  await advance();
  assert.equal(elements['#status'].textContent, 'Starting Orbis');
  assert.equal(storage.get(storageSlot), marker);

  operationReady = true;
  queueReady = true;
  await advance();
  assert.equal(elements['#status'].textContent, 'Starting Orbis');
  assert.equal(storage.get(storageSlot), marker);
  for (const phase of ['verifying', 'installing', 'verifying', 'installing']) {
    job = { id, targetTag, state: 'running', phase };
    await advance();
    assert.equal(elements['#status'].textContent, 'Finishing the update');
    assert.equal(elements['#steps'].children[5].dataset.state, 'current');
  }
  job = { id, targetTag, state: 'failed', phase: null };
  bypassResponder = true;
  await advance();
  assert.equal(elements['#return'].hidden, false);
  assert.equal(storage.get(storageSlot), marker, 'Even a healthy workspace must not auto-dismiss failure');
  job = null;
  browserProbes.length = 0;
  // The proxy can switch while a browser still has the update page open.
  // A reachable workspace must not supersede missing progress.
  bypassResponder = true;
  await advance('online');
  bypassResponder = false;
  assert.deepEqual(browserProbes, []);
  assert.equal(elements['#status'].textContent, 'Update failed');
  assert.equal(storage.get(storageSlot), marker);
  operationReady = false;
  queueReady = false;
  job = { id, targetTag, state: 'complete', phase: null };
  await advance();
  assert.equal(elements['#status'].textContent, 'Finishing the update');
  assert.equal(storage.get(storageSlot), marker);
  operationReady = true;
  await advance();
  assert.equal(storage.get(storageSlot), marker);

  queueReady = true;
  workspaceReady = false;
  await advance();
  assert.equal(storage.get(storageSlot), marker);
  assert.match(await reloadPage(), /data-job-id=/, 'A failed upstream navigation must still display the bound progress page');
  workspaceReady = true;
  legacyStatus = true;
  (await scheduled.promise)();
  await reopened.promise;
  assert.equal(storage.has(storageSlot), false);
  const returning = await fetch(pageUrl, { headers: { accept: 'text/html', cookie: 'session=fixture' } });
  assert.match(await returning.text(), /Normal Orbis/);
});

test('temporary handoff stays available through an active job and drains after verified terminal health', { timeout: 12000 }, async () => {
  const id = '11111111-1111-4111-8111-111111111111';
  const targetTag = 'v0.9.14-rc.2';
  let phase = 'restarting';
  let state = 'running';
  let maintenance = 'checking';
  let queueReady = false;
  const upstream = await listen(
    http.createServer((request, response) => {
      if (request.url === '/api/health') {
        response.writeHead(200, { 'Content-Type': 'application/json' });
        response.end(JSON.stringify({ status: 'ok', details: { queue: { status: queueReady ? 'up' : 'down' } } }));
      } else {
        response.end('Orbis');
      }
    }),
  );
  const responder = createMaintenanceServer({
    temporaryHandoff: true,
    coreProgressBinding: `${id}:${targetTag}:${'a'.repeat(64)}`,
    readState: async () => ({ state: maintenance }),
    readProgress: async () => ({ version: 1, job: { id, targetTag, state, phase } }),
    upstream: { hostname: '127.0.0.1', port: upstream },
  });
  const port = await listen(responder);
  const origin = `http://127.0.0.1:${port}`;
  const probe = '/_orbis/responder-readiness';
  assert.equal((await fetch(origin + probe)).status, 503);
  for (const route of ['/', '/updates']) {
    const result = await fetch(origin + route, { headers: { Accept: 'text/html' } });
    assert.equal(result.headers.get('X-Orbis-Update'), '1');
    const document = await result.text();
    assert.match(document, new RegExp(`data-job-id="${id}" data-target-tag="${targetTag}"`));
    assert.match(document, /<h1>Orbis 0\.9\.14 GC\.2<\/h1>/);
  }
  assert.equal((await fetch(`${origin + probe}?state=ready`, { method: 'POST' })).status, 204);
  assert.equal((await fetch(origin + probe)).status, 204);
  state = 'complete';
  phase = null;
  maintenance = 'idle';
  await new Promise((resolve) => setTimeout(resolve, 1200));
  assert.equal((await fetch(origin + probe)).status, 204);
  queueReady = true;
  const end = once(responder, 'close');
  const deadline = Date.now() + 3500;
  while ((await fetch(origin + probe)).status === 204) {
    assert.ok(Date.now() < deadline, 'readiness must drain once the controller is usable');
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.equal(await (await fetch(`${origin}/updates`, { headers: { Accept: 'text/html' } })).text(), 'Orbis');
  await end;
});

test('idle SSE outlives the ordinary timeout and client disconnect closes upstream', { timeout: 3000 }, async () => {
  let finish;
  const closed = new Promise((resolve) => {
    finish = resolve;
  });
  const upstream = await listen(
    http.createServer((_request, response) => {
      response.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
      response.flushHeaders();
      const timer = setTimeout(() => response.write('data: fixture\n\n'), 250);
      response.once('close', () => {
        clearTimeout(timer);
        finish();
      });
    }),
  );
  const gateway = await forwardingServer(upstream);
  const abort = new AbortController();
  const response = await fetch(`http://127.0.0.1:${gateway}/api/sse/app`, { signal: abort.signal });
  const chunk = await response.body.getReader().read();
  assert.match(new TextDecoder().decode(chunk.value), /data: fixture/);
  abort.abort();
  await closed;
});

test('ordinary stalled responses keep the bounded timeout', { timeout: 3000 }, async () => {
  const upstream = await listen(
    http.createServer((_request, response) => {
      response.writeHead(200, { 'Content-Type': 'text/plain' });
      response.write('fixture');
    }),
  );
  const gateway = await forwardingServer(upstream);
  const response = await fetch(`http://127.0.0.1:${gateway}/ordinary`);
  await assert.rejects(response.text());
});

test('a stalled response before headers returns unavailable', { timeout: 3000 }, async () => {
  const upstream = await listen(http.createServer(() => undefined));
  const gateway = await forwardingServer(upstream);
  assert.equal((await fetch(`http://127.0.0.1:${gateway}/unavailable`)).status, 503);
});

test('archive uploads above one MiB reach the upstream without truncation', { timeout: 3000 }, async () => {
  const size = 1024 * 1024 + 8192;
  const upstream = await listen(
    http.createServer((request, response) => {
      let received = 0;
      request.on('data', (chunk) => {
        received += chunk.length;
      });
      request.on('end', () => response.end(String(received)));
    }),
  );
  const gateway = await forwardingServer(upstream);
  const response = await fetch(`http://127.0.0.1:${gateway}/api/system-backups/imports/fixture/upload`, {
    method: 'POST',
    body: new Uint8Array(size),
  });
  assert.equal(response.status, 200);
  assert.equal(await response.text(), String(size));
});

test('the production timeout permits a verified request taking more than five seconds', { timeout: 8000 }, async () => {
  const upstream = await listen(
    http.createServer((_request, response) => {
      const timer = setTimeout(() => response.end('fixture plan'), 5500);
      response.once('close', () => clearTimeout(timer));
    }),
  );
  const gateway = await listen(
    http.createServer((request, response) =>
      proxyToOrbis(request, response, {
        hostname: '127.0.0.1',
        port: upstream,
      }),
    ),
  );
  const response = await fetch(`http://127.0.0.1:${gateway}/api/host-updates/plan`, { method: 'POST', body: '{}' });
  assert.equal(response.status, 200);
  assert.equal(await response.text(), 'fixture plan');
});

test('Sentinel observes only the bound active release and Host certifies completion', async () => {
  const job = { id: '12345678-1234-4234-8234-123456789abc', targetTag: 'v1.2.3', state: 'running', phase: 'installing' };
  let sample = job;
  const port = await listen(
    createMaintenanceServer({
      coreProgressBinding: [job.id, job.targetTag, 'a'.repeat(64)].join(':'),
      readState: async () => ({ state: 'updating' }),
      readSentinelProgress: async ({ socket, sentinel }) => {
        assert.equal(socket, `/run/orbis/upgrade-progress/${'a'.repeat(64)}.sock`);
        assert.equal(sentinel, true);
        return { version: 1, job: sample };
      },
      readProgress: async () => ({ version: 1, job: { ...job, state: 'complete', phase: null } }),
    }),
  );
  const base = `http://127.0.0.1:${port}`;
  const read = () => fetch(`${base}/api/system/core-update-progress`);
  const response = await read();
  assert.equal(response.headers.get('x-orbis-observer'), 'sentinel');
  assert.deepEqual((await response.json()).job, job);
  for (const change of [{ targetTag: 'v2.0.0' }, { state: 'failed' }, { secret: 'private' }]) {
    sample = { ...job, ...change };
    const fallback = await read();
    assert.equal(fallback.headers.get('x-orbis-observer'), null);
    assert.equal((await fallback.json()).job.state, 'complete');
  }
  assert.equal((await fetch(`${base}/updates`)).headers.get('x-orbis-update-job'), job.id);
});

test('an offline recovery proof is single-use and covers the origin, interrupted job and release', async () => {
  const id = '11111111-1111-4111-8111-111111111111';
  const tag = 'v0.9.14-beta.3';
  const recovered = [];
  const port = await listen(
    createMaintenanceServer({
      coreProgressBinding: `${id}:${tag}:${'c'.repeat(64)}`,
      recoverBoundUpdate: async (request) => {
        recovered.push(request);
        return true;
      },
    }),
  );
  const origin = `https://127.0.0.1:${port}`;
  const send = (body, address = origin) =>
    fetch(`http://127.0.0.1:${port}/_orbis/sentinel-recovery`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: address },
      body: JSON.stringify(body),
    });
  assert.equal((await send({}, 'https://other.example')).status, 403);
  assert.equal((await send({}, origin.replace('https', 'http'))).status, 403);
  const { nonce } = await (await send({})).json();
  const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const spki = Buffer.from(await crypto.subtle.exportKey('spki', pair.publicKey));
  async function proof(target) {
    const bytes = Buffer.from(['orbis-update-key-v1', origin, id, target, nonce].join('\n'));
    const signature = Buffer.from(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, pair.privateKey, bytes)).toString('base64');
    return { nonce, signature, publicKey: spki.toString('base64') };
  }
  assert.equal((await send(await proof('v0.9.14-beta.1'))).status, 403);
  const payload = await proof(tag);
  assert.equal((await send({ ...payload, jobId: id })).status, 403);
  assert.equal((await send(payload)).status, 202);
  assert.equal((await send(payload)).status, 403);
  assert.deepEqual(recovered, [{ action: 'recover', jobId: id, targetTag: tag, fingerprint: createHash('sha256').update(spki).digest('hex') }]);
});

test('suspension serves a black screen and only an explicit same-origin power press can wake the dashboard', async () => {
  let wakes = 0;
  const port = await listen(createSuspensionServer(() => wakes++));
  const url = `http://127.0.0.1:${port}`;
  const response = await fetch(`${url}/recovery/`);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  const page = await response.text();
  assert.match(page, /background:#000/);
  assert.match(page, /aria-label="Start Orbis"/);
  assert.match(page, /Orbis is suspended/);
  assert.match(page, /class="orbit-sky" aria-hidden="true"/);
  assert.match(page, /body:has\(button:disabled\) .orbit-sky\{visibility:visible;animation:starlight/);
  const token = page.match(/'X-Orbis-Wake':'([a-f0-9]{64})'/)[1];
  for (const [path, method] of [
    ['/api/health', 'HEAD'],
    ['/api/health', 'GET'],
    ['/api/host-updates/status', 'GET'],
  ]) {
    const probe = await fetch(url + path, { method });
    assert.equal(probe.status, 503);
    assert.equal(probe.headers.get('x-orbis-suspended'), '1');
    assert.equal(probe.headers.get('cache-control'), 'no-store');
    assert.equal(await probe.text(), '');
  }
  const press = (headers) => fetch(`${url}/_orbis/wake`, { method: 'POST', headers });
  assert.equal((await press({})).status, 403);
  assert.equal(wakes, 0);
  assert.equal((await press({ 'X-Orbis-Wake': token })).status, 202);
  assert.equal((await press({ 'X-Orbis-Wake': token })).status, 403);
  assert.equal(wakes, 1);
});

test('Sentinel can serve recovery while both Orbis and operation status are down', async () => {
  const html = '<!doctype html><title>Sentinel</title><script>void 0</script>';
  const port = await listen(
    createMaintenanceServer({
      readState: async () => {
        throw Error('offline');
      },
      readConsole: async (_, route) => {
        assert.equal(route, '/sentinel/api/v1/console');
        return { version: 1, html };
      },
      proxy: () => assert.fail('Recovery cannot depend on Orbis'),
    }),
  );
  const response = await fetch(`http://127.0.0.1:${port}/recovery/`);
  assert.equal(response.headers.get('x-orbis-console'), 'sentinel');
  assert.match(response.headers.get('content-security-policy'), /script-src 'sha256-/);
  assert.equal(await response.text(), html);
});

test('maintenance admits protected Sentinel control without opening general mutation routes', () => {
  assert.equal(permittedDuringMaintenance('POST', '/api/system-reset/control'), true);
  for (const route of ['/api/system-reset', '/api/system-reset/settings', '/api/host-updates/apply', '/api/system-reset/control/other']) {
    assert.equal(permittedDuringMaintenance('POST', route), false);
  }
});

test('an unavailable operation journal cannot block authenticated recovery routes', async () => {
  const port = await listen(
    createMaintenanceServer({
      readState: async () => {
        throw Error('unavailable');
      },
      proxy: (_, response) => response.writeHead(401).end(),
    }),
  );
  const url = `http://127.0.0.1:${port}`;
  for (const [method, path] of [
    ['GET', 'system-reset/unlock'],
    ['GET', 'host-updates/status'],
    ['POST', 'system-reset/control'],
    ['POST', 'host-updates/recover'],
  ]) {
    assert.equal((await fetch(`${url}/api/${path}`, { method })).status, 401);
  }
  assert.equal((await fetch(`${url}/api/host-updates/apply`, { method: 'POST' })).status, 503);
});
