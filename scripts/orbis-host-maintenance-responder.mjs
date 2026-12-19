import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash, createPublicKey, randomBytes, verify, timingSafeEqual } from 'node:crypto';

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

const updateIssues = {
  'mount-table-changed': 'Storage mounts changed during the network proxy check.',
  'snapshot-source-read-failed': 'Orbis couldn’t read all the files needed for the backup.',
  'snapshot-copy-failed': 'Orbis couldn’t finish copying the backup.',
  'snapshot-source-changed': 'Installation files changed while Orbis was backing them up.',
  'snapshot-copy-mismatch': 'The backup didn’t match the original installation.',
  'snapshot-seal-failed': 'Orbis couldn’t save the backup verification record.',
  'source-bootstrap-preservation-unsupported': 'Orbis couldn’t preserve the current network and security settings for restart.',
  'controller-preservation-unsupported': 'The installed updater can’t safely switch to this version.',
  'permission-denied': 'The host denied access to a required resource.',
  'file-missing': 'The host couldn’t find a required file.',
  'system-error': 'The operating system reported an error.',
  'rollback-failed': 'Orbis couldn’t restore the previous installation.',
  'recovery-required': 'There’s no automatic backup for this update.',
  'update-step-failed': 'The updater didn’t record a more specific cause.',
};

export function validateCoreUpdateProgress(value) {
  const object = (item) => item && typeof item === 'object' && !Array.isArray(item);
  const count = (item) => Number.isSafeInteger(item) && item >= 0;
  if (!object(value) || value.version !== 1 || Object.keys(value).sort().join() !== 'job,version') throw new Error('Unavailable');
  const job = value.job;
  if (job === null) return value;
  if (
    object(job) &&
    Object.hasOwn(job, 'issue') &&
    ['interrupted', 'failed'].includes(job.state) &&
    (typeof job.issue !== 'string' || !Object.hasOwn(updateIssues, job.issue))
  ) {
    const { issue: _issue, ...base } = job;
    return validateCoreUpdateProgress({ version: 1, job: base });
  }
  if (
    !object(job) ||
    Object.keys(job).some((key) => !['id', 'state', 'targetTag', 'phase', 'download', 'component', 'issue'].includes(key)) ||
    (job.issue !== undefined && !['failed', 'interrupted'].includes(job.state)) ||
    typeof job.id !== 'string' ||
    !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(job.id) ||
    typeof job.targetTag !== 'string' ||
    job.targetTag.length > 100 ||
    !/^v\d+\.\d+\.\d+(?:[-.][0-9A-Za-z.-]+)?$/.test(job.targetTag) ||
    !progressStates.has(job.state) ||
    !progressPhases.has(job.phase)
  )
    throw new Error('Unavailable');
  const work = job.component;
  if (
    work !== undefined &&
    (job.state !== 'running' ||
      !['updating-sentinel', 'updating-host'].includes(job.phase) ||
      !object(work) ||
      Object.keys(work).sort().join() !== 'completed,total' ||
      !count(work.completed) ||
      !count(work.total) ||
      work.total < 1 ||
      work.total > 64 ||
      work.completed > work.total)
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
      const request = http.get(
        {
          socketPath: socket,
          headers: {
            'X-Orbis-Progress': 'components',
            ...(version === 2 && !options.sentinel && !options.legacyObserver ? { 'X-Orbis-Diagnostics': '1' } : {}),
          },
          path: options.sentinel ? '/v2/sentinel/core-progress' : `/v${version}/core-operation/progress`,
          signal,
        },
        (response) => {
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
        },
      );
      request.on('error', reject);
    });
  const bytes = (await read(2)) ?? (!options.sentinel && (await read(1)));
  if (!bytes) throw new Error('Unavailable');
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

async function readBoundCoreProgress(binding, hostProgress, workerProgress, sentinelProgress, response) {
  const match = (value) => {
    const progress = validateCoreUpdateProgress(value);
    if (progress.job?.id !== binding.id || progress.job.targetTag !== binding.targetTag) throw new Error('Unavailable');
    return progress;
  };
  // The job-bound worker remains reachable when the Host service is replaced.
  const worker = { socket: binding.socket, identity: (socket) => coreProgressSocketIdentity(socket, true) };
  if (sentinelProgress) {
    try {
      const sample = match(await sentinelProgress({ ...worker, sentinel: true, deadlineMs: 400 }));
      if (['running', 'queued', 'recovering'].includes(sample.job.state)) {
        response.setHeader('X-Orbis-Observer', 'sentinel');
        return sample;
      }
    } catch {
      // Sentinel can itself be restarting as part of this update.
    }
  }
  try {
    return match(await hostProgress({ deadlineMs: 650 }));
  } catch {
    const progress = match(await workerProgress({ ...worker, legacyObserver: true, deadlineMs: 1200 }));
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

function isRecoveryRequest(method, pathname) {
  if (method === 'GET') return /^\/api\/(?:system-reset\/unlock|host-updates\/status)\/?$/.test(pathname);
  return method === 'POST' && /^\/api\/(?:system-reset\/(?:unlock|session|lock|control)|host-updates\/recover)\/?$/.test(pathname);
}

export function permittedDuringMaintenance(method, pathname) {
  if (isRecoveryRequest(method, pathname)) return true;
  if (method === 'GET' && /^\/api\/(?:host-updates\/versions|system\/sentinel(?:\/update-progress)?)\/?$/.test(pathname)) return true;
  if (
    method === 'GET' &&
    /^\/api\/(?:health|user-context|installation\/status|system\/build|system-backups\/restores|auth\/passkeys\/availability)\/?$/.test(pathname)
  )
    return true;
  if (method === 'POST' && /^\/api\/auth\/(?:login|logout|verify-totp|passkeys\/login\/(?:options|verify))\/?$/.test(pathname)) return true;
  return (
    method === 'POST' &&
    (/^\/api\/system-backups\/restores\/[a-f0-9-]{36}\/(?:recover|cancel)\/?$/.test(pathname) ||
      /^\/api\/system-backups\/time-machine\/points\/[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}\/recover\/?$/.test(pathname))
  );
}

export function assetName(raw, accept = '') {
  const pathname = decodeURIComponent(new URL(raw, 'http://localhost').pathname);
  if (pathname.includes('\\') || pathname.includes('\0') || pathname.split('/').some((part) => part === '..' || part === '.'))
    throw new Error('Invalid asset');
  if (pathname === '/recovery/') return 'recovery/index.html';
  const relative = pathname.replace(/^\/+/, '');
  return !relative || (!path.extname(relative) && accept.includes('text/html')) ? 'index.html' : relative;
}

async function serveAsset(request, response, directory) {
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
}

// Exchange a fixed, size-bounded document. No browser path, cookie or
// authorization header is relayed to either privileged socket.
export async function readConsolePage(read = readLocalDocument) {
  for (const [socket, route] of [
    [sentinelSocket, '/sentinel/api/v1/console'],
    [socketPath, '/v1/sentinel/console'],
  ]) {
    try {
      const page = await read(socket, route);
      if (
        page?.version === 1 &&
        typeof page.html === 'string' &&
        page.html.startsWith('<!doctype html>') &&
        Buffer.byteLength(page.html) <= 1024 * 1024 &&
        Object.keys(page).sort().join() === 'html,version'
      )
        return page.html;
    } catch {
      /* A component may be upgrading. */
    }
  }
  return null;
}

async function readLocalDocument(socket, route) {
  const before = await coreProgressSocketIdentity(socket);
  const body = await new Promise((resolve, reject) => {
    const request = http.get({ socketPath: socket, path: route, agent: false, signal: AbortSignal.timeout(1500) }, (reply) => {
      const length = Number(reply.headers['content-length']);
      if (
        reply.statusCode !== 200 ||
        reply.headers['content-type'] !== 'application/json' ||
        !Number.isInteger(length) ||
        length <= 0 ||
        length > 1280 * 1024
      ) {
        reply.destroy();
        return reject(new Error('Unavailable'));
      }
      const parts = [];
      let size = 0;
      reply.on('data', (chunk) => {
        size += chunk.length;
        if (size > length) reply.destroy(new Error('Unavailable'));
        else parts.push(chunk);
      });
      reply.on('error', reject);
      reply.on('end', () => (size === length && reply.complete ? resolve(Buffer.concat(parts)) : reject(new Error('Unavailable'))));
    });
    request.on('error', reject);
  });
  if (before !== (await coreProgressSocketIdentity(socket))) throw new Error('Unavailable');
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body));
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

// This document can arrive in chunks while the dashboard is restarting.
// Apply the tab's palette and scale before the parser reaches any artwork.
function prepareUpdatePage() {
  const root = document.documentElement;
  try {
    const theme = JSON.parse(sessionStorage.getItem('orbis-update-theme-v1'));
    if (theme?.id === root.dataset.jobId) {
      for (const [name, value] of [
        ['--tint', theme.tint],
        ['--orbit-accent', theme.accent],
      ]) {
        if (typeof value === 'string' && /^(?:#[0-9a-f]{6}|rgba?\([0-9., %/]{5,48}\))$/i.test(value)) root.style.setProperty(name, value);
      }
      if (Number.isFinite(theme.fontSize) && theme.fontSize >= 10 && theme.fontSize <= 36) root.style.setProperty('font-size', `${theme.fontSize}px`);
      if (theme.still === true) root.dataset.still = '';
    }
  } catch {
    // The page has its own palette if browser storage is disabled.
  }
  root.dataset.assembling = '';
  document.addEventListener(
    'DOMContentLoaded',
    () => {
      delete root.dataset.assembling;
      watchCoreUpdate();
    },
    { once: true },
  );
}

function watchCoreUpdate() {
  window.addEventListener('keydown', (event) => {
    if (event.key !== 'F8' || event.repeat || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    event.preventDefault();
    location.assign('/recovery/');
  });
  const { jobId, targetTag } = document.documentElement.dataset;
  const status = document.querySelector('#status');
  const detail = document.querySelector('#detail');
  const progress = document.querySelector('progress');
  const transfer = progress.parentElement;
  const sentinel = document.querySelector('#sentinel');
  const steps = document.querySelector('#steps');
  const recovery = document.querySelector('#recovery');
  const back = document.querySelector('#return');
  back?.addEventListener('click', async () => {
    if (!back.hidden && (await controllerReady()) && lastProgress?.job.state === 'failed') returnToOrbis();
  });
  const dialog = document.querySelector('#local-recovery');
  const keyInput = document.querySelector('#key');
  const confirm = document.querySelector('#confirm');
  const notice = document.querySelector('#notice');
  let authorization;
  let attempt = 0;
  function resetRecovery() {
    attempt++;
    authorization = null;
    confirm.hidden = true;
    keyInput.hidden = false;
    keyInput.value = '';
    show(notice, 'Choose the Sentinel key saved in Settings to recover this update.');
  }
  recovery?.addEventListener('click', () => {
    resetRecovery();
    dialog.showModal();
  });
  document.querySelector('#dismiss')?.addEventListener('click', () => dialog.close());
  dialog?.addEventListener('close', resetRecovery);
  keyInput?.addEventListener('change', async () => {
    const file = keyInput.files[0];
    if (!file) return;
    try {
      if (location.protocol !== 'https:' || file.size > 2048) throw new Error();
      const key = JSON.parse(await file.text());
      if (key.format !== 'orbis-update-key-v1' || key.origin !== location.origin || typeof key.publicKey !== 'string') throw new Error();
      const privateKey = await crypto.subtle.importKey(
        'pkcs8',
        Uint8Array.from(atob(key.privateKey), (c) => c.charCodeAt(0)),
        { name: 'ECDSA', namedCurve: 'P-256' },
        false,
        ['sign'],
      );
      if (!dialog.open || keyInput.files[0] !== file) return;
      authorization = { privateKey, publicKey: key.publicKey };
      keyInput.value = '';
      keyInput.hidden = true;
      show(notice, 'Orbis may restart or return to the previous version. Your apps will stay installed.');
      confirm.hidden = false;
      confirm.focus();
    } catch {
      resetRecovery();
      show(notice, 'Choose the Sentinel key saved for this address.');
    }
  });
  confirm?.addEventListener('click', async () => {
    if (!authorization || lastProgress?.job?.state !== 'interrupted') return;
    const pending = ++attempt;
    const { privateKey, publicKey } = authorization;
    authorization = null;
    confirm.hidden = true;
    show(notice, 'Starting recovery…');
    async function send(body) {
      const response = await fetch('/_orbis/sentinel-recovery', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        credentials: 'omit',
        cache: 'no-store',
        redirect: 'error',
        signal: AbortSignal.timeout(15000),
      });
      if (!response.ok) throw new Error();
      return response.json();
    }
    try {
      const { nonce } = await send({});
      if (typeof nonce !== 'string' || !/^[a-f0-9]{64}$/.test(nonce)) throw new Error();
      const message = ['orbis-update-key-v1', location.origin, jobId, targetTag, nonce].join('\n');
      const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, privateKey, new TextEncoder().encode(message));
      if (attempt !== pending || !dialog.open || lastProgress?.job?.state !== 'interrupted') return;
      if (!(await send({ nonce, publicKey, signature: btoa(String.fromCharCode(...new Uint8Array(sig))) })).accepted) throw new Error();
      if (attempt !== pending) return;
      show(notice, 'Recovery started. Orbis will reopen automatically.');
    } catch {
      if (attempt !== pending) return;
      resetRecovery();
      show(notice, 'Check the update status. If it is still interrupted, choose your current key and try again.');
    }
  });
  let sentinelAvailable = false;
  const downgrading = document.title === 'Downgrading Orbis';
  const phaseLabels = {
    preparing: downgrading ? 'Preparing downgrade' : 'Preparing update',
    downloading: 'Downloading Orbis',
    'updating-sentinel': 'Updating Sentinel',
    'updating-host': 'Updating Orbis Host',
    installing: downgrading ? 'Downgrading Orbis' : 'Installing Orbis',
    restarting: 'Restarting Orbis',
    starting: 'Starting Orbis',
    verifying: downgrading ? 'Finishing the downgrade' : 'Finishing the update',
    recovering: 'Recovering Orbis',
  };
  const phaseNames = Object.keys(phaseLabels);
  const storageSlot = 'orbis-operation-continuity-v1';
  function showStage(phase, hidden = false) {
    if (!steps) return;
    const step = { 'updating-sentinel': 1, 'updating-host': 2, installing: 3, restarting: 4, starting: 4, verifying: 5 }[phase] ?? 0;
    steps.hidden = hidden;
    for (const [index, item] of Array.from(steps.children).entries()) {
      item.dataset.state = index < step ? 'done' : index === step ? 'current' : 'next';
      if (!hidden && index === step) item.setAttribute('aria-current', 'step');
      else item.removeAttribute('aria-current');
    }
  }

  // Only carry over the visible stage. Cached data must never drive recovery,
  // progress ordering or a return to the dashboard.
  try {
    const marker = JSON.parse(sessionStorage.getItem(storageSlot));
    const age = Date.now() - marker?.savedAt;
    if (
      marker?.version === 1 &&
      marker.jobId === jobId &&
      marker.targetTag === targetTag &&
      marker.operation === (downgrading ? 'downgrade' : 'update') &&
      marker.phase === 'running' &&
      Number.isSafeInteger(marker.savedAt) &&
      age >= 0 &&
      age < 30_000
    ) {
      const aliases = { updating: 'installing', offline: 'restarting', checking: 'verifying' };
      const phase = Object.hasOwn(aliases, marker.corePhase) ? aliases[marker.corePhase] : marker.corePhase;
      if (phaseNames.includes(phase) && phase !== 'recovering') {
        showStage(phase);
        show(status, phaseLabels[phase]);
        show(detail, phase === 'preparing' ? 'Checking the release and available storage.' : '');
        progress.setAttribute('aria-label', status.textContent);
      }
    }
  } catch {
    // A fresh tab can start from the live feed alone.
  }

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
        ...(probePage
          ? { method: 'HEAD', headers: { Accept: 'text/html' } }
          : { headers: { 'X-Orbis-Progress': 'components', 'X-Orbis-Diagnostics': '1' } }),
        credentials: 'same-origin',
        cache: 'no-store',
        redirect: 'error',
        signal: deadline?.signal ?? AbortSignal.timeout(2500),
      });
      if (response.status === 503 && response.headers.get('x-orbis-suspended') === '1') {
        location.replace('/');
        return null;
      }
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
    return `${(bytes / 1024 ** index).toFixed(1)}\u00a0${units[index - 1]}`;
  }

  function show(element, text) {
    if (element.textContent === text) return;
    element.textContent = text;
    if (element === status && !('interrupted' in document.documentElement.dataset) && canTravel())
      element.animate?.(
        [
          { opacity: 0, translate: '0 3px' },
          { opacity: 1, translate: '0 0' },
        ],
        { duration: 250, easing: 'ease-out' },
      );
  }

  const failure = document.querySelector('#failure');
  const report = document.querySelector('#report');
  const stoppedAt = {
    preparing: 'Orbis couldn’t finish the initial checks.',
    downloading: 'The download stopped before it finished.',
    'updating-sentinel': 'The Sentinel update didn’t finish.',
    'updating-host': 'The Orbis Host update didn’t finish.',
    installing: 'Orbis couldn’t finish installation.',
    restarting: 'Orbis stopped during restart.',
    starting: 'Orbis couldn’t finish starting up.',
    verifying: 'Orbis couldn’t verify the new installation.',
    recovering: 'Automatic recovery didn’t finish.',
  };
  function showFailure(job) {
    failure.hidden = !job;
    report.hidden = !job;
    if (!job) {
      delete document.documentElement.dataset.interrupted;
      return;
    }
    document.documentElement.dataset.interrupted = '';
    const cause = Object.hasOwn(updateIssues, job.issue) ? updateIssues[job.issue] : '';
    const step = stoppedAt[job.phase];
    show(
      failure,
      cause && job.issue !== 'recovery-required'
        ? cause
        : [step, cause].filter(Boolean).join(' ') || 'The updater stopped without recording a cause.',
    );
    const code = cause ? job.issue : job.phase ? `${job.phase}-${job.state}` : job.state;
    show(document.querySelector('#stop-code'), code.replaceAll('-', '_').toUpperCase());
    show(document.querySelector('#stop-phase'), phaseLabels[job.phase] || 'Not recorded');
  }

  let lastProgress;
  let lastPhase = -1;
  let unavailableSince;
  let waitingForReturnSince;
  async function updateProgress() {
    const sample = await readJson('/api/system/core-update-progress');
    let job = sample?.version === 1 && sample.job?.id === jobId && sample.job.targetTag === targetTag ? sample.job : null;
    if (job) {
      const forward = ['queued', 'running'].includes(job.state) && job.phase !== 'recovering';
      const rank = job.state === 'queued' ? 0 : phaseNames.indexOf(job.phase);
      const previous = lastProgress?.job.component;
      if (
        forward &&
        (rank < lastPhase ||
          (rank === lastPhase &&
            previous &&
            (!job.component || job.component.total !== previous.total || job.component.completed < previous.completed)))
      )
        job = lastProgress.job;
      else lastPhase = forward ? rank : job.state === 'complete' ? phaseNames.indexOf('verifying') : -1;
    }
    // The job can settle before the proxy hands this route back to Orbis.
    // Keep the recovery scene in place during that handoff, but offer help
    // if the dashboard does not actually come back.
    const returning = job?.state === 'failed' && job.phase === 'recovering';
    if (returning) waitingForReturnSince ??= Date.now();
    const restored = job?.state === 'failed' && (await controllerReady());
    if (returning && (restored || Date.now() - waitingForReturnSince < 15_000)) {
      job = { ...job, state: 'recovering' };
    }
    let message = '';
    let statusText = 'Checking update progress';
    let measured = false;
    if (job) {
      unavailableSince = undefined;
      if (job.state === 'complete') statusText = phaseLabels.verifying;
      else if (job.state === 'failed') statusText = downgrading ? 'Downgrade failed' : 'Update failed';
      else if (job.state === 'interrupted') statusText = downgrading ? 'Downgrade interrupted' : 'Update interrupted';
      else if (job.state === 'recovering') statusText = phaseLabels.recovering;
      else if (job.state === 'queued') statusText = phaseLabels.preparing;
      else if (job.state === 'running' && phaseNames.includes(job.phase)) statusText = phaseLabels[job.phase];

      const download =
        job.state === 'running' &&
        (job.phase === 'downloading' || (job.phase === 'installing' && job.download?.phase === 'extracting')) &&
        job.download;
      if (download?.schema === 'orbis.download-progress.v1') {
        if (download.alreadyCached) {
          statusText = phaseLabels.preparing;
        } else if (download.phase === 'extracting') {
          statusText = 'Unpacking files';
          if (download.layersTotal > 0) {
            progress.max = download.layersTotal;
            progress.value = download.layersComplete;
            measured = true;
          }
          message =
            download.layersTotal > 0
              ? `${download.layersComplete} of ${download.layersTotal} unpacked`
              : `${download.layersComplete} ${download.layersComplete === 1 ? 'part' : 'parts'} unpacked`;
        } else {
          const { currentBytes: current, totalBytes: total } = download;
          const done = download.phase === 'complete';
          if (done) statusText = 'Download complete';
          measured = download.totalKnown === true && Number.isSafeInteger(total) && total > 0 && total >= current;
          if (measured) {
            progress.max = total;
            progress.value = current;
            message = `${formatBytes(current)} of ${formatBytes(total)} downloaded`;
          } else if (Number.isSafeInteger(current) && current >= 0) {
            message = `${formatBytes(current)} downloaded`;
          }
        }
      }
      if (job.component && job.state === 'running' && ['updating-sentinel', 'updating-host'].includes(job.phase)) {
        progress.max = job.component.total;
        progress.value = job.component.completed;
        measured = true;
      }
      showStage(
        job.state === 'complete' ? 'verifying' : job.phase,
        ['failed', 'interrupted', 'recovering'].includes(job.state) || job.phase === 'recovering',
      );
      if (job.state === 'queued' || (job.state === 'running' && job.phase === 'preparing')) message = 'Checking the release and available storage.';
      if (job.state === 'complete' || job.state === 'recovering' || (job.state === 'running' && job.phase === 'recovering'))
        message = 'Orbis will reopen automatically.';
      lastProgress = { job, statusText, message, measured, needsAttention: job.state === 'failed' || job.state === 'interrupted' };
    } else if (lastProgress) {
      statusText = 'Reconnecting';
      message = lastProgress.measured && lastProgress.message ? lastProgress.message : `Last step · ${lastProgress.statusText}`;
      measured = lastProgress.measured;
    } else {
      message = 'Orbis will reopen automatically.';
    }
    // A missed poll must not discard a confirmed failure or collapse its details.
    if (!job && lastProgress?.needsAttention) return false;
    showFailure(lastProgress?.needsAttention ? job : null);
    show(status, statusText);
    show(detail, message);
    transfer.dataset.measured = String(measured);
    transfer.dataset.active = String(!lastProgress?.needsAttention);
    progress.hidden = Boolean(lastProgress?.needsAttention);
    if (!measured) progress.removeAttribute('value');
    progress.setAttribute('aria-label', statusText);
    if (!job) unavailableSince ??= Date.now();
    const offerRecovery = lastProgress?.needsAttention || (unavailableSince !== undefined && Date.now() - unavailableSince >= 15_000);
    const keyRecovery = !sentinelAvailable && job?.state === 'interrupted' && location.protocol === 'https:';
    if (!sentinelAvailable) sentinel.href = '/recovery/';
    sentinel.hidden = !offerRecovery;
    if (recovery) {
      recovery.hidden = !keyRecovery;
      if (dialog.open && job && job.state !== 'interrupted') dialog.close();
    }
    // A failed attempt can finish with the original release verified. Wait
    // for the actual dashboard route before leaving the maintenance scene.
    if (back) back.hidden = !restored || returning;
    if (restored && returning) {
      show(status, 'Orbis is ready');
      show(detail, downgrading ? 'Downgrade failed. Your version is unchanged.' : 'Update failed. Your version is unchanged.');
      sentinel.hidden = true;
      await new Promise((resolve) => setTimeout(resolve, 2000));
      return true;
    }
    return job?.state === 'complete';
  }

  async function controllerReady() {
    const operation = await readJson('/api/system/operation-status?client=1');
    const idle = operation?.version === 1 ? operation.status?.state === 'idle' : operation?.state === 'idle' && Object.keys(operation).length === 1;
    if (!idle) return false;
    const health = await readJson('/api/health');
    // Probe this page so a proxy still returning progress cannot trigger a reload loop.
    return healthyQueue(health) && (await readJson(location.href, true));
  }

  function canTravel() {
    return document.documentElement.dataset.still === undefined && window.matchMedia?.('(prefers-reduced-motion: no-preference)').matches;
  }

  function returnToOrbis() {
    try {
      sessionStorage.removeItem('orbis-update-theme-v1');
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
      if (canTravel()) {
        document.documentElement.dataset.departing = 'true';
        await new Promise((resolve) => setTimeout(resolve, 1100));
      }
      try {
        sessionStorage.setItem('orbis-update-arrival', String(Date.now()));
      } catch {
        /* Optional visual continuity. */
      }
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

const starFieldStyle = `.orbit-sky {
  position: absolute;
  inset: 0;
  z-index: -1;
  overflow: hidden;
  pointer-events: none;
  perspective: 75vmax;
  background: #000;
  --rim: color-mix(in srgb, var(--tint) 76%, white);
}
.orbit-sky::before, .orbit-sky::after {
  content: "";
  position: absolute;
  inset: -14%;
  background:
    radial-gradient(circle, #fff 0 .6px, transparent 1.3px) 15px 60px / 217px 163px,
    radial-gradient(circle, var(--rim) 0 .75px, transparent 1.5px) 110px 19px / 293px 237px,
    radial-gradient(circle, #ccd3df 0 .4px, transparent .95px) 10px 31px / 101px 129px,
    radial-gradient(circle, var(--tint) 0 .8px, transparent 1.7px) 60px 20px / 331px 379px;
  mask-image: radial-gradient(ellipse at center, transparent 13%, #000 62%);
  opacity: .65;
  animation: orbit-flight 62s -22s linear infinite;
}
.orbit-sky::before { animation: none; opacity: 0.38; }
.orbit-sky::after { animation-delay: -53s; rotate: 163deg; }
@keyframes orbit-flight {
  0% { opacity: 0; transform: translate3d(-2%,1%,-13vmax); }
  25%, 70% { opacity: .54; }
  100% { opacity: 0; transform: translate3d(2%,-1%,20vmax); }
}
`;

const updateStyle = `
  :root { --tint: #8ba6ce; --light: color-mix(in srgb, var(--tint) 16%, white); color-scheme: dark; font: 100%/1.5 system-ui, sans-serif; color: #edf0f3; }
  :root[data-assembling] :is(main, #steps) { visibility: hidden; }
  body {
    min-block-size: 100vh;
    min-block-size: 100svh;
    box-sizing: border-box;
    margin: 0;
    display: grid;
    place-items: center;
    container-type: inline-size;
    grid-template-rows: minmax(min-content, 1fr) auto;
    gap: 24px;
    grid-template-columns: minmax(0, 1fr);
    padding: clamp(1rem, 5vw, 2rem);
    padding-bottom: max(env(safe-area-inset-bottom), clamp(1.25rem, 6svh, 3.5rem));
    background: #000;
    isolation: isolate;
  }
${starFieldStyle}
/* Both the atmosphere and the light rotate around the same planet centre. */
.orbit-limb {
  --radius: max(112vw, 102vh);
  --air: color-mix(in srgb, var(--tint) 88%, white);
  --flare: color-mix(in srgb, var(--orbit-accent, var(--tint)) 60%, var(--rim));
  --sun: color-mix(in srgb, var(--flare) 12%, white);
  --horizon: circle var(--radius) at 65% calc(32% + var(--radius));
  position: absolute;
  z-index: 1;
  left: 75%;
  top: 63%;
  width: 112vw;
  height: calc(78vh + 16vw);
  translate: -65% -32%;
  rotate: -14deg;
  transform-origin: 65% 32%;
  animation: orbit-rise 42s -13s ease-in-out infinite alternate;
}
.orbit-limb::before {
  content: "";
  position: absolute;
  left: 65%;
  top: 32%;
  width: 88vmin;
  height: 44vmin;
  translate: -50% -50%;
  z-index: 2;
  --centre: 50% calc(50% + var(--radius));
  --arc: circle var(--radius) at var(--centre);
  transform-origin: var(--centre);
  /* A sunrise just beyond the limb. The inner mask occludes the disc,
     allowing only a narrow band of scattered light onto the night side. */
  background:
    radial-gradient(circle 0.88vmin at 50% calc(50% + 0.31vmin), white 40%, var(--sun) 65%, transparent 100%),
    radial-gradient(ellipse 4vmin 2.2vmin, var(--sun), color-mix(in srgb, var(--rim) 36%, transparent) 38%, transparent),
    radial-gradient(
      var(--arc),
      transparent calc(100% - 1.2vmin),
      color-mix(in srgb, var(--sun) 56%, transparent) calc(100% - 0.24vmin),
      var(--sun) 100%,
      color-mix(in srgb, var(--rim) 54%, transparent) calc(100% + 0.26vmin),
      transparent calc(100% + 1.8vmin)
    ),
    radial-gradient(ellipse 48% 50%, var(--air), transparent);
  mask-image:
    radial-gradient(var(--arc), transparent calc(100% - 1.7vmin), #0004 calc(100% - 0.45vmin), black 100%),
    radial-gradient(ellipse closest-side, black 1%, #000a 10%, #0004 27%, #0001 54%, transparent 96%);
  mask-composite: intersect;
  animation: orbit-corona 29s -9s ease-in-out infinite alternate;
}
.orbit-limb::after {
  content: "";
  position: absolute;
  inset: 0;
  background:
    linear-gradient(90deg, #000 2%, #000b 16%, #0005 37%, transparent 62% 67%, #0006 93%, #000),
    radial-gradient(
      var(--horizon),
      #000 calc(100% - 34vmin),
      color-mix(in srgb, var(--tint) 7%, black) calc(100% - 13vmin),
      color-mix(in srgb, var(--tint) 16%, black) calc(100% - 4vmin),
      color-mix(in srgb, var(--tint) 36%, black) calc(100% - 1.1vmin),
      color-mix(in srgb, var(--air) 80%, black) calc(100% - 0.48vmin),
      var(--rim) calc(100% - 1px),
      color-mix(in srgb, var(--air) 75%, white) 100%,
      color-mix(in srgb, var(--rim) 50%, transparent) calc(100% + 1.25px),
      color-mix(in srgb, var(--air) 46%, transparent) calc(100% + max(2px, 0.32vmin)),
      color-mix(in srgb, var(--air) 16%, transparent) calc(100% + 1.2vmin),
      color-mix(in srgb, var(--air) 4%, transparent) calc(100% + 2.8vmin),
      transparent calc(100% + 8vmin)
    );
  mask-image: linear-gradient(90deg, transparent, black 18% 94%, transparent);
}
/* Stretch a static, anisotropic cloud field along the tangent. The two
   falloffs keep the night side black and the sunlit rim sharp. */
.orbit-clouds {
  position: absolute;
  inset: 0;
  z-index: 1;
  mask-image:
    radial-gradient(var(--horizon), transparent calc(100% - 32vmin), #0005 calc(100% - 13vmin), black calc(100% - 3vmin), transparent 100%),
    radial-gradient(ellipse 48% 50% at 65% 32%, #000a, transparent 90%);
  mask-composite: intersect;
}
.orbit-clouds svg {
  color: var(--rim);
  position: absolute;
  top: 32%;
  width: 100%;
  height: 65%;
}
@media (max-aspect-ratio: 6/5) {
  .orbit-limb { top: 69%; left: 78%; rotate: -23deg; }
}
@media (max-aspect-ratio: 4/5) {
  .orbit-limb { top: 76%; left: 79%; rotate: -34deg; width: 150vw; }
}
@media (max-height: 36rem) and (orientation: landscape) {
  .orbit-limb { top: 64%; left: 85%; rotate: -14deg; }
}
@keyframes orbit-corona {
  from {
    opacity: 0.84;
    transform: rotate(-1.35deg);
  }
  to {
    opacity: 0.98;
    transform: rotate(1.8deg);
  }
}
@keyframes orbit-rise {
  from { transform: translate3d(-2vw, 1.6vh, 0) rotate(0.8deg); }
  to { transform: translate3d(2vw, -1.6vh, 0) rotate(-1deg); }
}
  main {
    display: grid; justify-items: center; gap: 1rem;
    grid-row: 1; inline-size: min(100%, 29rem); text-align: center; overflow-wrap: anywhere;
  }
  .mark { inline-size: clamp(4rem, 12vmin, 6rem); color: var(--light); }
  h1 { margin: 0; font-size: clamp(1.4rem, 1.1rem + 1vw, 1.9rem); font-weight: 600; letter-spacing: -.025em; line-height: 1.2; }
#steps {
  display: grid;
  grid-row: 2;
  grid-template-columns: repeat(6, minmax(0, 1fr));
  gap: 1.1rem 0.75rem;
  width: min(100%, 42rem);
  margin: 0;
  padding: 0;
  text-align: center;
  color: #aeb7c9;
  font: 0.875rem/1.5 system-ui, sans-serif;
  list-style: none;
}
#steps {
  position: relative;
  isolation: isolate;
}
#steps::before {
  content: "";
  position: absolute;
  z-index: -1;
  inset: -2rem 0 -1.5rem;
  background: linear-gradient(transparent, rgb(0 0 0 / 80%) 2rem, rgb(0 0 0 / 80%) calc(100% - 1.5rem), transparent);
  mask-image: linear-gradient(90deg, transparent, black 6%, black 94%, transparent);
  pointer-events: none;
}
#steps li {
  border-top: 2px solid #62728a73;
  padding-block-start: 0.75rem;
}
#steps [data-state=done] {
  border-color: var(--tint);
}
#steps [data-state=current] {
  color: #f4f7ff;
  font-weight: 650;
  border-color: color-mix(in srgb, var(--tint) 35%, white);
}
@container (max-width: 36rem) {
  #steps {
    grid-template-columns: repeat(3, minmax(0, 1fr));
  }
}
@container (max-width: 18rem) {
  #steps {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
}
  :root[data-still] .orbit-sky::before, :root[data-still] .orbit-sky::after, :root[data-still] .orbit-limb, :root[data-still] .orbit-limb::before { animation: none; }
  @media (prefers-reduced-motion: reduce) {
    .orbit-limb, .orbit-limb::before, .orbit-sky::before, .orbit-sky::after { animation: none; }
  }
/* Leave the steady stars in place while two nearer planes pass the camera. */
@media (prefers-reduced-motion: no-preference) {
  [data-departing="true"] .orbit-passage {
    position: absolute;
    inset: 0;
    overflow: hidden;
  }
  [data-departing="true"] .orbit-passage::before,
  [data-departing="true"] .orbit-passage::after {
    content: "";
    position: absolute;
    inset: -18%;
    background:
      radial-gradient(circle, white 0 0.65px, transparent 1.25px) 7px 28px / 137px 179px,
      radial-gradient(circle, var(--rim) 0 0.8px, transparent 1.6px) 44px 8px / 229px 169px,
      radial-gradient(circle, white 0 0.5px, transparent 1px) 20px 42px / 93px 113px;
    mask-image: radial-gradient(ellipse, transparent 3%, black 35%, transparent 72%);
    animation: orbit-pass 940ms cubic-bezier(0.48, 0.06, 0.43, 1) both;
  }
  [data-departing="true"] .orbit-passage::after {
    rotate: 74deg;
    animation-delay: 145ms;
  }
  [data-departing="true"] .orbit-sky:has(.orbit-passage) .orbit-limb {
    translate: -54% 55%;
    scale: 0.68;
    opacity: 0;
    transition: translate 1s cubic-bezier(0.54, 0, 0.32, 1), scale 1s ease-in, opacity 580ms 385ms ease-in;
  }
  .recovery-scene:is([data-variant="update"], [data-variant="downgrade"])[data-departing="true"] :is(.recovery-scene-content, .recovery-update-stages),
  :root[data-departing="true"] body > :is(main, #steps) {
    opacity: 0;
    animation: orbit-leave 460ms ease-in both;
  }
}
@keyframes orbit-pass {
  0% { opacity: 0; transform: scale(0.65); }
  33% { opacity: 0.86; }
  100% { opacity: 0; transform: scale(2.65); }
}
@keyframes orbit-leave {
  from { opacity: 1; }
  to { opacity: 0; }
}
  .readout {
    display: grid;
    justify-items: center;
    align-content: start;
    gap: 0.45rem;
    inline-size: 100%;
    min-block-size: 7rem;
    font-variant-numeric: tabular-nums;
  }
  p { margin: 0; }
  #status { color: #d7dde4; font-weight: 550; }
  #detail { text-align: center; width: 100%; color: #c4c4c7; font-size: 0.9375rem; text-wrap: balance; }
  #detail:empty { display:none; }
  .transfer {
    max-inline-size: 360px;
    position: relative;
    overflow: hidden;
    inline-size: 100%;
    block-size: 1.25rem;
    margin-block-start: 0.4rem;
  }
  .transfer[data-active="false"] { display: none; }
  .transfer[data-measured="false"]::before {
    content: "";
    position: absolute;
    inset: calc(50% - 0.5px) 0 auto;
    block-size: 1px;
    background: linear-gradient(90deg, transparent, var(--light), transparent);
    opacity: 0.38;
  }
  .transfer[data-measured="false"]::after {
    content: "";
    position: absolute;
    inset: 0 auto 0 29%;
    inline-size: 42%;
    color: var(--light);
    background: radial-gradient(ellipse 7% 10% at center, white, transparent),
    radial-gradient(ellipse 48% 8% at center, currentColor, transparent),
    radial-gradient(ellipse 34% 23% at center, color-mix(in srgb,currentColor 52%,transparent), transparent),
    radial-gradient(ellipse 48% 48% at center, color-mix(in srgb,var(--tint) 28%,transparent),transparent);
    animation: update-scan 2100ms linear infinite;
    pointer-events:none;
  }
  @keyframes update-scan {
    0% {
      transform: translateX(-119.0476%) scale(0, 1);
    }
    21% {
      transform: translateX(-69.0476%) scale(1);
    }
    79% {
      transform: translateX(69.0476%) scale(1);
    }
    100% {
      transform: translateX(119.0476%) scale(0, 1);
    }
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
    background: color-mix(in srgb, var(--tint) 31%, #111319);
    accent-color: var(--light);
  }
  progress::-webkit-progress-bar { background: color-mix(in srgb, var(--tint) 31%, #111319); border-radius: 999px; }
  progress::-webkit-progress-value { background: linear-gradient(90deg, color-mix(in srgb, var(--tint) 78%, white), var(--light)); border-radius: 999px; transition: width 320ms ease-out; }
  progress::-moz-progress-bar { background: linear-gradient(90deg, color-mix(in srgb, var(--tint) 78%, white), var(--light)); border-radius: 999px; }
  .transfer[data-measured="false"] progress { opacity: 0; }
  :root[data-still] .transfer[data-measured="false"]::after { animation: none; inset-inline-start: 29%; }
  @media (prefers-reduced-motion: reduce) {
    .transfer[data-measured="false"]::after { animation: none; inset-inline-start: 29%; }
    progress::-webkit-progress-value { transition: none; }
  }
  button, #sentinel {
    display: inline-flex; justify-content: center; align-items: center; min-height: 2.8rem;
    padding: .65rem 1.3rem; border: 1px solid #ffffff38; border-radius: .85rem;
    font: inherit; font-weight: 600; color: #eff4ff; background: #b4c8f014;
    text-decoration: none; box-sizing: border-box; cursor: pointer;
  }
  button:hover, #sentinel:hover { background: #b4c8f026; }
  :is(button, a):focus-visible { outline: 2px solid #d2e7ff; outline-offset: 4px; }
  :is(#sentinel, #confirm) { color: #101929; background: var(--light); border-color: transparent; }
  :is(#sentinel, #confirm):hover { background: #edf4ff; }
  .identity, .actions { display: flex; align-items: center; justify-content: center; flex-wrap: wrap; gap: .75rem; }
  .identity { flex-direction: column; gap: 1rem; }
  .actions { inline-size: 100%; }
  .actions:not(:has(> :not([hidden]))) { display: none; }
  :root[data-interrupted] .orbit-limb { top: 84%; }
  :root[data-interrupted] body { grid-template-rows: auto; padding-block: 2rem; }
  :root[data-interrupted] main {
    justify-items: start; text-align: start; inline-size: min(100%, 32rem); gap: 1.5rem;
  }
  :root[data-interrupted] .identity { flex-direction: row; gap: .7rem; color: var(--light); }
  :root[data-interrupted] .mark { inline-size: 2.6rem; }
  :root[data-interrupted] h1 { font-size: 1.125rem; letter-spacing: -.015em; }
  :root[data-interrupted] .readout { min-block-size: 0; justify-items: start; gap: .85rem; }
  :root[data-interrupted] #status { color: #fafafa; font-size: clamp(1.8rem, 5vw, 2.65rem); line-height: 1.13; letter-spacing: -.04em; font-weight: 620; }
  :root[data-interrupted] .transfer { display: none; }
  #failure { color: #c7c9ce; font-size: 1.0625rem; line-height: 1.55; max-inline-size: 44ch; text-wrap: pretty; }
  :root[data-interrupted] .actions { justify-content: start; gap: .7rem; }
  .actions :is(button, a) { gap: .6rem; padding-inline: 1.1rem; }
  .actions svg { flex: none; inline-size: 1.3rem; block-size: 1.3rem; }
  #report { inline-size: 100%; box-sizing: border-box; border-top: 1px solid #ffffff30; padding-top: 1rem; }
  #report dl { display: grid; grid-template-columns: auto minmax(0, 1fr); align-items: baseline; gap: .45rem 1.5rem; margin: 0 0 1rem; font-size: .9rem; }
  #report dt, #report p { color: #bbbec6; }
  #report dd { margin: 0; }
  #report code { font-size: .95em; color: var(--light); user-select: all; }
  #report p { font-size: .9rem; text-wrap: pretty; }
  :root[data-interrupted] .orbit-sky { mask-image: linear-gradient(150deg, #000, #0004 58%, #000 88%); }
  @media (max-width: 36rem), (max-height: 34rem) {
    :root[data-interrupted] .orbit-limb { top: 96%; opacity: .45; }
    :root[data-interrupted] .actions > :is(a,button) { flex: 1 1 auto; }
  }
  dialog {
    width: min(26rem, calc(100% - 2rem)); box-sizing: border-box; padding: clamp(1rem, 5vw, 1.6rem);
    background: color-mix(in srgb, var(--tint) 14%, #090b0f); border: 1px solid #ffffff21; color: #f0f5ff; border-radius: 1.25rem;
    box-shadow: 0 2rem 6rem #0007;
  }
  dialog::backdrop { background: #040812b8; backdrop-filter: blur(10px); }
  dialog h2 { font-size: 1.25rem; margin: 0 0 .65rem; }
  dialog p { color: #c6d2e4; margin-block: 1rem 1.5rem; text-wrap: balance; }
  dialog input { max-width: 100%; margin-bottom: 1.2rem; font: inherit; }
  dialog input::file-selector-button { border: none; border-radius: .75rem; padding: .7rem; cursor: pointer; }
  dialog footer { display: flex; flex-wrap: wrap; gap: .65rem; }
  dialog button { flex: 1 1 10rem; padding-inline: .75rem; text-wrap: balance; }
  @media (forced-colors: active) {
    .sky { display: none; }
    progress, .transfer[data-measured="false"] progress { appearance: auto; opacity: 1; }
    #steps [data-state=current] { text-decoration: underline; }
  }
  #steps[hidden], #sentinel[hidden], [hidden] { display: none; }
`;
const updateScript = `const updateIssues = ${JSON.stringify(updateIssues)};\n${healthyQueue.toString()}\n${watchCoreUpdate.toString()}\n(${prepareUpdatePage.toString()})();`;
const cspHash = (value) => `'sha256-${createHash('sha256').update(value).digest('base64')}'`;
const updatePolicy = `default-src 'none'; img-src 'self'; script-src ${cspHash(updateScript)}; style-src ${cspHash(updateStyle)}; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'`;

function updateDocument(request, response, binding, state) {
  const heading = state === 'downgrading' ? 'Downgrading Orbis' : 'Updating Orbis';
  const [, base, gc] = /^v(\d+\.\d+\.\d+)(?:-rc\.(\d+)$)?/.exec(binding.targetTag) ?? [];
  const version = gc ? `${base} GC${gc === '1' ? '' : `.${gc}`}` : base;
  const eye = `<svg viewBox="0 0 48 48" fill="none" aria-hidden="true">
      <g stroke="currentColor" stroke-width="3.25" stroke-linecap="round" stroke-linejoin="round">
        <path d="M35 8a19 19 0 0 0-28 9L3 24c5 8 12 12 21 12a12 12 0 0 0 12-12" />
        <path d="M13 40a19 19 0 0 0 28-9l4-7c-5-8-12-12-21-12a12 12 0 0 0-12 12" />
      </g>
      <circle cx="24" cy="24" r="5" fill="currentColor" />
    </svg>`;
  const body = `<!doctype html>
<html lang="en" data-job-id="${binding.id}" data-target-tag="${binding.targetTag}"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${heading}</title><script>${updateScript}</script><style>${updateStyle}</style></head><body>
<div class="orbit-sky" aria-hidden="true"><div class="orbit-limb">
  <div class="orbit-clouds">
    <svg viewBox="0 0 1100 360" preserveAspectRatio="none">
      <defs>
        <filter id="planet-clouds" x="0" y="0" width="100%" height="100%" color-interpolation-filters="sRGB">
          <feTurbulence type="fractalNoise" baseFrequency=".019 .16" numOctaves="4" seed="41" />
          <feColorMatrix values="0 0 0 0 0  0 0 0 0 0  0 0 0 0 0  2 2 1 0 -2.48" result="cloudMask" />
          <feFlood flood-color="currentColor" />
          <feComposite in2="cloudMask" operator="in" />
        </filter>
      </defs>
      <rect width="1100" height="360" filter="url(#planet-clouds)" />
    </svg>
  </div>
</div><div class="orbit-passage"></div></div>
<main>
<div class="identity">
<svg class="mark" viewBox="0 0 64 64" aria-hidden="true">
  <g fill="none" stroke="currentColor" stroke-linecap="round" stroke-width="3.2">
    <path id="arm" d="M32.19 27C31.93 26.82 31.25 26.2 30.65 25.92C30.06 25.65 29.34 25.44 28.61 25.37C27.87 25.31 27.03 25.34 26.23 25.54C25.42 25.73 24.55 26.05 23.76 26.53C22.97 27.01 22.17 27.64 21.49 28.39C20.81 29.15 20.17 30.07 19.7 31.07C19.23 32.08 18.85 33.24 18.66 34.43C18.48 35.63 18.44 36.95 18.6 38.24C18.77 39.54 19.12 40.91 19.68 42.2C20.23 43.49 20.99 44.81 21.94 45.98C22.89 47.15 24.05 48.28 25.36 49.21C26.67 50.14 28.19 50.96 29.79 51.54C31.39 52.12 33.18 52.54 34.98 52.68C36.78 52.81 38.71 52.74 40.58 52.38C42.45 52.02 44.4 51.4 46.2 50.52C48 49.63 49.8 48.47 51.38 47.08C52.96 45.69 54.47 44.01 55.69 42.17C56.91 40.33 58.2 37.06 58.7 36.03"/>
    <use href="#arm" transform="rotate(120 32 32)"/><use href="#arm" transform="rotate(240 32 32)"/>
  </g>
  <g fill="currentColor"><circle cx="32" cy="32" r="3.2"/><circle cx="20" cy="11" r=".7"/><circle cx="52" cy="24" r=".9"/><circle cx="39" cy="55" r=".6"/></g>
</svg>
<h1>${version ? `Orbis ${version}` : heading}</h1>
</div>
<div class="readout">
  <p id="status" role="status">Checking update progress</p>
  <p id="failure" hidden></p>
  <div class="transfer" data-active="true" data-measured="false"><progress aria-label="Checking update progress"></progress></div>
  <p id="detail">Orbis will reopen automatically.</p>
</div>
<div class="actions">
<a id="sentinel" target="_blank" rel="noopener noreferrer" hidden>${eye}Open Sentinel</a>
<button id="recovery" type="button" aria-haspopup="dialog" hidden>Use recovery key</button>
<button id="return" type="button" hidden>Return to Orbis</button>
</div>
<section id="report" hidden aria-label="Error details">
  <dl>
    <dt>Last step</dt><dd id="stop-phase"></dd>
    <dt>Stop code</dt><dd><code id="stop-code"></code></dd>
    <dt>Update ID</dt><dd><code>${binding.id}</code></dd>
  </dl>
  <p>You can also run <code>orbis recovery</code> on the server.</p>
</section>
<dialog id="local-recovery" aria-labelledby="recovery-title">
  <h2 id="recovery-title">Sentinel recovery</h2>
  <p id="notice" role="status"></p>
  <input type="file" id="key" aria-label="Saved Sentinel key">
  <footer><button type="button" id="dismiss">Cancel</button><button type="button" id="confirm" hidden>Confirm recovery</button></footer>
</dialog>
<noscript><p>Enable JavaScript to follow the update, or run <code>orbis recovery</code> on the server.</p></noscript>
</main>
<ol id="steps" aria-label="Update stages"><li>Checks</li><li>Sentinel</li><li>Host</li><li>Orbis</li><li>Restart</li><li>Verify</li></ol>
</body></html>`;
  response.writeHead(200, {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
    'Content-Security-Policy': updatePolicy,
    'X-Orbis-Update': '1',
    'X-Orbis-Update-Job': binding.id,
    'X-Orbis-Update-Target': binding.targetTag,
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

// A recovery key authorizes only the interrupted update pinned to this responder.
// The Host compares the active fingerprint again under the revocation lock.
async function recoverBoundUpdate(payload) {
  const before = await coreProgressSocketIdentity(socketPath);
  const body = JSON.stringify(payload);
  const accepted = await new Promise((resolve, reject) => {
    const request = http.request(
      {
        socketPath,
        path: '/v1/sentinel/update-key',
        method: 'POST',
        agent: false,
        signal: AbortSignal.timeout(10000),
        headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
      },
      (response) => {
        response.resume();
        resolve(response.statusCode === 202);
      },
    );
    request.on('error', reject);
    request.end(body);
  });
  return accepted && (await coreProgressSocketIdentity(socketPath)) === before;
}

function recoveryRequests(binding, recover) {
  const challenges = new Map();
  return async (request, response) => {
    const deny = () => json(response, 403, { accepted: false });
    const origin = request.headers.origin;
    if (
      !binding ||
      request.method !== 'POST' ||
      request.headers['content-type'] !== 'application/json' ||
      !origin ||
      origin !== `https://${request.headers.host}` ||
      request.headers['transfer-encoding'] ||
      !/^[1-9][0-9]{0,2}$/.test(request.headers['content-length'] ?? '')
    )
      return deny();
    request.setTimeout(5000, () => request.destroy());
    let body = '';
    for await (const chunk of request) body += chunk;
    if (body === '{}') {
      const nonce = randomBytes(32).toString('hex');
      if (challenges.size >= 64) challenges.delete(challenges.keys().next().value);
      challenges.set(nonce, Date.now() + 60000);
      return json(response, 200, { nonce });
    }
    try {
      const payload = JSON.parse(body);
      const { nonce, publicKey, signature } = payload;
      if (
        Object.keys(payload).sort().join() !== 'nonce,publicKey,signature' ||
        !(challenges.get(nonce) > Date.now()) ||
        typeof publicKey !== 'string' ||
        typeof signature !== 'string'
      )
        return deny();
      const spki = Buffer.from(publicKey, 'base64');
      const sig = Buffer.from(signature, 'base64');
      if (spki.length !== 91 || sig.length !== 64 || spki.toString('base64') !== publicKey || sig.toString('base64') !== signature) return deny();
      const key = createPublicKey({ key: spki, type: 'spki', format: 'der' });
      const message = ['orbis-update-key-v1', origin, binding.id, binding.targetTag, nonce].join('\n');
      if (
        key.asymmetricKeyType !== 'ec' ||
        key.asymmetricKeyDetails.namedCurve !== 'prime256v1' ||
        !verify('sha256', Buffer.from(message), { key, dsaEncoding: 'ieee-p1363' }, sig)
      )
        return deny();
      challenges.delete(nonce);
      const fingerprint = createHash('sha256').update(spki).digest('hex');
      if (await recover({ action: 'recover', fingerprint, jobId: binding.id, targetTag: binding.targetTag }))
        return json(response, 202, { accepted: true });
    } catch {
      // No details about the key, Host or operation leave this process.
    }
    return deny();
  };
}

export function createMaintenanceServer(options = {}) {
  const read = options.readState ?? maintenanceState;
  const directory = options.assets ?? assets;
  const binding = progressBinding(options.coreProgressBinding);
  const recoveryRequest = recoveryRequests(binding, options.recoverBoundUpdate ?? recoverBoundUpdate);
  const privateProbe = binding && /^[a-f0-9]{64}$/.test(options.privateProbe ?? '') ? Buffer.from(options.privateProbe) : null;
  const hostProgress = options.readProgress ?? readRootCoreProgress;
  const sentinelProgress = options.readSentinelProgress ?? (options.readProgress ? null : readRootCoreProgress);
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
      // The recovery bundle lives in the retained image. Serve it before
      // consulting Host or the controller, even while either is restarting.
      if (request.method === 'GET' || request.method === 'HEAD') {
        if (pathname === '/recovery/') {
          const page = await readConsolePage(options.readConsole);
          const script = page?.match(/<script(?: type="module")?>([\s\S]*?)<\/script>/)?.[1];
          if (script) {
            response.writeHead(200, {
              'Content-Type': 'text/html; charset=utf-8',
              'Content-Length': Buffer.byteLength(page),
              'Cache-Control': 'no-store',
              'X-Orbis-Console': 'sentinel',
              'Content-Security-Policy': `default-src 'none'; script-src ${cspHash(script)}; style-src 'unsafe-inline'; font-src data:; img-src 'self' data:; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'`,
            });
            return response.end(request.method === 'HEAD' ? undefined : page);
          }
        }
        if (pathname === '/recovery') {
          response.writeHead(307, { Location: '/recovery/', 'Cache-Control': 'no-store' });
          return response.end();
        }
        if (/^\/recovery\/(?:index\.html|[a-zA-Z0-9_-]+\.(?:js|css|woff2))?$/.test(pathname)) return await serveAsset(request, response, directory);
      }
      if (binding && request.method === 'GET' && request.url === '/_orbis/sentinel-portal') {
        // Public maintenance pages may only discover an activated HTTPS
        // listener on this same host. Never return enrollment details.
        try {
          const access = await (options.readPortal ?? readLocalDocument)(socketPath, '/v1/sentinel/recovery-access');
          const portal = new URL(access.portalUrl);
          if (
            access.version === 1 &&
            access.state === 'configured' &&
            access.unitState === 'active' &&
            access.enrollment === 'activated' &&
            portal.protocol === 'https:' &&
            portal.port !== '0' &&
            portal.hostname === new URL(`http://${request.headers.host}`).hostname &&
            portal.href === `${portal.origin}/sentinel/recovery/`
          )
            return json(response, 200, { url: portal.href });
        } catch {
          /* Recovery stays available through the same-origin key form. */
        }
        return json(response, 200, { url: null });
      }
      if (request.url === '/_orbis/sentinel-recovery') return await recoveryRequest(request, response);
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
              "default-src 'none'; img-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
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
            ? await readBoundCoreProgress(binding, hostProgress, workerProgress, sentinelProgress, response)
            : validateCoreUpdateProgress(await hostProgress());
          if (progress.job?.issue && request.headers['x-orbis-diagnostics'] !== '1') {
            return json(response, 200, { ...progress, job: { ...progress.job, issue: undefined } });
          }
          if (progress.job?.component && request.headers['x-orbis-progress'] !== 'components') {
            return json(response, 200, { ...progress, job: { ...progress.job, component: undefined } });
          }
          return json(response, 200, progress);
        } catch {
          return json(response, 503, { code: 'CORE_UPDATE_PROGRESS_UNAVAILABLE' });
        }
      }
      // Dispatch protected recovery before a broken or stalled status reader can block it.
      if (isRecoveryRequest(request.method, pathname)) return forward(request, response);
      const state = binding ? await read().catch(() => ({ state: 'checking' })) : await read();
      const readOnly = ['GET', 'HEAD'].includes(request.method);
      if (readOnly && /^\/api\/system\/(?:restoration-status|operation-status)\/?$/.test(pathname)) {
        if (binding && state.state === 'idle' && /^\/api\/system\/operation-status\/?$/.test(pathname) && url.searchParams.get('client') === '1')
          return forward(request, response);
        return json(response, 200, state);
      }
      if (request.method === 'GET' && pathname === '/api/health' && state.state !== 'idle')
        return json(response, 200, { status: 'ok', maintenance: true });
      if (
        binding &&
        state.state !== 'restoring' &&
        readOnly &&
        !pathname.startsWith('/api/') &&
        (request.headers.accept?.includes('text/html') ||
          (['/', '/updates', '/login'].includes(pathname) && (!request.headers.accept || request.headers.accept === '*/*')))
      ) {
        const showUpdate = () => updateDocument(request, response, binding, state.state);
        if (state.state !== 'idle') return showUpdate();
        const progress = await readBoundCoreProgress(binding, hostProgress, workerProgress).catch(() => null);
        // An answering controller can still be the previous release while update progress is reconnecting.
        if (progress?.job?.state !== 'complete' && progress?.job?.state !== 'failed') return showUpdate();
        if (!(await controllerQueueReady(options.upstream))) return showUpdate();
        return forward(request, response, showUpdate);
      }
      const updateArtwork = binding && readOnly && pathname === '/startup/interstellar-v1.webp';
      if (!updateArtwork && (state.state === 'idle' || permittedDuringMaintenance(request.method, pathname))) return forward(request, response);
      if (pathname.startsWith('/api/') || !readOnly)
        return json(response, 503, { code: 'ORBIS_RESTORATION_IN_PROGRESS', message: 'Restoration is in progress.' });
      return await serveAsset(request, response, directory);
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

// The suspension responder has no mounts, controller session, Host socket or
// Docker access. Its only signal to the Sentinel wake service is its own exit.
export function createSuspensionServer(wake, { key, page, policy } = suspensionScreen()) {
  let starting = false;
  return http.createServer({ headersTimeout: 5000, requestTimeout: 8000 }, (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Orbis-Suspended', '1');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    if (req.method === 'POST' && req.url === '/_orbis/wake') {
      if (starting || req.headers['x-orbis-wake'] !== key || !['same-origin', undefined].includes(req.headers['sec-fetch-site'])) {
        res.writeHead(403).end();
        return;
      }
      starting = true;
      res.once('finish', wake);
      res.writeHead(202).end();
      return;
    }
    if (!['GET', 'HEAD'].includes(req.method) || req.url.startsWith('/api/')) {
      res.writeHead(503).end();
      return;
    }
    res.setHeader('Content-Security-Policy', policy);
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(page);
  });
}

function suspensionScreen() {
  const key = randomBytes(32).toString('hex');
  const page = `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Orbis is suspended</title><style>
${starFieldStyle}
.orbit-sky{--tint:#8ba6ce;position:fixed;visibility:hidden}
body:has(button:disabled) .orbit-sky{visibility:visible;animation:starlight 5s .45s ease-out both}
@keyframes starlight{from{opacity:0}to{opacity:1}}
@media(prefers-reduced-motion:reduce){body:has(button:disabled) .orbit-sky,.orbit-sky::after{animation:none}}
body{isolation:isolate;margin:0;display:grid;place-items:center;min-height:100vh;min-height:100dvh;background:#000;color:#f5f5f7;text-align:center;font:500 1.125rem/1.45 system-ui,sans-serif}
main{display:grid;justify-items:center;gap:1rem;box-sizing:border-box;width:100%;padding:2rem 1rem}
button{appearance:none;box-sizing:border-box;display:grid;place-items:center;width:6rem;height:6rem;padding:0;margin:0;border:1px solid #ffffff38;border-radius:50%;color:inherit;background:#ffffff0d;cursor:pointer;transition:background-color .32s,border-color .32s}
button:hover:enabled{background:#ffffff19}button:focus-visible{outline:2px solid;outline-offset:6px}
h1,main::after{grid-area:2/1;width:100%;font:600 clamp(1.4rem, 1.1rem + 1vw, 1.9rem)/1.2 system-ui,sans-serif;letter-spacing:-.025em;text-wrap:balance;margin:0}
main::after{content:"Orbis is suspended";visibility:hidden}
button svg{display:block;width:2.75rem;height:2.75rem;transition:transform .45s cubic-bezier(.2,.75,.25,1)}
button:disabled svg{transform:scale(1.35)}
.power-stem{transition:stroke-dashoffset .21s ease-in,opacity .18s}
.power-track{opacity:0;transition:opacity .3s}
.power-arc{stroke-dasharray:77.778 100;transition:stroke-dasharray .42s cubic-bezier(.22,.68,.24,1),stroke-dashoffset .42s cubic-bezier(.22,.68,.24,1)}
.power-ring{transform-origin:50% 50%;transform-box:view-box}
button:disabled{background:transparent;border-color:transparent;cursor:wait}
button:disabled .power-stem{stroke-dashoffset:1;opacity:0}
button:disabled .power-track{opacity:.17}
button:disabled .power-arc{stroke-dasharray:27 100;stroke-dashoffset:-50.778}
@media(prefers-reduced-motion:no-preference){
  button:disabled .power-ring{animation:wake-turn 1s .12s linear infinite}
  @keyframes wake-turn{to{transform:rotate(360deg)}}
}
@media(prefers-reduced-motion:reduce){button,button *{transition:none}}
</style><div class="orbit-sky" aria-hidden="true"></div><main>
<button type="button" aria-label="Start Orbis">
  <svg viewBox="0 0 24 24" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" fill="none" aria-hidden="true">
    <circle class="power-track" cx="12" cy="12" r="9"/>
    <g class="power-ring"><circle class="power-arc" cx="12" cy="12" r="9" pathLength="100" transform="rotate(-50 12 12)"/></g>
    <path class="power-stem" d="M12 3v8.5" pathLength="1" stroke-dasharray="1 1"/>
  </svg>
</button><h1 role="status">Orbis is suspended</h1></main>
<script>
const button=document.querySelector('button'),title=document.querySelector('h1');
try {
  const raw=localStorage.getItem('server-desktop-preferences-v1');
  const scale=raw && raw.length<=262144 && JSON.parse(raw)?.appearance?.textScale;
  if(Number.isInteger(scale) && scale>=85 && scale<=150)document.documentElement.style.fontSize=scale+'%';
} catch {}
let channel,timer,checking=false,startedAt=0;
function starting(){
  startedAt=Date.now();button.disabled=true;title.textContent='Starting Orbis';
}
async function check(){
  if(checking)return;
  clearTimeout(timer);
  checking=true;
  try {
    const res=await fetch('/api/health',{cache:'no-store',redirect:'error',signal:AbortSignal.timeout(4000)});
    if(res.ok && (await res.json()).status==='ok'){location.replace('/');return}
    if(button.disabled && Date.now()-startedAt>4000 && res.status===503 && res.headers.get('x-orbis-suspended')==='1'){
      button.disabled=false;title.textContent='Orbis is suspended';
    }
  } catch {}
  finally {checking=false}
  timer=setTimeout(check,button.disabled?1000:4000);
}
try{
  channel=new BroadcastChannel('orbis-power');
  channel.onmessage=({data})=>{if(data==='starting'){starting();check()}};
  channel.postMessage('suspended');
}catch{}
document.addEventListener('visibilitychange',()=>{if(!document.hidden)check()});
window.addEventListener('pageshow',event=>{if(event.persisted)check()});
button.onclick=async()=>{
  starting();
  try {
    const res=await fetch('/_orbis/wake',{method:'POST',headers:{'X-Orbis-Wake':'${key}'},signal:AbortSignal.timeout(6000)});
    if(res.status===403){location.reload();return}
    if(res.status!==202)throw Error();
    channel?.postMessage('starting');
  } catch {button.disabled=false;title.textContent='Try again'}
  check();
};
timer=setTimeout(check,4000);
</script></html>`;
  // The page is immutable for one suspension. Hash its exact inline resources
  // so the tiny listener never has to template HTML or mint nonces.
  const hash = (tag) =>
    createHash('sha256')
      .update(page.split(`<${tag}>`)[1].split(`</${tag}>`)[0])
      .digest('base64');
  const policy = `default-src 'none'; style-src 'sha256-${hash('style')}'; script-src 'sha256-${hash('script')}'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`;
  return { key, page, policy };
}

if (process.env.ORBIS_SENTINEL_SUSPEND === '1') {
  const screen = suspensionScreen();
  const binary = '/usr/local/bin/orbis-wake';
  // Previous signed images do not carry the listener. Retain their Node path.
  if (
    process.execve &&
    (await fs.access(binary, fs.constants.X_OK).then(
      () => true,
      () => false,
    ))
  ) {
    process.execve(binary, [binary], { ORBIS_PAGE: screen.page, ORBIS_KEY: screen.key, ORBIS_POLICY: screen.policy });
  }
  const server = createSuspensionServer(() => setTimeout(() => process.exit(0), 300), screen);
  server.listen(3000, '0.0.0.0');
}
