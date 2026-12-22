"""Exercise the installed CLI through a disposable, two-revision app store."""

from base64 import b64encode
from contextlib import closing, contextmanager
import errno
from hashlib import sha256
from http.client import HTTPConnection, HTTPException
from ipaddress import IPv4Address
import json
import os
from pathlib import Path
import pty
import re
import secrets
import select
import stat
import subprocess
import termios
import time
from urllib.parse import quote
import uuid


APP = 'orbis-cli-probe'
STORE = 'orbis-qa'
URN = f'{APP}:{STORE}'
GIT_SERVER = 'orbis-qa-git'
STORE_URL = f'http://{GIT_SERVER}:9418/{STORE}.git'
# Reviewed 1×1 PNG already used by the theme media qualification fixture.
FIXTURE_ICON = bytes.fromhex(
    '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489'
    '0000000d49444154789c63b04e0cfa0f0003b701ee70bff6530000000049454e44ae426082'
)
TASK_PHASES = {'preparing', 'pulling_images', 'stopping', 'backing_up', 'copying', 'archiving', 'saving',
               'migrating', 'publishing', 'starting', 'verifying', 'committing', 'recovering'}
TASK_STATUSES = {'queued', 'running', 'cancelling', 'cancelled', 'succeeded', 'failed', 'interrupted', 'unconfirmed'}
RESET_REFUSALS = {
    b'The Orbis state directory is not private.': 'state-directory',
    b'The existing password reset request needs review.': 'existing-request',
    b'Could not create the local password reset request.': 'request-write',
    b'The local Orbis CLI key is unavailable.': 'cli-key',
    b'Orbis could not confirm the password reset.': 'unconfirmed-api',
    b'Orbis did not authorize the password reset.': 'unauthorized-api',
    b'A password reset is already running.': 'active-reset',
    b'The passwords do not match.': 'confirmation-mismatch',
    b'Password reset cancelled.': 'cancelled',
    b'Could not complete the command.': 'unexpected-cli-error',
}
RESET_HTTP_OBSERVER = r"""
import { subscribe } from 'node:diagnostics_channel';
subscribe('http.client.request.start', ({ request }) => {
  if (request.method !== 'POST' || request.path !== '/api/auth/reset-password') return;
  request.prependOnceListener('response', ({ statusCode }) => {
    if (Number.isInteger(statusCode) && statusCode >= 100 && statusCode <= 599) {
      process.stderr.write('\nfixture-reset-http=' + statusCode + '\n');
    }
  });
  request.prependOnceListener('error', ({ code }) => {
    const expected = ['ABORT_ERR', 'ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT'];
    process.stderr.write('\nfixture-reset-transport=' + (expected.includes(code) ? code : 'other') + '\n');
  });
});
"""


def reset_refusal(runtime, received, exit_code):
    reason = next((kind for message, kind in RESET_REFUSALS.items() if message in received), 'unrecognized')
    evidence = {'resetCliRefusal': reason, 'resetCliExitCode': exit_code}
    statuses = re.findall(rb'^fixture-reset-http=([1-5][0-9]{2})\r?$', received, re.MULTILINE)
    if len(statuses) == 1:
        evidence['resetHttpStatus'] = int(statuses[0])
    transports = re.findall(rb'^fixture-reset-transport=(ABORT_ERR|ECONNREFUSED|ECONNRESET|ETIMEDOUT|other)\r?$', received, re.MULTILINE)
    if len(transports) == 1:
        evidence['resetTransport'] = transports[0].decode('ascii')
    try:
        modes = runtime.run(runtime.DOCKER + ['exec', 'runtipi', 'stat', '-c', '%a', '/data/state',
                                             '/data/state/password-change-request'],
                            allowed=(0, 1), code='fixture-reset-state-mode-unavailable').splitlines()
        if 1 <= len(modes) <= 2 and all(re.fullmatch(r'[0-7]{3,4}', mode) for mode in modes):
            evidence['resetStateDirectoryMode'] = modes[0]
            evidence['resetMarkerRetained'] = len(modes) == 2
    except (runtime.Refused, OSError, subprocess.SubprocessError):
        pass
    return runtime.Refused('fixture-reset-terminal-refused', **evidence)


def submit_operator_reset(runtime, password):
    master, terminal = pty.openpty()
    process = None
    received = bytearray()
    deadline = time.monotonic() + 225
    secret = password.encode('ascii')

    def read():
        remaining = deadline - time.monotonic()
        runtime.require(remaining > 0 and select.select([master], [], [], remaining)[0], 'fixture-reset-terminal-timeout')
        try:
            chunk = os.read(master, 4096)
        except OSError as error:
            if error.errno != errno.EIO:
                raise
            return False
        received.extend(chunk)
        runtime.require(len(received) <= 16384 and secret not in received, 'fixture-reset-terminal-output-invalid')
        return bool(chunk)

    try:
        settings = termios.tcgetattr(terminal)
        settings[3] &= ~termios.ECHO
        termios.tcsetattr(terminal, termios.TCSANOW, settings)
        observer = b64encode(RESET_HTTP_OBSERVER.encode()).decode('ascii')
        options = 'NODE_OPTIONS=--import=data:text/javascript;base64,' + observer
        process = subprocess.Popen(runtime.DOCKER + ['exec', '-it', '--env', options, 'runtipi', 'orbis-cli', 'reset-password'],
                                   env=runtime.ENV, cwd=runtime.WORK, stdin=terminal, stdout=terminal, stderr=terminal)
        os.close(terminal)
        terminal = None
        for prompt in (b'New password: ', b'Confirm new password: '):
            while prompt not in received:
                runtime.require(read(), 'fixture-reset-prompt-missing')
            runtime.require(os.write(master, secret + b'\n') == len(secret) + 1, 'fixture-reset-input-incomplete')
        while read():
            pass
        exit_code = process.wait(timeout=5)
        if exit_code != 0 or b'The Orbis operator password was reset.' not in received:
            raise reset_refusal(runtime, received, exit_code)
    finally:
        if process is not None and process.poll() is None:
            process.kill()
            process.wait()
        if terminal is not None:
            os.close(terminal)
        os.close(master)


def verify_installed_operator_reset(runtime, credential, target):
    old_session = runtime.session('login', credential)
    route = '/api/tasks/attention'
    runtime.http('GET', route, cookie=old_session)
    replacement = {**credential, 'password': secrets.token_urlsafe(32)}
    submit_operator_reset(runtime, replacement['password'])
    runtime.http('GET', route, cookie=old_session, expect=(401,))
    failure, cookies = runtime.http('POST', '/api/auth/login', body=credential, expect=(400,))
    runtime.require(isinstance(failure, dict) and failure.get('message') == 'AUTH_ERROR_INVALID_CREDENTIALS'
                    and not cookies, 'fixture-reset-old-password-not-rejected')
    new_session = runtime.session('login', replacement)
    try:
        runtime.require(new_session != old_session, 'fixture-reset-session-reused')
        runtime.build(new_session, target)
        runtime.http('GET', route, cookie=new_session)
    finally:
        runtime.http('POST', '/api/auth/logout', cookie=new_session, expect=(204,))
    return replacement


STAGE_READBACK = r"""
const fs = require('node:fs');
const { createHash, randomBytes } = require('node:crypto');
const http = require('node:http');
const path = require('node:path');
const [request, directory, appUrn, hostSource, preJournalIdentity] = process.argv.slice(1);
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const phases = new Set(['staged', 'target-ready', 'switching', 'prepared', 'activation-attempted',
                        'committing', 'rolling-back', 'rolled-back', 'commit-verified']);
const freshPhases = new Set(['allocating', 'prepared', 'baseline-intent', 'baselined']);
const freshSeeds = new Set(['pending', 'intent', 'ready']);
const urn = /^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,127}:[A-Za-z0-9_-][A-Za-z0-9_.-]{0,127}$/;

function readPrivate(location, limit) {
  if (fs.realpathSync(location) !== location) throw new Error();
  const fd = fs.openSync(location, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const before = fs.fstatSync(fd, {bigint: true});
    if (!before.isFile() || before.uid !== BigInt(process.getuid()) || (before.mode & 0o077n) ||
        before.nlink !== 1n || before.size <= 0n || before.size > BigInt(limit)) throw new Error();
    const bytes = fs.readFileSync(fd);
    const after = fs.fstatSync(fd, {bigint: true});
    const named = fs.lstatSync(location, {bigint: true});
    const equal = (a, b) => ['dev', 'ino', 'mode', 'uid', 'nlink', 'size', 'mtimeNs', 'ctimeNs'].every(key => a[key] === b[key]);
    if (BigInt(bytes.length) !== before.size || !equal(before, after) || !equal(before, named)) throw new Error();
    return bytes;
  } finally {
    fs.closeSync(fd);
  }
}
function directoryMount(location, expected) {
  if (fs.realpathSync(location) !== location) return null;
  const fd = fs.openSync(location, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
  try {
    const observed = fs.fstatSync(fd);
    if (observed.dev !== expected?.dev || observed.ino !== expected?.ino) return null;
    return fs.readFileSync('/proc/self/fdinfo/' + fd, 'utf8').match(/^mnt_id:\s+(\d+)$/m)?.[1] ?? null;
  } finally {
    fs.closeSync(fd);
  }
}
function publicationReadback(journal, staging) {
  if (journal.phase !== 'switching' || !['move-original', 'move-target', 'replace-env'].includes(journal.intent)) return {};
  const result = {publishIntent: journal.intent};
  try {
    const metadataParent = '/data/apps/' + journal.appUrn.split(':')[1];
    if (journal.metadata !== path.join(metadataParent, journal.appUrn.split(':')[0])) return result;
    const source = directoryMount(metadataParent, journal.metadataParent);
    const destination = directoryMount(staging, journal.stagingIdentity);
    if (source && destination) result.metadataRenameCrossesMount = source !== destination;
    const matches = (location, expected) => {
      const stat = fs.lstatSync(location, {throwIfNoEntry: false});
      return Boolean(stat?.isDirectory() && stat.dev === expected?.dev && stat.ino === expected?.ino);
    };
    result.originalMetadataLive = matches(journal.metadata, journal.originalIdentity);
    result.targetMetadataLive = matches(journal.metadata, journal.targetIdentity);
    result.originalMetadataRetained = matches(path.join(staging, 'previous-live'), journal.originalIdentity);
  } catch {}
  return result;
}
function freshBindReadback(journal, fresh) {
  const result = {pendingNamedAllocations: Object.values(fresh?.allocations ?? {}).filter(row => row?.phase !== 'created').length};
  const entries = journal.prepared?.entries;
  if (Array.isArray(entries)) {
    result.preparedDataRoot = entries.some(row => row?.name === 'data' && row?.directory === true);
    result.preparedDataEntryCount = entries.filter(row => typeof row?.name === 'string' &&
      (row.name === 'data' || row.name.startsWith('data/'))).length;
  }
  const pull = journal.freshPreparation?.pullPlan;
  const config = pull?.configuration;
  const services = config?.services;
  if (!services || typeof services !== 'object' || hash(JSON.stringify(config)) !== pull.sha256) return result;
  const mounts = services.web?.volumes;
  const expected = Array.isArray(mounts) && mounts.find(mount => mount?.target === '/ota-data');
  const [app, store] = journal.appUrn.split(':');
  result.frozenBind = {
    soleBind: Array.isArray(mounts) && mounts.length === 1 && expected?.type === 'bind',
    hasExpectedHostSource: expected?.source === hostSource,
    writable: expected?.type === 'bind' && expected?.read_only !== true,
    createsHostPath: expected?.bind?.create_host_path === true,
    soleActiveService: JSON.stringify(config['x-orbis-fresh-active-services']) === '["web"]',
  };
  try {
    const child = fs.lstatSync(path.join('/app-data', store, app, 'data'), {bigint: true});
    result.frozenBind.visibleDirectory = child.isDirectory() && !child.isSymbolicLink();
    result.frozenBind.visibleMode0777 = (child.mode & 0o7777n) === 0o777n;
  } catch (error) {
    result.frozenBind.visibleChildError = ['ENOENT', 'EACCES', 'ENOTDIR', 'ESTALE'].includes(error.code) ? error.code : 'other';
  }
  return result;
}
const canonical = value => {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (value !== null && typeof value === 'object') {
    return '{' + Object.keys(value).sort().map(key => JSON.stringify(key) + ':' + canonical(value[key])).join(',') + '}';
  }
  return JSON.stringify(value);
};
function hostSocketIdentity() {
  const directory = '/run/orbis';
  const parent = fs.lstatSync(directory, {bigint: true});
  const socket = fs.lstatSync(directory + '/host.sock', {bigint: true});
  const uid = BigInt(process.getuid());
  if (fs.realpathSync(directory) !== directory || !parent.isDirectory() || parent.uid !== uid || parent.mode & 0o022n ||
      !socket.isSocket() || socket.uid !== uid || socket.nlink !== 1n || socket.mode & 0o077n) return null;
  return [parent, socket].map(stat => [stat.dev, stat.ino, stat.uid, stat.gid, stat.mode, stat.ctimeNs].join(':')).join('/');
}
async function readStorageWitness(journal, expected, originRetention = false, comparison) {
  const result = {checked: false};
  const local = '/app-data/' + appUrn.split(':').reverse().join('/');
  const nonce = randomBytes(32).toString('hex');
  const payload = JSON.stringify({appUrn, nonce});
  try {
    if (expected) result.configuredHostSocketMatches = process.env.ORBIS_HOST_SOCKET === '/run/orbis/host.sock';
    if (process.env.ORBIS_HOST_SOCKET !== '/run/orbis/host.sock') return result;
    const socketIdentity = expected && hostSocketIdentity();
    if (expected) {
      result.hostSocketPolicyMatches = Boolean(socketIdentity);
      if (!socketIdentity) return result;
    }
    result.checked = true;
    const body = await new Promise((resolve, reject) => {
      const headers = {Host: 'orbis', 'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(payload), Connection: 'close'};
      if (originRetention) headers['X-Orbis-App-Storage-Retention'] = 'origin-v1';
      const req = http.request({socketPath: '/run/orbis/host.sock', path: '/v1/app-storage/observe', method: 'POST',
        signal: AbortSignal.timeout(expected ? 20_000 : 6_000), agent: false, headers}, res => {
        if (Number.isInteger(res.statusCode) && res.statusCode >= 100 && res.statusCode <= 599) result.hostStatus = res.statusCode;
        const length = res.headers['content-length'];
        if (res.statusCode !== 200 || res.headers['content-type'] !== 'application/json' ||
            typeof length !== 'string' || !/^[1-9][0-9]{0,4}$/.test(length) || Number(length) > 16384) {
          res.destroy();
          reject(new Error());
          return;
        }
        const chunks = [];
        let size = 0;
        res.on('data', part => {
          size += part.length;
          if (size > Number(length)) {
            res.destroy();
            reject(new Error());
          } else chunks.push(part);
        });
        res.once('error', reject);
        res.once('aborted', reject);
        res.once('end', () => size === Number(length) ? resolve(Buffer.concat(chunks)) : reject(new Error()));
      });
      req.once('error', reject);
      req.end(payload);
    });
    if (expected) {
      result.hostSocketUnchanged = socketIdentity === hostSocketIdentity();
      if (!result.hostSocketUnchanged) return result;
    }
    const {bindingSha256, ...observed} = JSON.parse(new TextDecoder('utf-8', {fatal: true}).decode(body));
    const schema = 'orbis.app-storage-observation.v1';
    result.metadataBound = observed.schema === schema && observed.appUrn === appUrn && observed.nonce === nonce &&
      hash(schema + '\n' + canonical(observed)) === bindingSha256;
    if (!result.metadataBound) return result;
    const {nonce: _nonce, ...stable} = observed;
    comparison?.push(canonical(stable));
    if (expected) {
      const current = observed.controller;
      result.activeControllerMatches = current?.id === expected.active.id && current?.imageId === expected.active.imageId &&
        current?.startedAt === expected.active.startedAt;
      result.hostBasePathMatches = observed.hostBasePath === path.dirname(path.dirname(path.dirname(hostSource)));
      result.retentionFieldPresent = Object.hasOwn(observed, 'retainedOriginControllers');
      const retained = observed.retainedOriginControllers;
      if (Array.isArray(retained) && retained.length <= 32) {
        result.retainedCount = retained.length;
        if (expected.prior) result.exactRetainedPriorMatches = canonical(retained) === canonical([expected.prior]);
      }
    }
    result.hostPathMatches = observed.hostPath === path.dirname(hostSource);
    const {device, inode, uid, gid, mode} = observed.directory;
    const directory = fs.lstatSync(local, {bigint: true});
    result.directoryMatches = observed.containerPath === local && directory.isDirectory() && device === String(directory.dev) &&
      inode === String(directory.ino) && uid === Number(directory.uid) && gid === Number(directory.gid) && mode === Number(directory.mode & 0o7777n);
    const socket = fs.lstatSync('/var/run/docker.sock', {bigint: true});
    result.engineSocketMatches = socket.isSocket() && observed.dockerSocket.device === String(socket.dev) &&
      observed.dockerSocket.inode === String(socket.ino);
    if (expected) {
      const socketParent = fs.realpathSync('/var/run');
      result.engineSocketPolicyMatches = socket.isSocket() && socket.uid === 0n && socket.nlink === 1n &&
        !(socket.mode & 0o007n) && (socketParent === '/var/run' || socketParent === '/run');
      result.directoryPathMatches = fs.realpathSync(local) === local;
      const entries = fs.opendirSync(local);
      try {
        result.directoryEmpty = entries.readSync() === null;
      } finally {
        entries.closeSync();
      }
    }
    if (!journal) return result;
    const retained = hash(JSON.stringify({appUrn: observed.appUrn, daemonSha256: observed.daemonSha256,
      dockerSocket: observed.dockerSocket, hostBasePath: observed.hostBasePath, hostPath: observed.hostPath,
      containerPath: observed.containerPath, directory: observed.directory, mountTablesSha256: observed.mountTablesSha256}));
    result.preparationStorageMatches = retained === journal.freshPreparation?.storageSha256;
    result.allocationStorageMatches = retained === journal.freshInstall?.storageSha256;
  } catch (error) {
    if (!result.hostStatus) result.transport = ['ABORT_ERR', 'ECONNREFUSED', 'ECONNRESET', 'ENOENT', 'EACCES', 'ETIMEDOUT'].includes(error.code) ? error.code : 'unavailable';
  }
  return result;
}
async function readStage() {
let guardMissing = false;
try {
  if (!uuid.test(request) || !urn.test(appUrn) || !path.isAbsolute(directory) || path.normalize(directory) !== directory) throw new Error();
  const guardFile = path.join(directory, hash(appUrn) + '.update.json');
  let bytes;
  try {
    bytes = readPrivate(guardFile, 64 * 1024);
  } catch (error) {
    if (preJournalIdentity && error.code === 'ENOENT') guardMissing = !fs.lstatSync(guardFile, {throwIfNoEntry: false});
    throw error;
  }
  const guard = JSON.parse(bytes);
  if (guard.version !== 2 || guard.appUrn !== appUrn || guard.requestId !== request ||
      !uuid.test(guard.id) || !phases.has(guard.phase)) throw new Error();
  const staging = path.join(directory, 'update-' + guard.id);
  const body = readPrivate(path.join(staging, 'journal.json'), 4 * 1024 * 1024);
  const journal = JSON.parse(body);
  if (hash(body) !== guard.journalSha256 || !bytes.equals(readPrivate(guardFile, 64 * 1024)) ||
      !['version', 'id', 'appUrn', 'requestId', 'phase', 'revision'].every(key => guard[key] === journal[key])) throw new Error();
  const fresh = journal.freshInstall;
  if (fresh && (!freshPhases.has(fresh.phase) || typeof fresh.createAttempted !== 'boolean' ||
      !Array.isArray(fresh.containers) || fresh.containers.length > 256)) throw new Error();
  const imageId = journal.pulledImages?.imageIds?.web;
  const binding = /^sha256:[a-f0-9]{64}$/.test(imageId) ? {stageId: guard.id, imageId} : null;
  const freshDetails = fresh ? {freshPhase: fresh.phase, createAttempted: fresh.createAttempted,
    recordedContainers: fresh.containers.length, pinnedImages: Boolean(fresh.imagePinsSha256),
    freshSeed: freshSeeds.has(fresh.seed) ? fresh.seed : 'unobserved'} : {};
  const freshPlan = journal.freshPreparation ? {
    freshContextRecorded: journal.context?.purpose === 'fresh-install',
    pulledImagesRecorded: Boolean(binding),
    ...freshBindReadback(journal, fresh),
  } : {};
  const beforeAllocation = !fresh && guard.phase === 'target-ready' &&
    freshPlan.freshContextRecorded && freshPlan.pulledImagesRecorded;
  const beforeCreation = fresh?.phase === 'allocating' && !fresh.createAttempted;
  const witness = beforeAllocation || beforeCreation ?
    {storageWitnessReadback: await readStorageWitness(journal)} : {};
  if (!bytes.equals(readPrivate(guardFile, 64 * 1024))) throw new Error();
  process.stdout.write(JSON.stringify({readback: 'bound', stage: guard.phase,
    ...freshDetails, ...freshPlan, ...witness, binding, ...publicationReadback(journal, staging)}));
} catch (error) {
  const result = {readback: error.code === 'ENOENT' ? 'absent' : 'unverified'};
  if (guardMissing) {
    const expected = JSON.parse(preJournalIdentity);
    const comparison = [];
    result.preJournalStorageWitness = {
      legacy: await readStorageWitness(null, expected),
      originV1: await readStorageWitness(null, expected, true, comparison),
    };
    if (!expected.prior) {
      result.preJournalStorageWitness.repeatedOriginV1 = await readStorageWitness(null, expected, true, comparison);
      if (comparison.length === 2) result.preJournalStorageWitness.originV1BindingUnchanged = comparison[0] === comparison[1];
    }
  }
  process.stdout.write(JSON.stringify(result));
}
}
void readStage();
"""


def package_info(app, version):
    return {'id': app, 'name': 'CLI update probe', 'version': f'{version}.0.0', 'tipi_version': version,
            'available': True, 'port': 3000, 'author': 'Orbis', 'source': 'https://app-fixture.invalid',
            'short_desc': 'Disposable app update fixture', 'categories': ['utilities'], 'form_fields': []}


def write_package(worktree, app, version, image, token, *, network_probe=False):
    package = worktree / 'apps' / app
    package.mkdir(parents=True, exist_ok=True)
    info = package_info(app, version)
    # Only revision one can create the marker. Revision two must read the
    # original bytes and fail if the update discarded their data directory.
    marker = '/ota-data/marker'
    program = "const f=require('node:fs');"
    if version == 1:
        program += f"if(!f.existsSync('{marker}'))f.writeFileSync('{marker}','{token}',{{flag:'wx'}});"
    program += f"if(f.readFileSync('{marker}','utf8')!=='{token}')process.exit(1);setInterval(()=>{{}},1000);"
    if network_probe:
        program += ("require('node:http').createServer((request,response)=>{"
                    f"if(request.url==='/fixture-marker')response.end(f.readFileSync('{marker}'));"
                    "else {response.statusCode=404;response.end()}}).listen(3000,'0.0.0.0');")
    compose = {'x-runtipi': {'schema_version': 2}, 'services': {'web': {
        'image': image, 'entrypoint': ['node', '-e'], 'command': [program], 'network_mode': 'none',
        'restart': 'no', 'healthcheck': {'disable': True}, 'volumes': ['${APP_DATA_DIR}/data:/ota-data'],
        'labels': {'io.orbis.cli-update-revision': str(version)},
        'x-runtipi': {'is_main': True, 'internal_port': 3000},
    }}}
    if network_probe:
        del compose['services']['web']['network_mode']
    for name, value in (('config.json', info), ('docker-compose.yml', compose)):
        (package / name).write_text(json.dumps(value, sort_keys=True) + '\n', encoding='utf-8')


def write_package_with_icon(worktree, app, version, image, token):
    write_package(worktree, app, version, image, token, network_probe=True)
    metadata = worktree / 'apps' / app / 'metadata'
    metadata.mkdir(exist_ok=True)
    (metadata / 'icon.png').write_bytes(FIXTURE_ICON)


def verify_installed_catalogue_icon(runtime, cookie):
    route = '/api/marketplace/apps/' + quote(URN, safe='') + '/image'
    headers = {'Accept': 'image/png', 'Accept-Encoding': 'identity',
               'Origin': f'http://127.0.0.1:{runtime.PORT}', **runtime.dashboard_session_headers(cookie)}
    digest = sha256(FIXTURE_ICON).hexdigest()
    try:
        with closing(HTTPConnection('127.0.0.1', runtime.PORT, timeout=8)) as connection:
            connection.request('GET', route, headers=headers)
            response = connection.getresponse()
            status = response.status
            mime = (response.getheader('Content-Type') or '').split(';', 1)[0].strip().lower()
            etag = response.getheader('ETag')
            cache = {item.strip().lower() for item in (response.getheader('Cache-Control') or '').split(',')}
            ages = [item.removeprefix('max-age=') for item in cache if item.startswith('max-age=')]
            body = response.read(len(FIXTURE_ICON) + 1)
        if status != 200 or body != FIXTURE_ICON or mime != 'image/png':
            raise runtime.Refused('paired-store-icon-body-refused', pairedStoreIconColdStatus=status)
        runtime.require(etag == f'"{digest}"' and 'public' in cache and not cache & {'private', 'no-store', 'no-cache'}
                        and ages in (['3600'], ['86400']), 'paired-store-icon-cache-refused')
        with closing(HTTPConnection('127.0.0.1', runtime.PORT, timeout=8)) as connection:
            connection.request('GET', route, headers={**headers, 'If-None-Match': etag})
            conditional = connection.getresponse()
            if conditional.status != 304 or conditional.getheader('ETag') != etag or conditional.read(1):
                raise runtime.Refused('paired-store-icon-revalidation-refused', pairedStoreIconConditionalStatus=conditional.status)
    except (HTTPException, OSError) as exc:
        raise runtime.Refused('paired-store-icon-transport-refused') from exc
    return {'coldStatus': 200, 'warmConditionalStatus': 304, 'mime': mime, 'bytes': len(body),
            'sha256': digest, 'publicMaxAgeSeconds': int(ages[0])}


def git_commit(run, worktree, app, version, image, token, package_writer):
    package_writer(worktree, app, version, image, token)
    git = ['/usr/bin/git', '-C', str(worktree), '-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgSign=false']
    run(git + ['add', '--', f'apps/{app}'])
    run(git + ['-c', 'user.name=Orbis fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', f'App revision {version}'])
    return run(git + ['rev-parse', 'HEAD'])


def fixture_catalogue(run, directory, app, source_image, target_image, token, package_writer=write_package):
    directory.mkdir(mode=0o700)
    worktree = directory / 'catalogue-work'
    repositories = directory / 'served'
    repositories.mkdir(mode=0o700)
    bare = repositories / f'{STORE}.git'
    git = ['/usr/bin/git', '-c', 'init.templateDir=']
    run(git + ['init', '--initial-branch=main', str(worktree)])
    run(git + ['init', '--initial-branch=main', '--bare', str(bare)])
    revisions = [git_commit(run, worktree, app, version, image, token, package_writer)
                 for version, image in ((1, source_image), (2, target_image))]
    return worktree, bare, revisions


def publish_revision(run, worktree, bare, revision):
    run(['/usr/bin/git', '-C', str(worktree), '-c', 'core.hooksPath=/dev/null', 'push', str(bare), f'{revision}:refs/heads/main'])


def task_evidence(runtime, row, action):
    status, phase = row.get('status'), row.get('phase')
    details = runtime.fixture_app_failure(status, started_at=row.get('startedAt') or row.get('createdAt')).evidence
    return {'cliAppAction': action,
            'cliAppTaskStatus': status if isinstance(status, str) and status in TASK_STATUSES else 'unrecognized',
            'cliAppTaskPhase': phase if isinstance(phase, str) and phase in TASK_PHASES else None, **details}


def direct_storage_inventory(runtime, controller, urn, app_path):
    # This is a bounded snapshot after the failure, never a storage admission decision.
    result = {}

    def listed():
        values = runtime.run(runtime.DOCKER + ['ps', '-aq', '--no-trunc'], timeout=5).splitlines()
        runtime.require(0 < len(values) <= 32 and len(set(values)) == len(values)
                        and all(re.fullmatch(r'[a-f0-9]{64}', item) for item in values), 'diagnostic-engine-list-refused')
        return set(values)

    try:
        initial = listed()
        fields = ('{"id":{{json .Id}},"mounts":{{json .Mounts}},'
                  '"project":{{json (index .Config.Labels "com.docker.compose.project")}}}')
        lines = runtime.run(runtime.DOCKER + ['inspect', '--type=container', '--format', fields, *sorted(initial)],
                            allowed=(0, 1), timeout=8).splitlines()
        observed = {row['id']: row for row in map(json.loads, lines)}
        runtime.require(len(observed) == len(lines) and observed.keys() <= initial, 'diagnostic-engine-inspect-refused')
        result.update(listedCount=len(initial), listedContainerMissingAtInspect=observed.keys() != initial,
                      containerSetUnchanged=listed() == initial, activeControllerPresent=controller in observed,
                      unownedProjectContainer=any(row['project'] == urn.replace(':', '_') for row in observed.values()))
        if observed.keys() == initial:
            runtime.require(all(type(row['mounts']) is list and len(row['mounts']) <= 256 for row in observed.values()),
                            'diagnostic-engine-mounts-refused')
            other_mounts = [Path(mount['Source']) for identifier, row in observed.items() if identifier != controller
                            for mount in row['mounts'] if mount.get('Type') == 'bind' and mount.get('RW') is True]
            result['otherWritableBindOverlapsExpectedAppPath'] = any(
                not mount.is_absolute() or mount == app_path or mount in app_path.parents or app_path in mount.parents
                for mount in other_mounts)
    except (runtime.Refused, OSError, ValueError, TypeError, KeyError, AttributeError, subprocess.SubprocessError):
        result['readbackUnavailable'] = True
    return result


def app_stage_readback(runtime, request, urn, retained=None, *, direct_witness=False):
    app, store = urn.split(':', 1)
    source = runtime.ROOT / 'app-data' / store / app / 'data'
    try:
        container, arguments = 'runtipi', []
        if retained is not None:
            current, prior = retained
            container = current['id']

            def identity(row):
                return {'id': row['id'], 'imageId': row['image'], 'startedAt': row['startedAt']}

            arguments.append(json.dumps({'active': identity(current),
                'prior': {**identity(prior), 'finishedAt': prior['finishedAt']}}))
        elif direct_witness:
            fields = ('{"id":{{json .Id}},"imageId":{{json .Image}},"startedAt":{{json .State.StartedAt}},'
                      '"running":{{json .State.Running}}}')
            active = json.loads(runtime.run(runtime.DOCKER + ['inspect', '--type=container', '--format', fields, container], timeout=5))
            runtime.require(type(active) is dict and active.pop('running', None) is True and re.fullmatch(r'[a-f0-9]{64}', active['id'])
                            and re.fullmatch(r'sha256:[a-f0-9]{64}', active['imageId'])
                            and 0 < len(active['startedAt']) <= 128, 'diagnostic-active-controller-refused')
            container = active['id']
            arguments.append(json.dumps({'active': active}))
        output = runtime.run(runtime.DOCKER + ['exec', container, 'node', '-e', STAGE_READBACK, request,
            '/data/state/time-machine/image-pins', urn, str(source), *arguments],
            timeout=65 if direct_witness else 50 if retained else 12)
        evidence = json.loads(output)
    except (runtime.Refused, OSError, ValueError, TypeError, KeyError, subprocess.SubprocessError):
        evidence = {'readback': 'unavailable'}
    binding = evidence.pop('binding', None)
    try:
        if direct_witness and 'preJournalStorageWitness' in evidence:
            evidence['postFailureEngineInventory'] = direct_storage_inventory(runtime, container, urn, source.parent)
        if retained and 'preJournalStorageWitness' in evidence:
            app_path = source.parent
            expected_bind = {'Type': 'bind', 'Source': str(app_path.parent.parent), 'Destination': '/app-data', 'RW': True}
            other = [Path(mount['Source']) for mount in retained[1]['mounts'] if mount.get('Type') == 'bind'
                     and mount.get('RW') is True and not all(mount.get(key) == value for key, value in expected_bind.items())]
            evidence['preJournalStorageWitness']['priorOtherWritableBindOverlaps'] = any(
                item == app_path or item in app_path.parents or app_path in item.parents for item in other)
        states = runtime.run(runtime.DOCKER + ['ps', '-a', '--filter', f'label=runtipi.appurn={urn}',
                             '--format', '{{.State}}'], timeout=10).splitlines()
        if len(states) <= 256 and all(row in ('created', 'running', 'exited', 'dead', 'paused', 'restarting', 'removing') for row in states):
            evidence['observedContainerStates'] = {state: states.count(state) for state in sorted(set(states))}
        if binding is not None and 0 < len(states) <= 8 and 'freshPhase' not in evidence:
            ids = runtime.run(runtime.DOCKER + ['ps', '-aq', '--no-trunc',
                '--filter', f'label=runtipi.appurn={urn}'], timeout=10).splitlines()
            if len(ids) == len(states) and all(re.fullmatch(r'[a-f0-9]{64}', item) for item in ids):
                fields = ('{"image":{{json .Image}},"state":{{json .State.Status}},'
                          '"exit":{{json .State.ExitCode}},'
                          '"stage":{{json (index .Config.Labels "io.orbis.app-update.stage")}},'
                          '"engineError":{{if .State.Error}}true{{else}}false{{end}}}')
                observed = runtime.run(runtime.DOCKER + ['inspect', '--format', fields, *ids], timeout=10)
                containers = [json.loads(line) for line in observed.splitlines()]
                evidence['updateContainerChecks'] = [{
                    'targetImage': item['image'] == binding['imageId'],
                    'targetStage': item['stage'] == binding['stageId'],
                    'state': item['state'] if item['state'] in states else 'unverified',
                    'exitCode': item['exit'] if type(item['exit']) is int and 0 <= item['exit'] <= 255 else None,
                    'engineError': item['engineError'] is True,
                } for item in containers]
        if binding is not None and 'freshPhase' in evidence and states == ['created']:
            containers = runtime.run(runtime.DOCKER + ['ps', '-aq', '--no-trunc',
                '--filter', f'label=runtipi.appurn={urn}'], timeout=10)
            if re.fullmatch(r'[a-f0-9]{64}', containers):
                observed = json.loads(runtime.run(runtime.DOCKER + ['inspect', '--format', '{{json .}}', containers], timeout=10))
                state, labels = observed['State'], observed['Config']['Labels']
                mounts = observed['Mounts']
                project_states = runtime.run(runtime.DOCKER + ['ps', '-a', '--filter',
                    f'label=com.docker.compose.project={urn.replace(":", "_")}', '--format', '{{.State}}'], timeout=10).splitlines()
                evidence['projectHasOnlyFixtureContainer'] = project_states == ['created']
                try:
                    info = source.lstat()
                    evidence['hostBindChild'] = {'directory': stat.S_ISDIR(info.st_mode), 'mode0777': stat.S_IMODE(info.st_mode) == 0o777}
                except OSError as error:
                    evidence['hostBindChild'] = {'error': errno.errorcode[error.errno]
                        if error.errno in (errno.ENOENT, errno.EACCES, errno.ENOTDIR, errno.ESTALE) else 'other'}
                image = json.loads(runtime.run(runtime.DOCKER + ['image', 'inspect', '--format', '{{json .Config.Volumes}}',
                                                  binding['imageId']], timeout=10))
                evidence['createdContainerChecks'] = {
                    'ownedProject': labels.get('com.docker.compose.project') == urn.replace(':', '_'),
                    'service': labels.get('com.docker.compose.service') == 'web',
                    'managed': labels.get('runtipi.managed') == 'true',
                    'stage': labels.get('io.orbis.app-update.stage') == binding['stageId'],
                    'image': observed['Image'] == binding['imageId'],
                    'stopped': state['Pid'] == 0 and all(state[key] is False for key in ('Running', 'Paused', 'Restarting', 'Dead')),
                    'neverStarted': bool(re.fullmatch(r'0001-01-01T00:00:00(?:\.0+)?Z', state['StartedAt'])),
                    'dataMount': any(item.get('Type') == 'bind' and item.get('Destination') == '/ota-data'
                                     and item.get('Source') == str(source) and item.get('RW') is True for item in mounts),
                    'mountCount': len(mounts),
                    'imageVolumeCount': len(image or {}),
                }
    except (runtime.Refused, OSError, ValueError, TypeError, KeyError):
        pass
    return evidence


def one_task(runtime, cookie, request, action, urn):
    runtime.require(type(request) is str and re.fullmatch(r'[0-9a-f-]{36}', request)
                    and str(uuid.UUID(request, version=4)) == request, 'cli-update-task-identity-refused')
    deadline = time.monotonic() + 120
    while time.monotonic() < deadline:
        tasks, _ = runtime.http('GET', '/api/tasks', cookie=cookie)
        rows = [task for task in tasks['tasks'] if task['id'] == request]
        if rows:
            runtime.require(len(rows) == 1 and rows[0]['appUrn'] == urn and rows[0]['action'] == action,
                            'cli-update-task-binding-refused')
            if rows[0]['status'] == 'succeeded':
                return
            if rows[0]['status'] not in ('queued', 'running', 'unconfirmed'):
                raise runtime.Refused('cli-update-task-did-not-succeed', **task_evidence(runtime, rows[0], action))
        time.sleep(0.5)
    raise runtime.Refused('cli-update-task-not-observed', cliAppAction=action)


def deployment(runtime, cookie, urn, version, latest, image, token):
    selected, _ = runtime.http('GET', '/api/apps/' + quote(urn, safe=''), cookie=cookie)
    runtime.require(selected['app']['version'] == version and selected['app']['status'] == 'running'
                    and selected['info']['version'] == f'{version}.0.0'
                    and selected['metadata']['latestVersion'] == latest, 'cli-update-version-or-state-refused')
    containers = runtime.run(runtime.DOCKER + ['ps', '-q', '--no-trunc', '--filter', f'label=runtipi.appurn={urn}'])
    runtime.require(re.fullmatch(r'[a-f0-9]{64}', containers), 'cli-update-active-container-refused')
    # Orbis resolves the registry reference before starting the frozen Compose plan.
    image_fields = '{"id":{{json .Id}},"digests":{{json .RepoDigests}}}'
    expected = json.loads(runtime.run(runtime.DOCKER + ['image', 'inspect', '--format', image_fields, image]))
    expected_id = expected.get('id')
    repo_digests = expected.get('digests')
    runtime.require(isinstance(expected_id, str) and re.fullmatch(r'sha256:[a-f0-9]{64}', expected_id)
                    and isinstance(repo_digests, list) and image in repo_digests, 'cli-update-expected-image-refused')
    fields = '{{json .Image}} {{json .State.Running}} {{json (index .Config.Labels "io.orbis.cli-update-revision")}}'
    inspected = runtime.run(runtime.DOCKER + ['inspect', '--format', fields, containers])
    runtime.require(inspected == f'"{expected_id}" true "{version}"', 'cli-update-runtime-image-refused')
    marker = runtime.run(runtime.DOCKER + ['exec', containers, 'cat', '/ota-data/marker'])
    runtime.require(marker == token, 'cli-update-original-marker-refused')
    return containers


def cli_update_job(runtime, cookie, urn):
    before, _ = runtime.http('GET', '/api/tasks', cookie=cookie)
    old_ids = {item['id'] for item in before['tasks']}
    try:
        output = runtime.run(runtime.DOCKER + ['exec', 'runtipi', 'orbis-cli', 'app', 'update', urn],
                             timeout=240, code='installed-cli-app-update-refused')
    except runtime.Refused as error:
        details = {'cliAppAction': 'update'}
        try:
            tasks, _ = runtime.http('GET', '/api/tasks', cookie=cookie)
            rows = [item for item in tasks['tasks'] if item['id'] not in old_ids
                    and item['appUrn'] == urn and item['action'] == 'update']
            if len(rows) == 1:
                details = task_evidence(runtime, rows[0], 'update')
                request = rows[0].get('id')
                if isinstance(request, str) and re.fullmatch(r'[a-f0-9-]{36}', request):
                    details['cliUpdateStage'] = app_stage_readback(runtime, request, urn)
        except (runtime.Refused, KeyError, TypeError):
            pass
        raise runtime.Refused(str(error), **details) from None
    jobs = re.findall(r'^App update accepted for ' + re.escape(urn) + r' \(([a-f0-9-]{36})\)\.$', output, re.M)
    runtime.require(len(jobs) == 1 and jobs[0] not in old_ids
                    and output.splitlines()[-1] == f'App update completed for {urn}.', 'cli-update-terminal-output-refused')
    one_task(runtime, cookie, jobs[0], 'update', urn)


INSTALL_FAILURES = {
    'The app storage binding could not be verified.': 'storage-witness',
    'Fresh app storage could not be verified. Existing data and the saved install were kept.': 'fresh-storage',
    'This app update needs recovery. Its saved files and operation records were kept.': 'staged-publication',
    'The committed app installation could not be verified.': 'install-commit',
    'The app install outcome could not be recorded. Review the app before retrying.': 'install-settlement',
    'Docker Compose could not activate the staged app.': 'compose-activation',
}


def install_failure_event(stream, urn):
    for _ in range(128):
        line = stream.readline(8193)
        if not line or len(line) > 8192:
            break
        if not line.startswith(b'data:'):
            continue
        event = json.loads(line[5:])
        if isinstance(event, dict) and (event.get('appUrn'), event.get('event')) == (urn, 'install_error'):
            message = event.get('error')
            return INSTALL_FAILURES.get(message, 'other') if isinstance(message, str) else 'other'
    return 'unobserved'


def seed_and_update(runtime, cookie, worktree, bare, revisions, source_image, target_image, token, *, retained=None):
    store, _ = runtime.http('POST', '/api/marketplace/create', body={'name': STORE, 'url': STORE_URL}, cookie=cookie,
                            expect=(200, 201), timeout=60)
    runtime.require(store.get('slug') == STORE and store.get('url') == STORE_URL and store.get('enabled') is True,
                    'cli-update-catalogue-source-refused')
    with closing(HTTPConnection('127.0.0.1', runtime.PORT, timeout=5)) as connection:
        stream = None
        try:
            headers = {'Accept': 'text/event-stream', 'Origin': f'http://127.0.0.1:{runtime.PORT}',
                       **runtime.dashboard_session_headers(cookie)}
            connection.request('GET', '/api/sse/app', headers=headers)
            response = connection.getresponse()
            if response.status == 200 and response.getheader('Content-Type', '').startswith('text/event-stream'):
                stream = response
        except (OSError, HTTPException):
            pass
        installed, _ = runtime.http('POST', '/api/app-lifecycle/' + quote(URN, safe='') + '/install',
                                    body={'skipPull': True, 'openPort': False, 'exposed': False, 'exposedLocal': False, 'maxBackups': 2},
                                    cookie=cookie, expect=(200, 201, 202))
        try:
            one_task(runtime, cookie, installed['requestId'], 'install', URN)
        except runtime.Refused as error:
            if error.evidence.get('cliAppAction') == 'install':
                try:
                    error.evidence['cliInstallFailureClass'] = install_failure_event(stream, URN) if stream else 'unavailable'
                except (OSError, HTTPException, ValueError):
                    error.evidence['cliInstallFailureClass'] = 'unavailable'
                diagnose = (error.evidence.get('cliAppTaskPhase') == 'preparing'
                            and error.evidence['cliInstallFailureClass'] == 'storage-witness')
                error.evidence['cliInstallStage'] = app_stage_readback(
                    runtime, installed['requestId'], URN, retained if diagnose else None,
                    direct_witness=diagnose and retained is None)
            raise
    original = deployment(runtime, cookie, URN, 1, 1, source_image, token)
    return update_deployment(runtime, cookie, URN, worktree, bare, revisions[1], source_image, target_image, token, original)


def refresh_catalogue(runtime, cookie):
    updated, _ = runtime.http('POST', '/api/marketplace/pull', cookie=cookie, expect=(200, 201), timeout=90)
    runtime.require(updated.get('success') is True, 'cli-update-catalogue-refresh-refused')


def update_deployment(runtime, cookie, urn, worktree, bare, revision, source_image, target_image, token, original):
    publish_revision(runtime.run, worktree, bare, revision)
    refresh_catalogue(runtime, cookie)
    runtime.require(deployment(runtime, cookie, urn, 1, 2, source_image, token) == original,
                    'cli-update-catalogue-refresh-changed-deployment')
    backups_route = '/api/backups/' + quote(urn, safe='')
    before, _ = runtime.http('GET', backups_route, cookie=cookie)
    cli_update_job(runtime, cookie, urn)
    active = deployment(runtime, cookie, urn, 2, 2, target_image, token)
    runtime.require(active != original, 'cli-update-did-not-replace-container')
    after, _ = runtime.http('GET', backups_route, cookie=cookie)
    old_ids = {item['id'] for item in before['data']}
    added = [item for item in after['data'] if item['id'] not in old_ids]
    runtime.require(after['total'] == before['total'] + 1 and len(added) == 1 and added[0]['size'] > 0,
                    'cli-update-default-backup-refused')
    return active


def git_server_image(runtime, target_image):
    # The Alpine product image only needs Git as a client. Put git-http-backend
    # in a disposable fixture image with an otherwise empty build context.
    context = runtime.WORK / 'catalogue-server-image'
    context.mkdir(mode=0o700)
    (context / 'Dockerfile').write_text(f'FROM {target_image}\nRUN apk add --no-cache git-daemon\n', encoding='ascii')
    image = runtime.run(runtime.DOCKER + ['build', '--quiet', '--pull=false', str(context)], timeout=120,
                        code='cli-update-catalogue-image-refused')
    runtime.require(re.fullmatch(r'sha256:[a-f0-9]{64}', image), 'cli-update-catalogue-image-identity-refused')
    return image


def installed_cli_update(runtime, cookie, source, target):
    runtime.require(runtime.source_pin(target) == source and source[1] == target[1] and source[2] != target[2],
                    'cli-update-release-pair-refused')
    exercise_catalogue_update(runtime, cookie, source, target)


def exercise_catalogue_update(runtime, cookie, source, target):
    # Both callers select their exact release pair before reaching the isolated Store.
    runtime.require(source[2] != target[2], 'cli-update-images-must-differ')
    token = secrets.token_hex(12)
    source_image, target_image = (f'{runtime.IMAGE}@{pin[2]}' for pin in (source, target))
    with catalogue_fixture(runtime, APP, source_image, target_image, token) as (worktree, bare, revisions):
        seed_and_update(runtime, cookie, worktree, bare, revisions, source_image, target_image, token)


def paired_origin_snapshot(runtime, origin):
    refuse = 'paired-store-origin-retention-refused'
    runtime.require(type(origin) is dict and all(
        type(origin.get(key)) is str and re.fullmatch(r'[a-f0-9]{64}', origin[key])
        for key in ('operationId', 'mainId', 'priorId')) and origin['mainId'] != origin['priorId'], refuse)
    fields = ('{"id":{{json .Id}},"name":{{json .Name}},"image":{{json .Image}},'
              '"running":{{json .State.Running}},"status":{{json .State.Status}},"pid":{{json .State.Pid}},'
              '"startedAt":{{json .State.StartedAt}},"finishedAt":{{json .State.FinishedAt}},'
              '"policy":{{json .HostConfig.RestartPolicy}},"mounts":{{json .Mounts}}}')
    lines = runtime.run(runtime.DOCKER + ['inspect', '--type', 'container', '--format', fields,
                                        origin['mainId'], origin['priorId']], code=refuse).splitlines()
    runtime.require(len(lines) == 2, refuse)
    current, prior = map(json.loads, lines)
    prior_name = '/runtipi-origin-prior-' + origin['operationId'][:32]
    runtime.require(current['id'] == origin['mainId'] and current['name'] == '/runtipi'
                    and current['running'] is True and current['status'] == 'running' and current['pid'] > 0
                    and re.fullmatch(r'sha256:[a-f0-9]{64}', current['image']) and current['image'] == prior['image']
                    and prior['id'] == origin['priorId'] and prior['name'] == prior_name
                    and prior['running'] is False and prior['status'] == 'exited' and prior['pid'] == 0
                    and prior['policy'] in ({'Name': 'no', 'MaximumRetryCount': 0}, {'Name': '', 'MaximumRetryCount': 0}), refuse)
    sources = [[mount['Source'] for mount in item['mounts'] if mount.get('Type') == 'bind'
                and mount.get('Destination') == '/app-data' and mount.get('RW') is True] for item in (current, prior)]
    runtime.require(len(sources[0]) == 1 and sources[0] == sources[1] and Path(sources[0][0]).is_absolute(), refuse)
    # Docker inspect can enumerate the same mount table in a different order.
    for item in (current, prior):
        item['mounts'].sort(key=lambda mount: json.dumps(mount, sort_keys=True))
    return current, prior


NETWORK_PROBE = r"""
const net=require('node:net'), http=require('node:http');
const {targets,url,marker}=JSON.parse(process.argv[1]);
function connect([host,port]) {
  return new Promise(resolve=>{
    const socket=net.createConnection({host,port,timeout:1500});
    const finish=outcome=>{socket.destroy();resolve(outcome)};
    socket.once('connect',()=>finish('connected'));
    socket.once('timeout',()=>finish('denied'));
    socket.once('error',error=>finish(['ECONNREFUSED','EHOSTUNREACH','ENETUNREACH','ETIMEDOUT'].includes(error.code)?'denied':'unknown'));
  });
}
const request=new Promise(resolve=>{
  if (!url) return resolve(null);
  const req=http.get(url,{timeout:2500},res=>{
    let body='';
    res.setEncoding('utf8');
    res.on('data',piece=>{body+=piece;if(body.length>1024){req.destroy();resolve(false)}});
    res.on('end',()=>resolve(res.statusCode===200&&(marker===null||body===marker)));
  });
  req.once('timeout',()=>{req.destroy();resolve(false)});
  req.once('error',()=>resolve(false));
});
Promise.all([Promise.all(targets.map(connect)),request]).then(([tcp,http])=>console.log(JSON.stringify({tcp,http})));
"""


def paired_app_isolation(runtime, controller, app, token):
    refusal = 'paired-store-management-isolation-refused'
    main, core = 'runtipi_tipi_main_network', 'runtipi_tipi_core_network'
    fields = ('[{{json .Id}},{{json .State.Running}},{{json .NetworkSettings.Networks}},'
              '{{json .HostConfig.PortBindings}},{{json (index .Config.Labels "runtipi.appurn")}},'
              '{{json (index .Config.Labels "runtipi.managed")}}]')
    try:
        rows = runtime.run(runtime.DOCKER + ['inspect', '--type', 'container', '--format', fields,
                                            controller, app, 'runtipi-reverse-proxy', 'runtipi-db', 'runtipi-queue'], code=refusal)
        current, fixture, proxy, postgres, queue = map(json.loads, rows.splitlines())
        peers = (postgres, queue)
    except runtime.Refused:
        rows = runtime.run(runtime.DOCKER + ['inspect', '--type', 'container', '--format', fields,
                                            controller, app, 'runtipi-reverse-proxy', 'runtipi-db'], code=refusal)
        current, fixture, proxy, postgres = map(json.loads, rows.splitlines())
        queue = None
        peers = (postgres,)
    runtime.require(len({row[0] for row in (current, fixture, proxy, *peers)}) == 3 + len(peers)
                    and all(row[1] is True for row in (current, fixture, proxy, *peers))
                    and current[0] == controller and fixture[0] == app and not fixture[3] and fixture[4:] == [URN, 'true']
                    and set(current[2]) == {main, core} and set(fixture[2]) == set(proxy[2]) == {main}
                    and all(set(row[2]) == {core} and not row[3] for row in peers), refusal)
    runtime.require(all(row[2][main]['NetworkID'] == current[2][main]['NetworkID'] for row in (fixture, proxy))
                    and all(row[2][core]['NetworkID'] == current[2][core]['NetworkID'] for row in peers)
                    and current[2][core]['NetworkID'] != current[2][main]['NetworkID']
                    and runtime.run(runtime.DOCKER + ['network', 'inspect', '--format', '{{.Driver}} {{.Internal}}', core],
                                    code=refusal) == 'bridge true', refusal)
    app_ip, proxy_ip, db_ip = (str(IPv4Address(row[2][network]['IPAddress'])) for row, network in
                               ((fixture, main), (proxy, main), (postgres, core)))
    targets = [(db_ip, 5432)]
    if queue is not None:
        targets.append((str(IPv4Address(queue[2][core]['IPAddress'])), 5672))

    def probe(container, url=None, marker=None):
        parameters = json.dumps({'targets': targets, 'url': url, 'marker': marker})
        return json.loads(runtime.run(runtime.DOCKER + ['exec', container, 'node', '-e', NETWORK_PROBE, parameters],
                                      timeout=8, code=refusal))

    connected = ['connected'] * len(targets)
    denied = ['denied'] * len(targets)
    control = probe(controller, f'http://{app_ip}:3000/fixture-marker', token)
    runtime.require(control == {'tcp': connected, 'http': True}, refusal)
    from_app = probe(app, f'http://{proxy_ip}/api/health')
    runtime.require(from_app == {'tcp': denied, 'http': True}
                    and probe(controller) == {'tcp': connected, 'http': None}, refusal)
    return {'managementBridgeControl': True, 'postgresDenied': True, 'rabbitMqDenied': True,
            'appHttpMarkerFromCore': True, 'proxyHealthHttpFromApp': True}


def exercise_paired_catalogue_update(runtime, cookie, target, origin, result):
    case = 'local-recovery-paired-install'
    runs = result.get('draftPublisherRuns')
    runtime.require(os.environ.get('GITHUB_ACTIONS') == 'true' and os.environ.get('RUNNER_ENVIRONMENT') == 'github-hosted'
                    and os.environ.get('GITHUB_REPOSITORY') == runtime.REPO
                    and os.environ.get('DRAFT_UPGRADE_CASE') == case and os.environ.get('DRAFT_STAGED_TARGET') == 'true'
                    and os.environ.get('DRAFT_VERIFY_CATALOGUE_UPDATE') == 'true'
                    and runtime.ROOT == runtime.WORK / 'server' and result.get('draftRehearsal') == case
                    and result.get('draftStagedTarget') is True and result.get('draftTargetDigest') == target[2]
                    and type(runs) is list and runs[-1:] == [target[4]], 'paired-store-rehearsal-scope-refused')
    runtime.build(cookie, target)
    retained = paired_origin_snapshot(runtime, origin)
    # Both app revisions use the exact already-installed image. The Store
    # revision, replacement, stored data and backup still change independently.
    image = f'{runtime.IMAGE}@{target[2]}'
    token = secrets.token_hex(12)
    with catalogue_fixture(runtime, APP, image, image, token, package_writer=write_package_with_icon) as (worktree, bare, revisions):
        active = seed_and_update(runtime, cookie, worktree, bare, revisions, image, image, token, retained=retained)
        result['phase'] = 'paired-store-management-isolation'
        result['localRecoveryPairedAppIsolation'] = paired_app_isolation(runtime, origin['mainId'], active, token)
    observed = paired_origin_snapshot(runtime, origin)
    if observed != retained:
        changed = {
            role: sorted(field for field in before.keys() | after.keys()
                         if field not in before or field not in after or before[field] != after[field])
            for role, before, after in zip(('active', 'prior'), retained, observed)
        }
        raise runtime.Refused('paired-store-origin-retention-changed', pairedStoreOriginChangedFields=changed)
    runtime.build(cookie, target)
    # Store/update verification has already passed independently of the extra readback.
    result.update(phase='paired-store-catalogue-icon', localRecoveryPairedCatalogueUpdateVerified=True)
    result['localRecoveryPairedCatalogueIcon'] = verify_installed_catalogue_icon(runtime, cookie)


@contextmanager
def catalogue_fixture(runtime, app, source_image, target_image, token, *, package_writer=write_package):
    worktree, bare, revisions = fixture_catalogue(runtime.run, runtime.WORK / 'app-update-catalogue',
                                                   app, source_image, target_image, token, package_writer)
    publish_revision(runtime.run, worktree, bare, revisions[0])
    network = 'runtipi_tipi_main_network'
    attached = json.loads(runtime.run(runtime.DOCKER + ['inspect', '--format', '{{json .NetworkSettings.Networks}}', 'runtipi']))
    runtime.require(network in attached, 'cli-update-catalogue-network-refused')
    server = Path(__file__).resolve().parents[3] / 'scripts/store-fixture-server.cjs'
    runtime.require(server.is_file() and not server.is_symlink(), 'cli-update-catalogue-server-refused')
    image = git_server_image(runtime, target_image)
    try:
        identifier = runtime.run(runtime.DOCKER + ['run', '-d', '--pull=never', '--name', GIT_SERVER, '--network', network,
            '--read-only', '--cap-drop=ALL', '--security-opt=no-new-privileges', '--user=0:0', '--entrypoint=node',
            '-e', 'ORBIS_ALLOW_STORE_FIXTURE=1', '--mount', f'type=bind,src={bare.parent},dst=/fixtures/repos,readonly',
            '--mount', f'type=bind,src={server},dst=/fixture-server.cjs,readonly', image, '/fixture-server.cjs'])
        runtime.require(re.fullmatch(r'[a-f0-9]{64}', identifier), 'cli-update-catalogue-container-refused')
        try:
            runtime.run(runtime.DOCKER + ['exec', identifier, 'test', '-x', '/usr/libexec/git-core/git-http-backend'],
                        code='cli-update-catalogue-backend-missing')
            wait_for_catalogue(runtime)
            yield worktree, bare, revisions
        finally:
            runtime.run(runtime.DOCKER + ['rm', '-f', identifier], timeout=20, code='cli-update-catalogue-cleanup-refused')
    finally:
        runtime.run(runtime.DOCKER + ['image', 'rm', image], timeout=20, code='cli-update-catalogue-image-cleanup-refused')


def wait_for_catalogue(runtime):
    probe = f"fetch('{STORE_URL}/info/refs?service=git-upload-pack',{{signal:AbortSignal.timeout(3000)}})"
    probe += ".then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
    deadline = time.monotonic() + 30
    while time.monotonic() < deadline:
        try:
            runtime.run(runtime.DOCKER + ['exec', 'runtipi', 'node', '-e', probe], timeout=5)
            return
        except runtime.Refused:
            time.sleep(0.5)
    raise runtime.Refused('cli-update-catalogue-not-ready')
