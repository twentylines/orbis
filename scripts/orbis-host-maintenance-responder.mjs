import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash, timingSafeEqual } from 'node:crypto';

const socketPath = '/run/orbis/host.sock';
const upgradeProgressPath = '/run/orbis/upgrade-progress';
const assets = '/app/assets/frontend';
const states = new Set(['idle', 'restoring', 'updating', 'downgrading', 'recovery', 'checking']);
const progressStates = new Set(['queued', 'running', 'recovering', 'complete', 'failed', 'interrupted']);
const progressPhases = new Set([
  null,
  'preparing',
  'downloading',
  'updating-sentinel',
  'updating-host',
  'installing',
  'restarting',
  'starting',
  'verifying',
  'recovering',
]);
const sentinelSocket = '/run/orbis-sentinel/api.sock';

export function sentinelCaptureRoute(raw) {
  if (typeof raw !== 'string' || raw.length > 180 || /[\s?%#\\]/.test(raw)) return null;
  if (/^\/sentinel\/captures\/[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(raw)) return 'text/html; charset=utf-8';
  if (raw === '/sentinel/capture-assets/capture.css') return 'text/css; charset=utf-8';
  if (raw === '/sentinel/capture-assets/capture.js') return 'text/javascript; charset=utf-8';
  return /^\/sentinel\/api\/v1\/captures\/[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}\/progress$/.test(raw)
    ? 'application/json'
    : null;
}

export function validateSentinelCapture(value, point) {
  const exact = (object, keys) => object && typeof object === 'object' && !Array.isArray(object) && Object.keys(object).sort().join() === keys;
  const count = (item) => Number.isSafeInteger(item) && item >= 0;
  if (
    !exact(value, 'ageMs,available,id,progress,schema,sourceState') ||
    value.schema !== 'orbis-sentinel.capture-progress.v1' ||
    value.id !== point ||
    typeof value.available !== 'boolean' ||
    !['ready', 'starting', 'stale', 'unavailable'].includes(value.sourceState) ||
    !(value.ageMs === null || count(value.ageMs))
  )
    throw Error('Unavailable');
  if (!value.available) {
    if (value.progress !== null) throw Error('Unavailable');
    return value;
  }
  const p = value.progress;
  if (
    value.sourceState !== 'ready' ||
    value.ageMs === null ||
    value.ageMs > 5000 ||
    !exact(p, 'completedBytes,id,phase,restartVerified,state,totalBytes,version') ||
    p.version !== 1 ||
    p.id !== point ||
    !['waiting', 'running', 'recovery-required', 'complete'].includes(p.state) ||
    ![
      'preparing',
      'stopping-orbis',
      'saving-orbis',
      'starting-orbis',
      'stopping-apps',
      'saving-apps',
      'starting-apps',
      'sealing',
      'complete',
    ].includes(p.phase) ||
    !count(p.completedBytes) ||
    !(p.totalBytes === null || count(p.totalBytes)) ||
    (p.totalBytes !== null && p.completedBytes > p.totalBytes) ||
    typeof p.restartVerified !== 'boolean' ||
    (p.state === 'complete') !== (p.phase === 'complete') ||
    p.restartVerified !== (p.state === 'complete')
  )
    throw Error('Unavailable');
  return value;
}

export async function readSentinelCapture(raw, options = {}) {
  const contentType = sentinelCaptureRoute(raw);
  if (!contentType) throw Error('Unavailable');
  const socket = options.socket ?? sentinelSocket;
  const identity = options.identity ?? coreProgressSocketIdentity;
  const before = await identity(socket);
  const body = await new Promise((resolve, reject) => {
    const request = http.get({ socketPath: socket, path: raw, signal: AbortSignal.timeout(options.deadlineMs ?? 2000) }, (response) => {
      if (response.statusCode !== 200 || response.headers['content-type'] !== contentType) {
        response.resume();
        reject(Error('Unavailable'));
        return;
      }
      let size = 0;
      const chunks = [];
      response.on('data', (chunk) => {
        size += chunk.length;
        if (size > 65536) response.destroy(Error('Unavailable'));
        else chunks.push(Buffer.from(chunk));
      });
      response.on('error', reject);
      response.on('aborted', () => reject(Error('Unavailable')));
      response.on('end', () => resolve(Buffer.concat(chunks)));
    });
    request.on('error', reject);
  });
  if ((await identity(socket)) !== before) throw Error('Unavailable');
  if (contentType === 'application/json') {
    const point = raw.split('/')[5];
    validateSentinelCapture(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body)), point);
  }
  return { body, contentType };
}

export function validateCoreUpdateProgress(value) {
  const object = (item) => item && typeof item === 'object' && !Array.isArray(item);
  const count = (item) => Number.isSafeInteger(item) && item >= 0;
  if (!object(value) || value.version !== 1 || Object.keys(value).sort().join() !== 'job,version') throw new Error('Unavailable');
  const job = value.job;
  if (job === null) return value;
  if (
    !object(job) ||
    Object.keys(job).some((key) => !['id', 'state', 'targetTag', 'phase', 'download'].includes(key)) ||
    typeof job.id !== 'string' ||
    !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(job.id) ||
    typeof job.targetTag !== 'string' ||
    job.targetTag.length > 100 ||
    !/^v\d+\.\d+\.\d+(?:[-.][0-9A-Za-z.-]+)?$/.test(job.targetTag) ||
    !progressStates.has(job.state) ||
    !progressPhases.has(job.phase)
  )
    throw new Error('Unavailable');
  const item = job.download;
  if (
    item !== undefined &&
    (!object(item) ||
      Object.keys(item).sort().join() !== 'alreadyCached,currentBytes,layersComplete,layersTotal,phase,schema,totalBytes,totalKnown,updatedAt' ||
      item.schema !== 'orbis.download-progress.v1' ||
      !['downloading', 'extracting', 'complete'].includes(item.phase) ||
      !count(item.currentBytes) ||
      !(item.totalBytes === null || count(item.totalBytes)) ||
      typeof item.totalKnown !== 'boolean' ||
      item.totalKnown !== (item.totalBytes !== null) ||
      (item.totalBytes !== null && item.currentBytes > item.totalBytes) ||
      typeof item.alreadyCached !== 'boolean' ||
      (item.alreadyCached && (item.phase !== 'complete' || item.currentBytes !== 0 || item.totalBytes !== 0)) ||
      !count(item.layersComplete) ||
      !count(item.layersTotal) ||
      item.layersComplete > item.layersTotal ||
      typeof item.updatedAt !== 'number' ||
      !Number.isFinite(item.updatedAt) ||
      item.updatedAt <= 0)
  )
    throw new Error('Unavailable');
  return value;
}

export async function coreProgressSocketIdentity(socket, observer = false) {
  const parent = path.dirname(socket);
  if (path.resolve(socket) !== socket || (await fs.realpath(parent)) !== parent) throw new Error('Unavailable');
  const directory = await fs.lstat(parent, { bigint: true });
  const endpoint = await fs.lstat(socket, { bigint: true });
  const permittedMode = observer
    ? (directory.mode & 0o777n) === 0o700n && (endpoint.mode & 0o777n) === 0o660n && endpoint.gid > 0n
    : (endpoint.mode & 0o077n) === 0n;
  if (
    !directory.isDirectory() ||
    directory.uid !== 0n ||
    directory.mode & 0o022n ||
    !endpoint.isSocket() ||
    endpoint.uid !== 0n ||
    endpoint.nlink !== 1n ||
    !permittedMode
  )
    throw new Error('Unavailable');
  return [directory, endpoint].map((stat) => [stat.dev, stat.ino, stat.uid, stat.gid, stat.mode, stat.ctimeNs].join(':')).join('/');
}

export async function readRootCoreProgress(options = {}) {
  const socket = options.socket ?? socketPath;
  const identity = options.identity ?? coreProgressSocketIdentity;
  const before = await identity(socket);
  // Share one deadline and seal across version negotiation.
  const signal = AbortSignal.timeout(options.deadlineMs ?? 2000);
  const read = (version) =>
    new Promise((resolve, reject) => {
      const request = http.get({ socketPath: socket, path: `/v${version}/core-operation/progress`, signal }, (response) => {
        const status = response.statusCode;
        if (status !== 200 && !(version === 2 && (status === 404 || (status === 400 && options.legacyObserver)))) {
          response.resume();
          reject(new Error('Unavailable'));
          return;
        }
        let size = 0;
        const chunks = [];
        response.on('data', (chunk) => {
          size += chunk.length;
          if (size > 16384) response.destroy(new Error('Unavailable'));
          else chunks.push(Buffer.from(chunk));
        });
        response.on('error', reject);
        response.on('aborted', () => reject(new Error('Unavailable')));
        response.on('end', () => {
          const bytes = Buffer.concat(chunks);
          if (status === 404 || (status === 400 && bytes.toString('utf8') === '{"error":"Unavailable"}')) resolve(null);
          else if (status === 200) resolve(bytes);
          else reject(new Error('Unavailable'));
        });
      });
      request.on('error', reject);
    });
  const bytes = (await read(2)) ?? (await read(1));
  if ((await identity(socket)) !== before) throw new Error('Unavailable');
  return validateCoreUpdateProgress(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)));
}

function progressBinding(value) {
  if (value === undefined) return null;
  const parts =
    typeof value === 'string' &&
    value.match(
      /^([a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}):(v[0-9]+\.[0-9]+\.[0-9]+(?:[-.][0-9A-Za-z.-]+)?):([a-f0-9]{64})$/,
    );
  if (!parts || parts[0] !== value || parts[2].length > 100) throw new Error('Unavailable');
  return { id: parts[1], targetTag: parts[2], socket: path.join(upgradeProgressPath, `${parts[3]}.sock`) };
}

async function readBoundCoreProgress(binding, hostProgress, workerProgress) {
  const match = (value) => {
    const progress = validateCoreUpdateProgress(value);
    if (progress.job?.id !== binding.id || progress.job.targetTag !== binding.targetTag) throw new Error('Unavailable');
    return progress;
  };
  try {
    return match(await hostProgress({ deadlineMs: 650 }));
  } catch {
    const progress = match(
      await workerProgress({
        socket: binding.socket,
        identity: (socket) => coreProgressSocketIdentity(socket, true),
        legacyObserver: true,
        deadlineMs: 1200,
      }),
    );
    if (!['queued', 'running', 'recovering', 'interrupted'].includes(progress.job.state)) throw new Error('Unavailable');
    return progress;
  }
}
const types = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
};

export function permittedDuringMaintenance(method, pathname) {
  if (
    method === 'GET' &&
    /^\/api\/(?:health|user-context|installation\/status|system\/build|host-updates\/status|system-backups\/restores|auth\/passkeys\/availability)\/?$/.test(
      pathname,
    )
  )
    return true;
  if (method === 'POST' && /^\/api\/auth\/(?:login|logout|verify-totp|passkeys\/login\/(?:options|verify))\/?$/.test(pathname)) return true;
  return (
    method === 'POST' &&
    (/^\/api\/host-updates\/recover\/?$/.test(pathname) ||
      /^\/api\/system-backups\/restores\/[a-f0-9-]{36}\/(?:recover|cancel)\/?$/.test(pathname) ||
      /^\/api\/system-backups\/time-machine\/points\/[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}\/recover\/?$/.test(pathname))
  );
}

export function assetName(raw, accept = '') {
  const pathname = decodeURIComponent(new URL(raw, 'http://localhost').pathname);
  if (pathname.includes('\\') || pathname.includes('\0') || pathname.split('/').some((part) => part === '..' || part === '.'))
    throw new Error('Invalid asset');
  const relative = pathname.replace(/^\/+/, '');
  return !relative || (!path.extname(relative) && accept.includes('text/html')) ? 'index.html' : relative;
}

async function rootState(route) {
  const before = await fs.lstat(socketPath);
  if (!before.isSocket() || before.uid !== 0 || before.mode & 0o077) throw new Error('Unavailable');
  const state = await new Promise((resolve, reject) => {
    const request = http.get({ socketPath, path: route, timeout: 2000 }, (response) => {
      let size = 0;
      const chunks = [];
      response.on('data', (chunk) => {
        size += chunk.length;
        if (size > 1024) {
          response.destroy();
          reject(new Error('Unavailable'));
        } else chunks.push(chunk);
      });
      response.on('error', reject);
      response.on('end', () => {
        try {
          const value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          if (
            response.statusCode !== 200 ||
            !value ||
            typeof value !== 'object' ||
            Array.isArray(value) ||
            Object.keys(value).join() !== 'state' ||
            !states.has(value.state)
          )
            throw new Error('Unavailable');
          resolve(value.state);
        } catch (error) {
          reject(error);
        }
      });
    });
    request.on('timeout', () => request.destroy(new Error('Unavailable')));
    request.on('error', reject);
  });
  const after = await fs.lstat(socketPath);
  if (['dev', 'ino', 'mode', 'uid'].some((key) => before[key] !== after[key])) throw new Error('Unavailable');
  return state;
}

export async function maintenanceState(read = rootState) {
  try {
    const restore = await read('/v1/retained-restore/maintenance');
    if (restore !== 'idle') return { state: restore };
    return { state: await read('/v1/core-operation/maintenance') };
  } catch {
    return { state: 'checking' };
  }
}

function json(response, status, body) {
  response.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
  response.end(JSON.stringify(body));
}

function healthyQueue(health) {
  return health?.status === 'ok' && health.details?.queue?.status === 'up' && health.maintenance !== true;
}

function controllerQueueReady({ hostname = 'runtipi', port = 3000 } = {}) {
  return new Promise((resolve) => {
    const request = http.get({ hostname, port, path: '/api/health', signal: AbortSignal.timeout(1200) }, async (response) => {
      if (response.statusCode !== 200 || !response.headers['content-type']?.startsWith('application/json')) {
        response.resume();
        return resolve(false);
      }
      try {
        let body = '';
        for await (const chunk of response) {
          body += chunk;
          if (body.length > 8192) return resolve(false);
        }
        resolve(healthyQueue(JSON.parse(body)));
      } catch {
        resolve(false);
      }
    });
    request.on('error', () => resolve(false));
  });
}

function watchCoreUpdate() {
  const { jobId, targetTag } = document.querySelector('main').dataset;
  const status = document.querySelector('#status');
  const detail = document.querySelector('#detail');
  const progress = document.querySelector('progress');
  const transfer = progress.parentElement;
  const sentinel = document.querySelector('#sentinel');
  let sentinelAvailable = false;
  const phaseLabels = {
    preparing: 'Preparing update',
    downloading: 'Downloading files',
    'updating-sentinel': 'Updating Sentinel',
    'updating-host': 'Updating Orbis Host',
    installing: 'Installing update',
    restarting: 'Restarting Orbis',
    starting: 'Starting Orbis',
    verifying: 'Checking whether Orbis is ready',
    recovering: 'Recovering the previous release',
  };
  const phaseNames = Object.keys(phaseLabels);

  const loopback = (host) => /(^|\.)localhost\.?$/.test(host) || host === '[::1]' || /^127(?:\.\d{1,3}){3}$/.test(host);
  try {
    const saved = sessionStorage.getItem('orbis-update-sentinel-portal-v1');
    if (saved && saved.length <= 2048) {
      const url = new URL(saved);
      if (
        url.href === saved &&
        url.protocol === 'https:' &&
        url.pathname === '/sentinel/recovery/' &&
        !url.username &&
        !url.password &&
        !url.search &&
        !url.hash &&
        (!loopback(url.hostname) || loopback(location.hostname))
      ) {
        sentinel.href = url.href;
        sentinelAvailable = true;
      }
    }
  } catch {
    // The update page also works without browser storage or an enrolled portal.
  }

  async function readJson(url, probePage = false) {
    const deadline = typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function' ? null : new AbortController();
    const timer = deadline ? setTimeout(() => deadline.abort(), 2500) : undefined;
    try {
      const response = await fetch(url, {
        ...(probePage ? { method: 'HEAD', headers: { Accept: 'text/html' } } : {}),
        credentials: 'same-origin',
        cache: 'no-store',
        redirect: 'error',
        signal: deadline?.signal ?? AbortSignal.timeout(2500),
      });
      if (probePage) return response.ok && !response.headers.has('x-orbis-update');
      if (!response.ok || !response.headers.get('content-type')?.startsWith('application/json')) return null;
      const text = await response.text();
      return text.length <= 16384 ? JSON.parse(text) : null;
    } catch {
      return null;
    } finally {
      if (deadline) clearTimeout(timer);
    }
  }

  function formatBytes(bytes) {
    if (bytes < 1024) return `${bytes} B`;
    const units = ['KiB', 'MiB', 'GiB', 'TiB', 'PiB'];
    const index = Math.min(units.length, Math.floor(Math.log2(bytes) / 10));
    return `${(bytes / 1024 ** index).toFixed(1)} ${units[index - 1]}`;
  }

  function show(element, text) {
    if (element.textContent !== text) element.textContent = text;
  }

  let lastProgress;
  let unavailableSince;
  async function updateProgress() {
    const sample = await readJson('/api/system/core-update-progress');
    const job = sample?.version === 1 && sample.job?.id === jobId && sample.job.targetTag === targetTag ? sample.job : null;
    let message = '';
    let statusText = 'Checking update progress';
    let measured = false;
    if (job) {
      unavailableSince = undefined;
      if (job.state === 'complete') statusText = phaseLabels.verifying;
      else if (job.state === 'failed' || job.state === 'interrupted') statusText = 'Update needs attention';
      else if (job.state === 'recovering') statusText = phaseLabels.recovering;
      else if (job.state === 'queued') statusText = phaseLabels.preparing;
      else if (job.state === 'running' && phaseNames.includes(job.phase)) statusText = phaseLabels[job.phase];

      const download = job.state === 'running' && job.phase === 'downloading' && job.download;
      if (download?.schema === 'orbis.download-progress.v1') {
        if (download.alreadyCached) message = 'Update files are already available locally.';
        else if (download.phase === 'extracting') {
          statusText = 'Extracting update files';
          message = `${download.layersComplete} image ${download.layersComplete === 1 ? 'layer' : 'layers'} ready`;
        } else if (download.phase === 'complete') {
          statusText = 'Update files downloaded';
          if (download.totalKnown && download.totalBytes > 0) {
            measured = true;
            progress.max = download.totalBytes;
            progress.value = download.totalBytes;
            message = `${formatBytes(download.totalBytes)} downloaded`;
          }
        } else if (Number.isSafeInteger(download.currentBytes) && download.currentBytes >= 0) {
          const current = download.currentBytes;
          const total = download.totalBytes;
          measured = download.totalKnown === true && Number.isSafeInteger(total) && total > current;
          if (measured) {
            progress.max = total;
            progress.value = current;
            message = `${formatBytes(current)} of ${formatBytes(total)} downloaded · ${Math.floor((current / total) * 100)}%`;
          } else message = `${formatBytes(current)} downloaded`;
        }
      }
      lastProgress = { statusText, message, measured, needsAttention: job.state === 'failed' || job.state === 'interrupted' };
    } else if (lastProgress) {
      statusText = 'Reconnecting to update progress';
      message = `The last confirmed status was “${lastProgress.statusText}”.${lastProgress.message ? ` ${lastProgress.message}` : ''}`;
      measured = lastProgress.measured;
    } else {
      message = 'Orbis will reopen automatically when it is ready.';
    }
    show(status, statusText);
    show(detail, message);
    transfer.dataset.measured = String(measured);
    transfer.dataset.active = String(!lastProgress?.needsAttention);
    progress.hidden = Boolean(lastProgress?.needsAttention);
    if (!measured) progress.removeAttribute('value');
    progress.setAttribute('aria-label', statusText);
    if (!job) unavailableSince ??= Date.now();
    sentinel.hidden =
      !sentinelAvailable || !(lastProgress?.needsAttention || (unavailableSince !== undefined && Date.now() - unavailableSince >= 15_000));
    return job?.state === 'complete' || job?.state === 'failed';
  }

  async function controllerReady() {
    const operation = await readJson('/api/system/operation-status?client=1');
    const idle = operation?.version === 1 ? operation.status?.state === 'idle' : operation?.state === 'idle' && Object.keys(operation).length === 1;
    if (!idle) return false;
    const health = await readJson('/api/health');
    // Probe this page so a proxy still returning progress cannot trigger a reload loop.
    return healthyQueue(health) && (await readJson(location.href, true));
  }

  function returnToOrbis() {
    try {
      const storageSlot = 'orbis-operation-continuity-v1';
      const marker = JSON.parse(sessionStorage.getItem(storageSlot));
      if (marker?.version === 1 && marker.jobId === jobId && marker.targetTag === targetTag && ['update', 'downgrade'].includes(marker.operation))
        sessionStorage.removeItem(storageSlot);
    } catch {
      // Reopening Orbis does not depend on optional browser storage.
    }
    location.reload();
  }

  let checking = false;
  let retryImmediately = false;
  let timer;
  async function check(event) {
    if (document.visibilityState === 'hidden') return;
    if (checking) {
      if (event) retryImmediately = true;
      return;
    }
    checking = true;
    clearTimeout(timer);
    // An answering controller can still be the source release. Only check its
    // readiness after this page sees the bound update reach a terminal state.
    if ((await updateProgress()) && (await controllerReady())) {
      returnToOrbis();
      return;
    }
    checking = false;
    timer = setTimeout(check, retryImmediately ? 0 : 1000);
    retryImmediately = false;
  }
  window.addEventListener('online', check);
  window.addEventListener('pageshow', check);
  document.addEventListener('visibilitychange', check);
  void check();
}

const updateStyle = `
  :root { color-scheme: dark; font: 100%/1.5 system-ui, sans-serif; color: #edf0f3; }
  body {
    min-block-size: 100vh;
    min-block-size: 100svh;
    box-sizing: border-box;
    margin: 0;
    display: grid;
    place-items: center;
    padding: clamp(1rem, 5vw, 2rem);
    background: radial-gradient(ellipse at 50% 42%, #182823, #0b1318 53%, #06090e 85%);
  }
  main {
    display: grid;
    justify-items: center;
    gap: 1.125rem;
    inline-size: min(100%, 34rem);
    text-align: center;
    overflow-wrap: anywhere;
  }
  h1 { margin: 0; font-size: clamp(1.65rem, 1.45rem + 0.8vw, 2.25rem); font-weight: 650; line-height: 1.15; }
  .readout {
    display: grid;
    justify-items: center;
    align-content: start;
    gap: 0.45rem;
    inline-size: min(100%, 22rem);
    min-block-size: 4.8rem;
    font-variant-numeric: tabular-nums;
  }
  p { margin: 0; }
  #status { color: #d7dde4; font-weight: 550; }
  #detail { color: #bdc9d2; font-size: 0.9375rem; min-block-size: 3em; }
  .transfer {
    position: relative;
    overflow: hidden;
    inline-size: 100%;
    block-size: 1.25rem;
    margin-block-start: 0.4rem;
  }
  .transfer[data-active="false"] { visibility: hidden; }
  .transfer[data-measured="false"]::before {
    content: "";
    position: absolute;
    inset: calc(50% - 0.5px) 0 auto;
    block-size: 1px;
    background: linear-gradient(90deg, transparent, #728b80, transparent);
    opacity: 0.38;
  }
  .transfer[data-measured="false"]::after {
    content: "";
    position: absolute;
    inset: 0 auto 0 0;
    inline-size: 42%;
    background:
      radial-gradient(ellipse at 64% 50%, #ecfff2 1%, transparent 8%),
      radial-gradient(ellipse 48% 24% at 64% 50%, #a1d6ba80, transparent 85%),
      radial-gradient(ellipse 60% 10% at 59% 50%, #b9ebcc, transparent 90%);
    animation: update-scan 2500ms linear infinite;
    pointer-events: none;
  }
  @keyframes update-scan {
    from { transform: translateX(-102%); }
    to { transform: translateX(244%); }
  }
  progress {
    appearance: none;
    display: block;
    box-sizing: border-box;
    inline-size: 100%;
    block-size: 0.625rem;
    margin-block: 0.3125rem;
    border: 0;
    border-radius: 999px;
    background: #263c36;
    accent-color: #a8dcc0;
  }
  progress::-webkit-progress-bar { background: #263c36; border-radius: 999px; }
  progress::-webkit-progress-value { background: linear-gradient(90deg, #76af95, #c1edd1); border-radius: 999px; transition: width 320ms ease-out; }
  progress::-moz-progress-bar { background: linear-gradient(90deg, #76af95, #c1edd1); border-radius: 999px; }
  .transfer[data-measured="false"] progress { opacity: 0; }
  @media (prefers-reduced-motion: reduce) {
    .transfer[data-measured="false"]::after { animation: none; inset-inline-start: 29%; }
    progress::-webkit-progress-value { transition: none; }
  }
  .actions { display: grid; justify-items: center; min-block-size: max(44px, 2.75rem); inline-size: 100%; }
  #sentinel {
    box-sizing: border-box;
    display: inline-flex;
    justify-content: center;
    align-items: center;
    min-block-size: max(44px, 2.75rem);
    max-inline-size: 100%;
    padding: 0.6em 1.1em;
    border: 1px solid #66503b;
    border-radius: 0.875rem;
    color: #efd8b2;
    background: #312419;
    font-weight: 600;
    text-decoration: none;
  }
  #sentinel:hover { background: #3d2c1f; }
  #sentinel:focus-visible { outline: 2px solid #e6ba80; outline-offset: 3px; }
  @media (forced-colors: active) {
    body { color: CanvasText; background: Canvas; }
    #status, #detail { color: CanvasText; }
    .transfer[data-measured="false"]::before, .transfer[data-measured="false"]::after { display: none; }
    progress, .transfer[data-measured="false"] progress { appearance: auto; opacity: 1; }
    #sentinel { border-color: ButtonText; color: ButtonText; background: ButtonFace; }
    #sentinel:focus-visible { outline-color: Highlight; }
  }
  #sentinel[hidden], [hidden] { display: none; }
`;
const updateScript = `${healthyQueue.toString()}\n(${watchCoreUpdate.toString()})();`;
const cspHash = (value) => `'sha256-${createHash('sha256').update(value).digest('base64')}'`;
const updatePolicy = `default-src 'none'; script-src ${cspHash(updateScript)}; style-src ${cspHash(updateStyle)}; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'`;

function updateDocument(request, response, binding, state) {
  const heading = state === 'downgrading' ? 'Downgrading Orbis' : 'Updating Orbis';
  const version = /^v(\d+\.\d+\.\d+)/.exec(binding.targetTag)?.[1];
  const body = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${heading}</title><style>${updateStyle}</style></head><body>
<main data-job-id="${binding.id}" data-target-tag="${binding.targetTag}">
<h1>${version ? `Orbis ${version}` : heading}</h1>
<div class="readout">
  <p id="status" role="status">Checking update progress</p>
  <p id="detail">Orbis will reopen automatically when it is ready.</p>
  <div class="transfer" data-active="true" data-measured="false"><progress aria-label="Checking update progress"></progress></div>
</div>
<div class="actions"><a id="sentinel" target="_blank" rel="noopener noreferrer" hidden>Open Sentinel</a></div>
<noscript><p>Enable JavaScript to follow the update and reopen Orbis automatically.</p></noscript>
</main><script>${updateScript}</script></body></html>`;
  response.writeHead(200, {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
    'Content-Security-Policy': updatePolicy,
    'X-Orbis-Update': '1',
    'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff',
  });
  response.end(request.method === 'HEAD' ? undefined : body);
}

export function proxyToOrbis(request, response, options = {}) {
  const headers = { ...request.headers };
  for (const key of ['connection', 'proxy-connection', 'keep-alive', 'transfer-encoding', 'upgrade', 'te', 'trailer']) delete headers[key];
  headers.connection = 'close';
  const upstream = http.request(
    {
      hostname: options.hostname ?? 'runtipi',
      port: options.port ?? 3000,
      path: request.url,
      method: request.method,
      headers,
      timeout: options.timeoutMs ?? 180000,
    },
    (incoming) => {
      if (options.onUnavailable && [502, 503, 504].includes(incoming.statusCode)) {
        incoming.resume();
        return options.onUnavailable();
      }
      if (
        request.method === 'GET' &&
        incoming.statusCode === 200 &&
        incoming.headers['content-type']?.split(';', 1)[0].trim().toLowerCase() === 'text/event-stream'
      ) {
        upstream.setTimeout(0);
        options.onEventStream?.(response);
      }
      const resultHeaders = { ...incoming.headers, 'cache-control': 'no-store' };
      for (const key of ['connection', 'keep-alive', 'transfer-encoding', 'upgrade', 'te', 'trailer']) delete resultHeaders[key];
      response.writeHead(incoming.statusCode ?? 503, resultHeaders);
      incoming.pipe(response);
      incoming.on('error', () => response.destroy());
    },
  );
  upstream.on('timeout', () => upstream.destroy());
  upstream.on('error', () => {
    if (response.headersSent) response.destroy();
    else if (options.onUnavailable) options.onUnavailable();
    else json(response, 503, { code: 'ORBIS_MAINTENANCE', message: 'The server is reconnecting.' });
  });
  // Orbis authenticates and bounds its upload routes; proxy streaming keeps their
  // backpressure and limits instead of imposing a second, smaller archive limit.
  request.on('aborted', () => upstream.destroy());
  response.once('close', () => upstream.destroy());
  request.pipe(upstream);
}

export function createMaintenanceServer(options = {}) {
  const read = options.readState ?? maintenanceState;
  const directory = options.assets ?? assets;
  const binding = progressBinding(options.coreProgressBinding);
  const privateProbe = binding && /^[a-f0-9]{64}$/.test(options.privateProbe ?? '') ? Buffer.from(options.privateProbe) : null;
  const hostProgress = options.readProgress ?? readRootCoreProgress;
  const workerProgress = options.readWorkerProgress ?? readRootCoreProgress;
  const temporaryHandoff = Boolean(binding && options.temporaryHandoff);
  const eventStreams = temporaryHandoff ? new Set() : null;
  const onEventStream = eventStreams
    ? (response) => {
        eventStreams.add(response);
        response.once('close', () => eventStreams.delete(response));
      }
    : undefined;
  const forward =
    options.proxy ?? ((request, response, onUnavailable) => proxyToOrbis(request, response, { ...options.upstream, onUnavailable, onEventStream }));
  let draining = temporaryHandoff;
  const server = http.createServer(async (request, response) => {
    try {
      const url = new URL(request.url, 'http://localhost');
      const pathname = url.pathname;
      if (pathname === '/_orbis/private-update-readiness') {
        const supplied = request.headers['x-orbis-private-update-probe'];
        const authorized =
          privateProbe &&
          request.method === 'HEAD' &&
          !url.search &&
          typeof supplied === 'string' &&
          /^[a-f0-9]{64}$/.test(supplied) &&
          timingSafeEqual(privateProbe, Buffer.from(supplied));
        return response.writeHead(authorized ? (draining ? 503 : 204) : 404, { 'Cache-Control': 'no-store' }).end();
      }
      if (pathname === '/_orbis/responder-readiness') {
        if (!binding || request.socket.remoteAddress !== '127.0.0.1') return json(response, 404, { code: 'NOT_FOUND' });
        if (request.method === 'POST' && ['ready', 'draining'].includes(url.searchParams.get('state'))) {
          draining = url.searchParams.get('state') === 'draining';
          return response.writeHead(204).end();
        }
        if (request.method === 'GET') return response.writeHead(draining ? 503 : 204).end();
        return response.writeHead(405).end();
      }
      if (pathname === '/sentinel' || pathname.startsWith('/sentinel/')) {
        if (request.method !== 'GET' || !sentinelCaptureRoute(request.url)) return json(response, 404, { code: 'SENTINEL_UNAVAILABLE' });
        try {
          const { body, contentType } = await (options.readSentinel ?? readSentinelCapture)(request.url);
          response.writeHead(200, {
            'Content-Type': contentType,
            'Content-Length': body.length,
            'Cache-Control': 'no-store',
            'X-Content-Type-Options': 'nosniff',
            'Referrer-Policy': 'no-referrer',
            'Content-Security-Policy':
              "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
          });
          return response.end(body);
        } catch {
          return json(response, 503, { code: 'SENTINEL_UNAVAILABLE' });
        }
      }
      if (/^\/api\/system\/core-update-progress\/?$/.test(pathname)) {
        if (request.method !== 'GET') return json(response, 405, { code: 'CORE_UPDATE_PROGRESS_UNAVAILABLE' });
        try {
          const progress = binding
            ? await readBoundCoreProgress(binding, hostProgress, workerProgress)
            : validateCoreUpdateProgress(await hostProgress());
          return json(response, 200, progress);
        } catch {
          return json(response, 503, { code: 'CORE_UPDATE_PROGRESS_UNAVAILABLE' });
        }
      }
      const state = binding ? await read().catch(() => ({ state: 'checking' })) : await read();
      const readOnly = ['GET', 'HEAD'].includes(request.method);
      if (readOnly && /^\/api\/system\/(?:restoration-status|operation-status)\/?$/.test(pathname)) {
        if (binding && state.state === 'idle' && /^\/api\/system\/operation-status\/?$/.test(pathname) && url.searchParams.get('client') === '1')
          return forward(request, response);
        return json(response, 200, state);
      }
      if (request.method === 'GET' && pathname === '/api/health' && state.state !== 'idle')
        return json(response, 200, { status: 'ok', maintenance: true });
      if (binding && state.state !== 'restoring' && readOnly && !pathname.startsWith('/api/') && request.headers.accept?.includes('text/html')) {
        const showUpdate = () => updateDocument(request, response, binding, state.state);
        if (state.state !== 'idle') return showUpdate();
        const progress = await readBoundCoreProgress(binding, hostProgress, workerProgress).catch(() => null);
        // An answering controller can still be the previous release while update progress is reconnecting.
        if (progress?.job?.state !== 'complete' && progress?.job?.state !== 'failed') return showUpdate();
        if (!(await controllerQueueReady(options.upstream))) return showUpdate();
        return forward(request, response, showUpdate);
      }
      if (state.state === 'idle' || permittedDuringMaintenance(request.method, pathname)) return forward(request, response);
      if (pathname.startsWith('/api/') || !readOnly)
        return json(response, 503, { code: 'ORBIS_RESTORATION_IN_PROGRESS', message: 'Restoration is in progress.' });
      const name = assetName(request.url, request.headers.accept);
      const file = path.join(directory, name);
      if (!file.startsWith(`${directory}/`)) throw new Error('Unavailable');
      const details = await fs.lstat(file);
      if (!details.isFile() || details.isSymbolicLink() || details.size > 32 * 1024 * 1024 || (await fs.realpath(file)) !== file)
        throw new Error('Unavailable');
      const body = request.method === 'HEAD' ? undefined : await fs.readFile(file);
      response.writeHead(200, {
        'Content-Type': types[path.extname(file)] ?? 'application/octet-stream',
        'Cache-Control': 'no-store',
        'Content-Length': details.size,
        'X-Content-Type-Options': 'nosniff',
      });
      response.end(body);
    } catch {
      if (response.headersSent) response.destroy();
      else json(response, 503, { code: 'ORBIS_MAINTENANCE', message: 'The server is reconnecting.' });
    }
  });
  if (temporaryHandoff) {
    let timer;
    const checkTerminal = async () => {
      if (!server.listening) return;
      try {
        if (!draining) {
          // The worker keeps the page online, but only Host can settle a job.
          const { job } = validateCoreUpdateProgress(await hostProgress({ deadlineMs: 650 }));
          const superseded = job && job.id !== binding.id;
          const settled =
            job?.id === binding.id &&
            job.targetTag === binding.targetTag &&
            (job.state === 'complete' || job.state === 'failed') &&
            (await read()).state === 'idle' &&
            (await controllerQueueReady(options.upstream));
          if (superseded || settled) {
            // Keep forwarding while Traefik observes the failed health check.
            draining = true;
            timer = setTimeout(() => {
              server.close();
              for (const response of eventStreams) response.destroy();
            }, 5000);
            return;
          }
        }
      } catch {
        // The next observation can recover progress or controller readiness.
      }
      if (server.listening) timer = setTimeout(checkTerminal, 1000);
    };
    server.once('listening', checkTerminal);
    server.once('close', () => clearTimeout(timer));
  }
  return server;
}

if (process.env.ORBIS_MAINTENANCE_RESPONDER === '1') {
  const server = createMaintenanceServer({
    coreProgressBinding: process.env.ORBIS_CORE_PROGRESS_BINDING,
    privateProbe: process.env.ORBIS_TAILNET_UPDATE_PROBE,
    temporaryHandoff: process.env.ORBIS_TEMPORARY_UPDATE_HANDOFF === '1',
  });
  server.requestTimeout = 0;
  server.headersTimeout = 5000;
  server.maxHeadersCount = 64;
  server.listen(3000, '0.0.0.0');
}
