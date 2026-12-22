#!/usr/bin/env python3
"""Qualify one official coordinated release update on a new hosted Linux runner."""

import ast
from contextlib import ExitStack, contextmanager
import errno
import hashlib
from http.client import HTTPConnection, HTTPException
import importlib.util
from io import BytesIO
import json
import os
from pathlib import Path
from types import SimpleNamespace
import platform
import pwd
import py_compile
import re
import secrets
import shutil
import signal
import stat
import subprocess
import sys
from threading import Event, Thread
import time
import traceback
from urllib.error import HTTPError
from urllib.parse import quote
import uuid
from zipfile import BadZipFile
from zoneinfo import ZoneInfo


WORK = Path('/opt/orbis-official-upgrade-fixture')
ROOT = WORK / 'server'
STATE = Path('/var/lib/orbis/state')
HOST = Path('/opt/orbis/host-service')
PORT = 18080
TLS_PORT = 18443
SCRIPTS = Path(__file__).resolve().parents[3] / 'scripts'
REPO = 'twentylines/orbis'
IMAGE = 'ghcr.io/' + REPO
SOURCE = ('v0.9.2-beta.3', '43813e77609f955c4a4cec3b647a95e780780ca6',
          'sha256:24d8ffed6dde1660b1954c445b2c67b96342b423b1042441d72c251a20d92801', '4.10.1', 46080825494)
BRIDGE = ('v0.9.2-beta.8', 'a5e56e900ea2022f663684e272ad6134df0cc7a0',
          'sha256:28fe9e83c597a3b955916c53f2445b19cc3224000961ddb45b6e11018af52eb4', '4.10.1', 46117877777)
PROOF_BRIDGE = ('v0.9.2-beta.10', '688e5e3f02510710b7857bfe467f0dbe2f639cea',
                'sha256:9aff2814800c9f75fa2bb2294f76403f23d411b94a3d80c34017a7ea08033ffc', '4.10.1', 46124433026)
BRIDGES = {item[1]: item for item in (BRIDGE, PROOF_BRIDGE)}
STABLE = ('v0.9.1', '6b627e1939e11e91fbd5c6ed419e1e90a71cf281',
          'sha256:fcd6ddadf52d19aedc428cae04aea98f0baf4e36c12edab9a1239fa75c8248d2', '4.10.1', 44938065911)
# Keep historical rehearsals reproducible. The digest is separately checked against
# the exact successful publisher, source-bound release manifest and registry index.
TARGET_RELEASES = {
    'c9a0f76329e1319f6a1451fd1b8875cceb788dd8': ('v0.9.2-beta.6', 46100282294),
    'f7172eaad3cc4b645bce84662948cf2fa42a18ab': ('v0.9.2-beta.7', 46106118153),
    BRIDGE[1]: ('v0.9.2-beta.9', 46117878047),
    PROOF_BRIDGE[1]: ('v0.9.2-beta.11', 46124437509),
}
SENTINEL = {'version': '0.1.0-dev.24', 'sha256': 'c9373a394c306524b2e37b76afa9eec42272507faf45657d7f46d1b9f8fb565f',
            'sourceCommit': '16b2aa6158ab38d961e0d3f6a2d489b702ab63e3'}
STABLE_SENTINEL = {'version': '0.1.0-dev.19', 'sha256': '4a3c29039b768dbae15a562abc64086374f66af9e12b8b490d3aa4466d152f6c',
                   'sourceCommit': '32e384d9d492d8b5cb1aea562bd86447e2cc04a0'}
PAIRED_SENTINEL = {'version': '0.1.0-dev.25', 'sha256': 'f6a90314f76a9e9367741e16ce55fc2bf8dd88105ac6964aea3d2c6ffb6c1f16',
                   'sourceCommit': '79df3acbdadb35630f471a35d17cd4d6a711eccb'}
DRAFT_SENTINEL_PINS = {}
VERIFIED_REFUSAL_SITES = {}
FIXTURE_ARCHITECTURES = {'amd64': 'x86_64', 'arm64': 'aarch64'}
ASSETS = {'install-orbis.py': 1024 * 1024, 'orbis-installer-manifest.json': 65536,
          'orbis-installer.tar.gz': 64 * 1024 * 1024, 'release-manifest.json': 16384}
CORE_MANIFEST = 'release-manifest.json'
QUALIFIED_CORE_MANIFEST = 'qualified-release-manifest.json'
DOCKER = ['/usr/bin/docker', '--context', 'default']
ENV = {'PATH': '/usr/sbin:/usr/bin:/sbin:/bin', 'LC_ALL': 'C.UTF-8', 'TMPDIR': str(WORK / 'tmp')}
DIGEST = re.compile(r'sha256:[a-f0-9]{64}')
DRAFT_PRE_EFFECT = {'source-selection-recovery': 'source-selection', 'target-custody-recovery': 'target-custody'}
INSTALLED_STATUS_PRE_EFFECT = {'installed-source-selection-status': 'source-selection',
                               'installed-target-custody-status': 'target-custody'}
PUBLIC_DISCOVERY_CASE = 'public-discovery-after-enrollment'
SAME_RUNTIME = 'same-runtime-updates'
SAME_RUNTIME_PUBLIC = 'public-same-runtime-updates'
STABLE_FRESH = 'stable-fresh-install'
NIGHTLY_FRESH_RESTORE = 'nightly-fresh-restore'
FRESH_VERIFICATION_CASES = (STABLE_FRESH, NIGHTLY_FRESH_RESTORE)
LOCAL_RECOVERY_FRESH = 'local-recovery-install'
LOCAL_RECOVERY_PAIRED = 'local-recovery-paired-install'
DOCKER_ADOPTION_SINGLE = 'docker-adoption-single'
DOCKER_ADOPTION_COMPOSE = 'docker-adoption-compose'
DOCKER_ADOPTION_CASES = (DOCKER_ADOPTION_SINGLE, DOCKER_ADOPTION_COMPOSE)
UPDATE_RELOAD_PATHS = {'home': '/', 'updates': '/updates'}
STOCK_ADOPTION_CASES = ('stock-412-keep', 'stock-412-fresh', 'stock-412-fresh-rollback')
SAME_RUNTIME_CASES = (SAME_RUNTIME, SAME_RUNTIME_PUBLIC, *FRESH_VERIFICATION_CASES,
                      LOCAL_RECOVERY_FRESH, LOCAL_RECOVERY_PAIRED,
                      *DOCKER_ADOPTION_CASES, *STOCK_ADOPTION_CASES, *INSTALLED_STATUS_PRE_EFFECT)
ADOPTED_LAYOUT_CASE = 'adopted-layout-updates'
ADOPTED_PROXY_CASE = 'adopted-proxy-updates'
LEGACY_UPDATES_CASES = ('legacy-updates', 'legacy-adopted-layout-updates')
DRAFT_STABLE_CASES = ('updates-after-enrollment', ADOPTED_LAYOUT_CASE, ADOPTED_PROXY_CASE,
                      PUBLIC_DISCOVERY_CASE, *LEGACY_UPDATES_CASES)


class Refused(ValueError):
    def __init__(self, code, **evidence):
        super().__init__(code)
        self.evidence = evidence


def require(condition, code):
    if not condition:
        raise Refused(code)


def load(name, directory=SCRIPTS):
    spec = importlib.util.spec_from_file_location('official_upgrade_fixture_' + name, directory / (name + '.py'))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def sha(body):
    return hashlib.sha256(body).hexdigest()


def target_pin(environment):
    if environment.get('DRAFT_UPGRADE_CASE'):
        return draft_pins()[1]
    commit, digest = environment.get('TARGET_COMMIT'), environment.get('TARGET_DIGEST', '')
    require(commit in TARGET_RELEASES and DIGEST.fullmatch(digest), 'target-pin-required')
    tag, workflow_run = TARGET_RELEASES[commit]
    return (tag, commit, digest, '4.12.0', workflow_run)


def draft_pins():
    directory = Path(__file__).parent
    transport = load('orbis-official-draft-transport', directory)
    draft = load('orbis-official-draft-pair', directory)
    source, target = draft.pins(transport)
    BRIDGES[target[1]] = source
    return source, target


def source_pin(target):
    branch = BRIDGES.get(target[1], SOURCE)
    require(DIGEST.fullmatch(branch[2]), 'verified-recovery-bridge-pin-required')
    return branch


def sentinel_pin(pin):
    if pin in DRAFT_SENTINEL_PINS:
        return DRAFT_SENTINEL_PINS[pin]
    if pin == STABLE:
        return STABLE_SENTINEL
    return PAIRED_SENTINEL if pin[1] in BRIDGES else SENTINEL


def run(args, *, timeout=20, allowed=(0,), code='native-command-refused'):
    result = subprocess.run(args, env=ENV, cwd=WORK if WORK.is_dir() else '/', stdin=subprocess.DEVNULL,
                            capture_output=True, check=False, text=True, timeout=timeout)
    require(result.returncode in allowed and len(result.stdout) <= 2 * 1024 * 1024, code)
    return result.stdout.strip()


def protect_installer_parent(environment):
    flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
    root_fd = os.open('/', flags)
    try:
        root = os.fstat(root_fd)
        require(root.st_uid == 0 and not root.st_mode & 0o022, 'installer-root-ancestor-refused')
        opt_fd = os.open('opt', flags, dir_fd=root_fd)
        try:
            before = os.fstat(opt_fd)
            mode = stat.S_IMODE(before.st_mode)
            if before.st_uid != 0 or mode & 0o022:
                # Orbis fixes Host and Sentinel paths under /opt. Restore only
                # the runner image's top-level directory to their normal policy.
                uid = environment.get('SUDO_UID', '')
                require(re.fullmatch(r'[1-9][0-9]{0,9}', uid) and pwd.getpwuid(int(uid)).pw_name == 'runner'
                        and before.st_uid in (0, int(uid)), 'installer-opt-ancestor-refused')
                if before.st_uid != 0:
                    os.fchown(opt_fd, 0, 0)
                if mode & 0o022:
                    os.fchmod(opt_fd, mode & ~0o022)
            after = os.stat('opt', dir_fd=root_fd, follow_symlinks=False)
            require((after.st_dev, after.st_ino) == (before.st_dev, before.st_ino)
                    and after.st_uid == 0 and after.st_mode & 0o022 == 0,
                    'installer-opt-ancestor-unverified')
        finally:
            os.close(opt_fd)
    finally:
        os.close(root_fd)



def prepare_fixture_workspace():
    # The runner image owns /opt. Its default ACL can survive chmod and be
    # inherited by a new directory. Clear it only on our empty fixture so the
    # stock installers and containers receive ordinary creation permissions.
    os.umask(0o022)
    WORK.mkdir(mode=0o700)
    descriptor = os.open(WORK, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        info = os.fstat(descriptor)
        require(info.st_uid == 0 and stat.S_IMODE(info.st_mode) == 0o700,
                'fixture-workspace-permissions-refused')
        name = 'system.posix_acl_default'
        inherited = name in os.listxattr(descriptor)
        if inherited:
            os.removexattr(descriptor, name)
        require(name not in os.listxattr(descriptor), 'fixture-default-acl-unverified')
    finally:
        os.close(descriptor)
    (WORK / 'tmp').mkdir(mode=0o700)
    return inherited


def protect_fixture_timezone():
    # Hosted Ubuntu can expose zoneinfo through a world-writable /usr/share.
    # Keep the same timezone bytes in a protected regular /etc/localtime file
    # so the real Orbis bootstrap proof can verify its ordinary bind mount.
    directory = os.open('/etc', os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    temporary = '.orbis-runtime-localtime'
    staged = False
    try:
        root, etc = Path('/').stat(), os.fstat(directory)
        require(all(info.st_uid == 0 and not info.st_mode & 0o022 for info in (root, etc)),
                'fixture-timezone-parent-refused')
        info = os.stat('localtime', dir_fd=directory, follow_symlinks=False)
        require(info.st_uid == 0, 'fixture-timezone-owner-refused')
        if not stat.S_ISLNK(info.st_mode):
            require(stat.S_ISREG(info.st_mode) and not info.st_mode & 0o022,
                    'fixture-timezone-file-refused')
            return False
        pointer = os.readlink('localtime', dir_fd=directory)
        resolved = Path('/etc/localtime').resolve(strict=True)
        require(resolved.is_relative_to('/usr/share/zoneinfo'), 'fixture-timezone-location-refused')
        with os.fdopen(os.open(resolved, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), 'rb') as source:
            observed = os.fstat(source.fileno())
            require(observed.st_uid == 0 and stat.S_ISREG(observed.st_mode) and 0 < observed.st_size <= 1024 * 1024,
                    'fixture-zoneinfo-source-refused')
            data = source.read(observed.st_size + 1)
            require(len(data) == observed.st_size, 'fixture-zoneinfo-size-changed')
        ZoneInfo.from_file(BytesIO(data))
        descriptor = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o644, dir_fd=directory)
        staged = True
        with os.fdopen(descriptor, 'wb') as output:
            os.fchmod(output.fileno(), 0o644)
            output.write(data)
            output.flush()
            os.fsync(output.fileno())
        current = os.stat('localtime', dir_fd=directory, follow_symlinks=False)
        require((current.st_dev, current.st_ino, current.st_mode) == (info.st_dev, info.st_ino, info.st_mode)
                and os.readlink('localtime', dir_fd=directory) == pointer, 'fixture-timezone-link-changed')
        os.replace(temporary, 'localtime', src_dir_fd=directory, dst_dir_fd=directory)
        staged = False
        os.fsync(directory)
        return True
    finally:
        if staged:
            os.unlink(temporary, dir_fd=directory)
        os.close(directory)


def preflight(environment):
    machine = FIXTURE_ARCHITECTURES.get(environment.get('DRAFT_ARCHITECTURE', 'amd64'))
    require(os.getuid() == os.geteuid() == 0 and sys.platform == 'linux' and platform.machine() == machine
            and environment.get('GITHUB_ACTIONS') == 'true' and environment.get('RUNNER_ENVIRONMENT') == 'github-hosted'
            and environment.get('GITHUB_REPOSITORY') == REPO and environment.get('GITHUB_REF') == 'refs/heads/main'
            and Path('/run/systemd/system').is_dir(), 'hosted-root-scope-required')
    os_release = platform.freedesktop_os_release()
    require((os_release.get('ID'), os_release.get('VERSION_ID'), os_release.get('VERSION_CODENAME'))
            == ('ubuntu', '24.04', 'noble'), 'hosted-ubuntu-24-04-required')
    require(all(not os.path.lexists(path) for path in (WORK, HOST, Path('/var/lib/orbis'), Path('/opt/orbis-sentinel'),
                Path('/var/lib/orbis-sentinel'), Path('/run/orbis'), Path('/etc/systemd/system/orbis-host.service'))),
            'existing-installation-refused')
    prerequisites = load('orbis-install-prerequisites')
    try:
        ready = prerequisites.inspect('default')['kind'] == 'ready'
        missing = prerequisites.required_tools()
    except prerequisites.PrerequisiteError:
        raise Refused('docker-prerequisite-check-refused') from None
    require(ready, 'docker-prerequisites-not-ready')
    require(not missing, 'backup-prerequisites-not-ready')
    require(not run(DOCKER + ['ps', '-aq', '--filter', 'label=com.docker.compose.project=runtipi']),
            'runtipi-containers-exist')
    require(not run(DOCKER + ['network', 'ls', '-q', '--filter', 'label=com.docker.compose.project=runtipi']),
            'runtipi-networks-exist')
    docker_root = Path(run(DOCKER + ['info', '--format', '{{.DockerRootDir}}']))
    require(docker_root.is_absolute() and all(shutil.disk_usage(path).free >= 4 * 1024**3
            for path in (WORK.parent, docker_root, Path('/var/lib'))), 'disposable-space-required')
    protect_installer_parent(environment)
    default_acl_removed = prepare_fixture_workspace()
    return default_acl_removed, protect_fixture_timezone()


def isolate_dashboard():
    # Drop ingress before Docker's destination NAT. Host loopback requests
    # follow the local output path, so the real proxy remains available.
    rule = ['!', '-i', 'lo', '-p', 'tcp', '-m', 'multiport', '--dports',
            f'{PORT},{TLS_PORT}', '-j', 'DROP']
    for binary in ('/usr/sbin/iptables', '/usr/sbin/ip6tables'):
        command = [binary, '--wait', '5', '-t', 'raw']
        run(command + ['-I', 'PREROUTING', '1', *rule], code='dashboard-isolation-refused')
        run(command + ['-C', 'PREROUTING', *rule], code='dashboard-isolation-unverified')


def installer_signals(files, tag):
    """Index public fatal messages from the verified publisher source closure."""
    signals = []
    for name, body in files.items():
        if not re.fullmatch(r'scripts/(?:install-orbis|orbis-[a-z0-9-]+)\.py', name):
            continue
        filename = name.removeprefix('scripts/')
        for node in ast.walk(ast.parse(body)):
            if isinstance(node, ast.Constant) and isinstance(node.value, str) and 12 <= len(node.value) <= 512:
                site = f'{filename}:{node.lineno}'
                VERIFIED_REFUSAL_SITES.setdefault(node.value.encode(), set()).add((tag, site))
            if isinstance(node, ast.Raise):
                error = node.exc
            elif (isinstance(node, ast.Return) and isinstance(node.value, ast.Call)
                  and isinstance(node.value.func, ast.Name) and node.value.func.id.endswith('Error')):
                error = node.value
            else:
                continue
            if not isinstance(error, ast.Call) or not error.args:
                continue
            text = error.args[0]
            while isinstance(text, ast.BinOp) and isinstance(text.op, ast.Add):
                text = text.left
            exact = text is error.args[0] and isinstance(text, ast.Constant)
            if isinstance(text, ast.JoinedStr) and text.values:
                text = text.values[0]
            if isinstance(text, ast.Constant) and isinstance(text.value, str) and 16 <= len(text.value) <= 4096:
                signals.append((text.value.encode(), exact, f'{filename}:{node.lineno}'))
    return signals


def release_asset_limits(assets, base):
    names = [item['name'] for item in assets]
    limits = dict(ASSETS)
    if base == '4.12.0' and QUALIFIED_CORE_MANIFEST in names:
        limits[QUALIFIED_CORE_MANIFEST] = limits.pop(CORE_MANIFEST)
    require(len(names) == len(limits) and set(names) == set(limits), 'official-assets-mismatch')
    return limits


def publisher(pin, reader, boot, launcher, token, *, staged_draft=False):
    tag, commit, digest, base, run_id = pin
    api = reader.GITHUB_API
    headers = {'Accept': 'application/vnd.github+json'}
    if token:
        headers['Authorization'] = 'Bearer ' + token

    def fetch(url, limit):
        try:
            return reader.read_url(url, limit, headers if url.startswith(api + '/') else None)[0]
        except HTTPError as error:
            status = error.code
            error.close()
            raise Refused('official-publisher-fetch-refused', publisherTag=tag, fetchStatus=status) from None
        except OSError:
            raise Refused('official-publisher-fetch-unavailable', publisherTag=tag) from None

    if not staged_draft:
        publication = json.loads(fetch(f'{api}/actions/runs/{run_id}', 512 * 1024))
        require((publication.get('conclusion'), publication.get('head_sha'), publication.get('path', '').partition('@')[0])
                == ('success', commit, '.github/workflows/release.yml'), 'official-publisher-mismatch')
    checked = reader.check(tag)
    runner = next(arch for arch, machine in FIXTURE_ARCHITECTURES.items() if machine == platform.machine())
    require((checked['tag'], checked['commit'], checked['image'], checked['runtipiCompatibility'],
             checked['installationProtocol']) == (tag, commit, f'{IMAGE}@{digest}', base, 'orbis.installation-state.v1')
            and f'linux/{runner}' in checked['platforms'], 'official-image-mismatch')

    published = json.loads(fetch(f'{api}/releases/tags/{tag}', 512 * 1024))
    assets = published['assets']
    require(published.get('tag_name') == tag and published.get('draft') is False
            and published.get('prerelease') is ('-' in tag), 'official-assets-mismatch')
    limits = release_asset_limits(assets, base)
    files = {}
    for asset in assets:
        name = asset['name']
        url = f'https://github.com/{REPO}/releases/download/{tag}/{name}'
        require(asset['browser_download_url'] == url, 'official-asset-url-mismatch')
        body = fetch(url, limits[name])
        require(len(body) == asset['size'] and 'sha256:' + sha(body) == asset.get('digest'), 'official-asset-hash-mismatch')
        files[CORE_MANIFEST if name == QUALIFIED_CORE_MANIFEST else name] = body
    identity = launcher.literal(files['install-orbis.py'], 'EXPECTED_RELEASE')
    require(identity.get('tag') == tag and identity.get('commit') == commit, 'official-launcher-mismatch')
    manifest, closure = boot.verify_source_package(files[boot.MANIFEST], identity, files[boot.ARCHIVE])
    core = json.loads(files['release-manifest.json'])
    template = closure['scripts/install-orbis.py']
    require(sha(files['release-manifest.json']) == manifest['releaseManifestSha256']
            and (core['tag'], core['commit'], core['image'], core['digest'], core['runtipiCompatibility'],
                 core['installationProtocol']) == (tag, commit, IMAGE, digest, base, 'orbis.installation-state.v1')
            and boot._render_installer('release', identity, template) == files['install-orbis.py'],
            'official-source-closure-mismatch')
    if staged_draft:
        launcher.authenticate_embedded_tree(manifest[launcher.GIT_PROOF_FIELD], commit, closure)
        DRAFT_SENTINEL_PINS[pin] = load('orbis-host-upgrade-target').sentinel_identity(closure['scripts/orbis-sentinel-install.py'])['release']
    else:
        launcher.authenticate_tree(fetch, commit, closure)
    path = WORK / (tag + '.py')
    with path.open('xb') as output:
        output.write(files['install-orbis.py'])
    signals = installer_signals(closure, tag)
    return path, signals, {name: (len(body), sha(body)) for name, body in closure.items()}


def installer_failure(path, signals=()):
    """Classify bounded launcher evidence. Raw logs stay on the runner."""
    with path.open('rb') as log:
        log.seek(max(0, path.stat().st_size - 128 * 1024))
        tail = log.read(128 * 1024).splitlines()
    known = {
        b'Automatic Docker setup supports ': 'guided-docker-platform-refused',
        b'Automatic Docker setup requires ': 'guided-docker-endpoint-refused',
        b'Installer working directory ': 'guided-installer-storage-refused',
        b'The installation parent must be root-owned ': 'guided-installation-parent-refused',
        b'HTTP Error ': 'guided-publisher-request-refused',
        b'The pinned release verifier could not be prepared.': 'guided-publisher-verifier-refused',
        b'The signed release proof could not be downloaded or read.': 'guided-publisher-proof-unavailable',
        b'The public signing trust could not be verified.': 'guided-publisher-trust-unavailable',
        b'The signed release proof could not be retained.': 'guided-publisher-retention-refused',
        b'The release assets did not pass signature verification.': 'guided-publisher-signature-refused',
        b'The release verifier files changed during verification.': 'guided-publisher-custody-refused',
        b'Host administration requires ': 'guided-systemd-prerequisite-refused',
    }
    steps = {
        b'Detecting existing installations': 'detect',
        b'Checking managed-container ownership': 'ownership',
        b'Verifying the Orbis release': 'verify-release',
        b'Downloading the verified Orbis image': 'pull-core',
        b'Preparing Sentinel': 'prepare-sentinel',
        b'Enabling Sentinel': 'enable-sentinel',
        b'Reviewing app ownership and backup storage': 'review-replacement',
        b'Backing up storage and replacing the controller': 'apply-replacement',
        b'Downloading postgres': 'pull-postgres',
        b'Downloading rabbitmq': 'pull-rabbitmq',
        b'Downloading traefik': 'pull-proxy',
        b'Starting Orbis and checking its health': 'start-core',
        b'Enabling system administration': 'enable-host',
        b'Checking the release and update readiness': 'review-upgrade',
        b'Updating Orbis and verifying server health': 'apply-upgrade',
    }
    evidence = {}
    for line in tail:
        step = re.fullmatch(rb'(?:\[[0-9]{1,3}/[0-9]{1,3}\] )?(.{1,90})\.\.\.', line)
        if step and step[1] in steps:
            evidence['installerStep'] = steps[step[1]]
        elif line.startswith(b'Verified installer. Recovery files: '):
            evidence['installerStep'] = 'verified-launcher'
    if evidence.get('installerStep') == 'apply-upgrade':
        known.update({
            b'host status is unavailable': 'guided-host-status-unavailable',
            b'The update status changed. Inspect job ': 'guided-host-status-job-changed',
            b'The update service returned an invalid response': 'guided-host-status-invalid',
            b'The update service response exceeded its limit': 'guided-host-response-over-limit',
            b'Expecting value: line ': 'guided-host-invalid-json',
            b'IncompleteRead(': 'guided-host-incomplete-response',
            b'The supported local package boundary ': 'guided-docker-platform-refused',
        })
    for line in reversed(tail):
        if line.startswith(b'{"schema": "orbis.installation-replacement.v1"'):
            try:
                detail = json.loads(line)
            except (ValueError, UnicodeError):
                continue
            if (detail.get('result') != 'replacement-failed'
                    or not isinstance(detail.get('message'), str)):
                continue
            sites = detail.get('sites')
            if (isinstance(sites, list) and 0 < len(sites) <= 10
                    and all(isinstance(site, str) and re.fullmatch(r'orbis-[a-z0-9-]{1,64}\.py:[1-9][0-9]{0,4}', site)
                            and (SCRIPTS / site.split(':')[0]).is_file() for site in sites)):
                evidence['installerFailureSites'] = sites
            line = b'Orbis installation stopped: ' + detail['message'].encode('utf-8', 'replace')
        for prefix in (b'Orbis installer could not start: ', b'Orbis installation stopped: '):
            if line.startswith(prefix):
                message = line[len(prefix):]
                number = re.match(rb'\[Errno ([0-9]{1,3})\] ', message)
                if number:
                    category = errno.errorcode.get(int(number[1]))
                    if category in ('EACCES', 'EPERM', 'ENOENT', 'EIO', 'ENOSPC', 'EROFS', 'ELOOP', 'EBUSY', 'EMFILE', 'ENFILE'):
                        evidence['installerErrno'] = category
                reason = re.split(rb'\. (?:Nothing was replaced|The original Runtipi installation was recovered|Preserve )',
                                  message, maxsplit=1)[0] if evidence.get('installerStep') == 'apply-replacement' else message
                matches = [(exact, len(text), site) for text, exact, site in signals
                           if (reason == text if exact else reason.startswith(text))]
                if matches and 'installerFailureSites' not in evidence:
                    specificity = max((exact, length) for exact, length, _ in matches)
                    evidence['installerFailureSites'] = sorted({site for exact, length, site in matches
                                                               if (exact, length) == specificity})[:4]
                fallback = 'guided-launcher-refused' if prefix.startswith(b'Orbis installer ') else 'guided-installer-refused'
                return next((code for signal, code in known.items() if message.startswith(signal)), fallback), evidence
    return 'guided-installer-refused', evidence


def fresh_journal_evidence(pin):
    launcher = load('orbis-host-upgrade-launcher')
    pointer = launcher.decoded(launcher.read_file(ROOT / '.orbis-installation.json', 16384))
    if (pointer.get('schema'), pointer.get('kind'), pointer.get('root'), pointer.get('dockerContext')) != (
            'orbis.installer-pointer.v1', 'new', str(ROOT), 'default'):
        return None
    path = Path(pointer['journal'])
    parts = path.relative_to(WORK / 'source' / 'custody').parts
    if (len(parts) != 4 or not re.fullmatch(re.escape(pin[0]) + r'-[a-z0-9_]{8}', parts[0])
            or parts[1] != 'transactions'
            or not re.fullmatch(r'new-[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}', parts[2])
            or parts[3] != 'transaction.json'):
        return None
    journal = launcher.decoded(launcher.read_file(path, 64 * 1024))
    identity = journal.get('manifest', {})
    if ((journal.get('schema'), journal.get('root'), journal.get('dockerContext'))
            != ('orbis.new-installation.v2', str(ROOT), 'default')
            or tuple(identity.get(field) for field in ('tag', 'commit', 'digest')) != pin[:3]
            or 'installerStorage' in journal):
        return None
    phase = journal.get('stage')
    custody = path.parents[2]
    executor = custody / 'scripts/orbis-install-new.py'
    if (phase not in ('prepared', 'starting', 'enrolled', 'complete')
            or pointer.get('executor') != str(executor)
            or not re.fullmatch(r'[a-f0-9]{64}', pointer.get('executorSha256', ''))):
        return None
    return phase, custody, pointer['executorSha256']


def fresh_journal_phase(pin=SOURCE):
    evidence = fresh_journal_evidence(pin)
    return evidence[0] if evidence is not None else None


def fresh_startup_evidence(pin=SOURCE):
    evidence = {}
    try:
        phase = fresh_journal_phase(pin)
        if phase:
            evidence['freshJournalPhase'] = phase
        if phase in ('starting', 'enrolled', 'complete'):
            host = load('orbis-host')
            probe = subprocess.run(DOCKER + host.compose_args(ROOT) + ['config', '--quiet'], env=ENV, cwd=ROOT,
                                   stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                                   check=False, timeout=8)
            evidence['composeConfigValid'] = probe.returncode == 0
    except (OSError, ValueError, KeyError, TypeError, RuntimeError, subprocess.SubprocessError):
        pass

    names = ('runtipi', 'runtipi-db', 'runtipi-queue', 'runtipi-reverse-proxy')
    try:
        inventory = run(DOCKER + ['container', 'ls', '--all', '--no-trunc',
                        '--filter', 'label=com.docker.compose.project=runtipi',
                        '--filter', 'label=com.docker.compose.project.working_dir=' + str(ROOT),
                        '--format', '{{.ID}} {{.Names}}'], timeout=8)
        owned = {name: identifier for line in inventory.splitlines() if ' ' in line
                 for identifier, name in [line.split(' ', 1)]
                 if name in names and re.fullmatch(r'[a-f0-9]{64}', identifier)}
    except (OSError, ValueError, subprocess.SubprocessError):
        return evidence
    template = ('{"service":{{json (index .Config.Labels "com.docker.compose.service")}},'
                '"project":{{json (index .Config.Labels "com.docker.compose.project")}},'
                '"root":{{json (index .Config.Labels "com.docker.compose.project.working_dir")}},'
                '"status":{{json .State.Status}},"exitCode":{{json .State.ExitCode}},'
                '"oom":{{json .State.OOMKilled}},"hasEngineError":{{if .State.Error}}true{{else}}false{{end}},'
                '"health":{{if .State.Health}}{{json .State.Health.Status}}{{else}}"none"{{end}}}')
    rows = {}
    for name in names:
        identifier = owned.get(name)
        rows[name] = {'status': 'not-observed' if not identifier else 'unavailable'}
        if not identifier:
            continue
        try:
            state = json.loads(run(DOCKER + ['container', 'inspect', '--format', template, identifier], timeout=8))
            if (state['service'], state['project'], state['root']) != (name, 'runtipi', str(ROOT)):
                continue
            rows[name] = {
                'status': state['status'] if state['status'] in ('created', 'running', 'paused', 'restarting', 'exited', 'dead') else 'unknown',
                'health': state['health'] if state['health'] in ('starting', 'healthy', 'unhealthy') else 'none',
                'exitCode': state['exitCode'] if type(state['exitCode']) is int and 0 <= state['exitCode'] <= 255 else None,
                'oom': state['oom'] is True,
                'hasEngineError': state['hasEngineError'] is True,
            }
        except (OSError, ValueError, KeyError, TypeError, subprocess.SubprocessError):
            pass
    evidence['startupServices'] = rows
    return evidence



def proxy_startup_probe(pin, closure):
    # Only the validated v1 pointer and journal establish the legacy layout.
    # Unsupported or unverifiable storage does not authorize another observer.
    try:
        evidence = fresh_journal_evidence(pin)
    except (OSError, ValueError, RuntimeError, KeyError, TypeError):
        evidence = None
    if evidence is None or evidence[0] != 'starting':
        return {'proxyObservation': 'layout-unverified'}
    _, custody, executor_sha = evidence
    # Report fixed role names and classes only.
    roles = {
        'fixture-parent': (ROOT.parent, False, False),
        'installation-root': (ROOT, False, False),
        'proxy-identity': (ROOT.parent / ('.' + ROOT.name + '.orbis-proxy-identity'), False, True),
        'proxy-receipt': (ROOT.parent / ('.' + ROOT.name + '.orbis-proxy-identity.json'), True, True),
        'proxy-config-directory': (ROOT / 'traefik', False, False),
        'proxy-config': (ROOT / 'traefik' / 'traefik.yml', True, False),
    }
    roles_out = {}
    for role, (path, regular, private) in roles.items():
        try:
            info = path.lstat()
        except FileNotFoundError:
            roles_out[role] = 'absent'
            continue
        except OSError:
            roles_out[role] = 'unavailable'
            continue
        expected_type = stat.S_ISREG if regular else stat.S_ISDIR
        if not expected_type(info.st_mode):
            roles_out[role] = 'type'
        elif info.st_uid != 0:
            roles_out[role] = 'owner'
        elif stat.S_IMODE(info.st_mode) & (0o077 if private else 0o022):
            roles_out[role] = 'permissions'
        elif regular and info.st_nlink != 1:
            roles_out[role] = 'link-count'
        else:
            roles_out[role] = 'as-expected'
    result = {'proxyStartupLayout': 'legacy', 'proxyStartupRoles': roles_out}
    try:
        launcher = load('orbis-host-upgrade-launcher')
        require(closure['scripts/orbis-install-new.py'][1] == executor_sha
                and 'scripts/orbis-proxy-identity.py' in closure, 'proxy-executor-unverified')
        for name, (size, digest) in closure.items():
            body = launcher.read_file(custody / name, max(1, size))
            require((len(body), sha(body)) == (size, digest), 'proxy-extraction-unverified')
    except (OSError, ValueError, RuntimeError, KeyError, TypeError):
        result['proxyObservation'] = 'source-unverified'
        return result
    directory = custody / 'scripts'
    cache = WORK / 'proxy-observer-unused-cache'
    if os.path.lexists(cache) or not sys.dont_write_bytecode:
        result['proxyObservation'] = 'source-unverified'
        return result
    previous_cache = sys.pycache_prefix
    try:
        # Bytecode caches in the extraction are outside the publisher inventory.
        sys.pycache_prefix = str(cache)
        proxy = load('orbis-proxy-identity', directory)
        proxy.observe_current(ROOT, 'default')
    except (OSError, ValueError, RuntimeError, KeyError, TypeError, subprocess.SubprocessError) as error:
        relevant = {'orbis-proxy-identity.py', 'orbis-host-retained-authority.py', 'orbis-host-layout.py'}
        result['proxyObservation'] = 'refused'
        result['proxyObservationSites'] = [
            f'{Path(frame.filename).name}:{frame.lineno}'
            for frame in traceback.extract_tb(error.__traceback__)
            if Path(frame.filename).parent == directory and Path(frame.filename).name in relevant
        ][-6:]
    else:
        result['proxyObservation'] = 'verified-after-failure'
    finally:
        sys.pycache_prefix = previous_cache
    return result


def launch(release, operation, timeout, *, channel='nightly', installed_pin=SOURCE):
    path, signals, closure = release
    workdir = WORK / operation
    workdir.mkdir(mode=0o700)
    log_path = workdir / 'installer.log'
    with log_path.open('xb') as log:
        nightly = ['--accept-nightly'] if channel == 'nightly' else []
        result = subprocess.run([sys.executable, '-I', '-B', str(path), '--work-dir', str(workdir / 'custody'),
                                 '--root', str(ROOT), '--docker-context', 'default', '--channel', channel,
                                 *nightly, '--yes', '--no-animation', '--no-color',
                                 '--http-port', str(PORT), '--https-port', str(TLS_PORT)],
                                env=ENV, cwd=WORK, stdin=subprocess.DEVNULL, stdout=log, stderr=log,
                                check=False, timeout=timeout)
    if result.returncode:
        code, evidence = installer_failure(log_path, signals)
        if operation == 'source' and evidence.get('installerStep') == 'start-core':
            try:
                evidence.update(fresh_startup_evidence(installed_pin))
                if any(site.startswith('orbis-host-retained-authority.py:')
                       for site in evidence.get('installerFailureSites', [])):
                    evidence.update(proxy_startup_probe(installed_pin, closure))
            except Exception:
                # This optional follow-up must not supersede the actual installer refusal.
                evidence['startupDiagnostic'] = 'unavailable'
        raise Refused(code, installerExitCode=result.returncode, **evidence)


def executed_launcher(release, operation, pin, *, channel='nightly'):
    launcher = load('orbis-host-upgrade-launcher')
    path, _, _ = release
    custody = WORK / operation / 'custody'
    with launcher.directory(custody) as held:
        selected = os.listdir(held)
    require(len(selected) == 1, 'launcher-extraction-not-unique')
    slot = custody / selected[0]
    reusable = re.fullmatch(r'release-([a-f0-9]{64})', slot.name)
    if reusable:
        with launcher.directory(slot) as held:
            require(os.listdir(held) == ['selection'], 'launcher-selection-not-unique')
        directory = slot / 'selection'
    else:
        require(re.fullmatch(re.escape(pin[0]) + r'-[a-z0-9_]{8}', slot.name), 'launcher-extraction-not-unique')
        directory = slot
    selected_body = launcher.read_file(directory / 'installer-source-selection.json', 16384)
    selection_sha = sha(selected_body)
    require(reusable is None or reusable[1] == selection_sha, 'launcher-selection-slot-refused')
    selection = launcher.decoded(selected_body)
    executed = launcher.decoded(launcher.read_file(directory / 'installer-source-execution.json', 16384))
    core = launcher.read_file(directory / 'release-manifest.json', 16384)
    expected = launcher.decoded(core)
    source = launcher.read_file(directory / 'installer-source-launcher.py', ASSETS['install-orbis.py'])
    require(source == launcher.read_file(path, ASSETS['install-orbis.py'], private=False)
            and selection.get('schema') == 'orbis.installer-source-selection.v1'
            and selection.get('mode') == 'release' and selection.get('channel') == channel
            and selection.get('installer') == launcher.literal(source, 'EXPECTED_RELEASE')
            and selection.get('proofs', {}).get('installer-source-launcher.py') == {'bytes': len(source), 'sha256': sha(source)}
            and selection.get('proofs', {}).get('release-manifest.json') == {'bytes': len(core), 'sha256': sha(core)}
            and (expected.get('tag'), expected.get('commit'), expected.get('digest')) == pin[:3]
            and executed == {'schema': 'orbis.installer-source-execution.v1', 'selectionSha256': selection_sha,
                             'launcherSha256': sha(source), 'channel': channel}, 'launcher-execution-receipt-refused')
    return directory, selection_sha


def fence(name, pin):
    with (WORK / name).open('xb') as output:
        output.write((pin[2] + '\n').encode('ascii'))
        output.flush()
        os.fsync(output.fileno())
    descriptor = os.open(WORK, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        os.fsync(descriptor)
    finally:
        os.close(descriptor)


BROWSER_AUTHORIZATION = re.compile(r'OrbisSession [a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}\.[A-Za-z0-9_-]{43}')
AUTH_ISSUERS = {'/api/auth/login', '/api/auth/register', '/api/auth/verify-totp'}


def dashboard_session_headers(credential):
    header = 'Authorization' if BROWSER_AUTHORIZATION.fullmatch(credential) else 'Cookie'
    return {header: credential}


def docker_adoption_refusal(data):
    # Only fixed public refusal classes leave the bounded response parser.
    if not 0 < len(data) <= 4096:
        return 'unclassified'
    try:
        result = json.loads(data)
    except (UnicodeError, ValueError):
        return 'unclassified'
    message = result.get('message') if isinstance(result, dict) else None
    reasons = {
        'Wait for the catalogue app installation to finish.': 'install-still-active',
        'The selected app needs a verified stopped catalogue installation without migration scripts.': 'stopped-install-proof',
        'Choose the matching installed Runtipi-format package from the selected catalogue.': 'catalogue-package-unavailable',
        'The selected catalogue package differs from the version used to prepare this app.': 'catalogue-package-changed',
        'Adoption requires the same local rootful Docker daemon without user remapping.': 'daemon-scope',
        'The prepared catalogue app services do not match the original deployment.': 'service-membership',
        'A prepared app container changed.': 'prepared-container-changed',
        'The original deployment needs a private Compose network with no unrelated services or containers.': 'original-network-scope',
        'The prepared app uses a network outside its catalogue deployment.': 'target-network-scope',
        'The app network is not a verified local bridge.': 'bridge-identity',
        'The original and catalogue containers have different image digests.': 'image-mismatch',
        'Stop the original app cleanly and disable its Docker restart policy before requesting adoption.': 'original-stop-state',
        'Use a catalogue installation prepared with its containers stopped and never started.': 'prepared-start-state',
        'The deployment uses proxy routing, special networking, or privileges that require a separate migration.': 'unsupported-runtime',
        'Runtime settings differ. Match the environment, published ports, health check and resource limits before adoption.': 'runtime-settings',
        'A name used on the original Docker network is missing from the catalogue deployment.': 'network-aliases',
        'The original container has changes in its writable layer. Move that data into a supported mount before adopting it.': 'original-layer-data',
        'A data directory is shared with another workload. Keep it external until its writers can be isolated.': 'shared-storage',
        'Docker workload membership or storage changed during review.': 'workload-changed',
    }
    return reasons.get(message, 'unclassified') if isinstance(message, str) else 'unclassified'


def http(method, path, *, body=None, cookie=None, expect=(200,), timeout=8, maximum=2 * 1024 * 1024):
    routes = {'/api/health': 'health', '/api/user-context': 'setup-context', '/api/auth/register': 'register',
              '/api/auth/login': 'login', '/api/auth/logout': 'logout', '/api/system/build': 'build',
              '/login': 'login-page', '/api/links': 'links', '/api/custom-apps': 'custom-app', '/api/tasks': 'tasks',
              '/api/system/core-update-progress': 'core-update-progress',
              '/api/system-reset': 'dashboard-reset', '/api/system/operation-status?client=1': 'operation-status',
              '/api/host-updates/channel': 'update-channel', '/api/system/orbis-release-channels': 'update-channels',
              '/api/host-updates/plan': 'update-plan', '/api/host-updates/apply': 'update-apply',
              '/api/host-updates/download': 'update-download',
              '/api/host-updates/channel/stable/plan': 'update-plan',
              '/api/host-updates/channel/stable/apply': 'update-apply',
              '/api/marketplace/pull': 'catalogue-refresh', '/api/marketplace/create': 'catalogue-create'}
    prefixes = {'/api/app-lifecycle/': 'app-install', '/api/apps/': 'installed-app', '/api/backups/': 'app-backups'}
    kind = routes.get(path) or next((name for prefix, name in prefixes.items() if path.startswith(prefix)), 'other')
    adoption = re.fullmatch(r'/api/docker-apps/[a-f0-9]{64}/adoption/(prepare|review|apply)', path)
    if adoption:
        kind = 'docker-adoption-' + adoption.group(1)
    connection = HTTPConnection('127.0.0.1', PORT, timeout=timeout)
    headers = {'Accept': 'application/json', 'Origin': f'http://127.0.0.1:{PORT}'}
    issuing = method == 'POST' and path in AUTH_ISSUERS
    if issuing:
        headers['X-Orbis-Session-Transport'] = 'authorization-v1'
    if cookie:
        headers.update(dashboard_session_headers(cookie))
    if body is not None:
        body = json.dumps(body).encode()
        headers['Content-Type'] = 'application/json'
    try:
        connection.request(method, path, body, headers)
        response = connection.getresponse()
        data = response.read(maximum + 1)
        if response.status not in expect or len(data) > maximum:
            reason = {}
            if kind in ('update-channel', 'update-plan', 'update-apply') and 0 < len(data) <= 4096:
                try:
                    error_body = json.loads(data)
                except (UnicodeError, ValueError):
                    error_body = None
                if isinstance(error_body, dict):
                    message = error_body.get('message')
                    notices = {
                        'host operation could not start': 'host-operation-unavailable',
                        'The Orbis host service returned an invalid response.': 'host-response-invalid',
                        'The Orbis host service is unavailable.': 'host-service-unavailable',
                        'The host operation was rejected.': 'host-rejection-without-detail',
                        'Orbis or its proxy has a stale Docker connection. Repair the Docker socket binding before installing a release.':
                            'host-docker-socket-binding',
                        'another host update is in progress': 'host-update-active',
                        'current and target image digests are identical': 'already-installed',
                        'target manifest does not match the verified GitHub and GHCR release': 'manifest-mismatch',
                    }
                    if isinstance(message, str):
                        reason['updateRefusal'] = notices.get(message, 'unclassified')
                        sites = sorted(VERIFIED_REFUSAL_SITES.get(message.encode(), ()))
                        if sites:
                            reason['verifiedUpdateRefusalSites'] = [
                                {'tag': tag, 'site': site} for tag, site in sites[:8]
                            ]
            if kind == 'catalogue-refresh' and 0 < len(data) <= 4096:
                try:
                    catalogue_error = json.loads(data)
                except (UnicodeError, ValueError):
                    catalogue_error = None
                if isinstance(catalogue_error, dict) and catalogue_error.get('message') == 'APP_STORE_REFRESH_ERROR':
                    params = catalogue_error.get('intlParams')
                    failed = params.get('stores') if isinstance(params, dict) else None
                    if isinstance(failed, str):
                        fixtures = {'Retained Store', 'orbis-qa'}
                        selected = set(failed.split(', '))
                        reason['catalogueRefreshFixtureFailed'] = bool(fixtures & selected)
                        reason['catalogueRefreshOtherStoresFailed'] = bool(selected - fixtures)
            if adoption:
                reason['dockerAdoptionRefusal'] = docker_adoption_refusal(data)
            raise Refused('loopback-api-refused', loopbackRoute=kind, loopbackStatus=response.status, **reason)
        mime = (response.getheader('Content-Type') or '').split(';')[0]
        cookies = [value for name, value in response.getheaders() if name.lower() == 'set-cookie']
        if issuing:
            authorization = [value for name, value in response.getheaders() if name.lower() == 'x-orbis-session-authorization']
            require(len(authorization) <= 1 and all(BROWSER_AUTHORIZATION.fullmatch(value) for value in authorization),
                    'fixture-browser-authorization-refused')
            cookies.extend(authorization)
        return (json.loads(data) if data and mime == 'application/json' else None,
                cookies)
    except (OSError, HTTPException) as error:
        if isinstance(error, TimeoutError):
            outcome = 'timeout'
        elif isinstance(error, ConnectionResetError):
            outcome = 'connection-reset'
        elif isinstance(error, ConnectionRefusedError):
            outcome = 'connection-refused'
        elif isinstance(error, HTTPException):
            outcome = 'invalid-http'
        else:
            outcome = 'transport-unavailable'
        raise Refused('loopback-transport-refused', loopbackRoute=kind, loopbackTransport=outcome) from None
    finally:
        connection.close()


def sample_progress(target, validate):
    # The browser polls this same loopback route. Do not pass an operator cookie
    # or keep the raw response, including file or download metadata.
    host = ['/usr/bin/systemctl', 'show', '--property=MainPID', '--value', 'orbis-host.service']

    def host_pid():
        try:
            return run(host, timeout=1)
        except (OSError, ValueError, subprocess.SubprocessError):
            return None

    before = host_pid()
    try:
        body, _ = http('GET', '/api/system/core-update-progress', timeout=2, maximum=16 * 1024)
        job = validate(body)['job']
        if job is None or job['targetTag'] != target:
            return before, None, 'no-matching-job'
        # Only count a Host observation when both reads bracket this HTTP response.
        after = host_pid()
        stable_pid = before if before and before == after and re.fullmatch(r'[0-9]{1,10}', before) else None
        return stable_pid, (job['id'], job['phase']), None
    except Refused as error:
        status = error.evidence.get('loopbackStatus')
        transport = error.evidence.get('loopbackTransport')
        if type(status) is int and 100 <= status <= 599:
            reason = f'http-{status}'
        elif transport in ('timeout', 'connection-reset', 'connection-refused', 'invalid-http', 'transport-unavailable'):
            reason = transport
        else:
            reason = 'unverified-progress-response'
        return None, None, reason
    except (OSError, ValueError, TypeError, AttributeError, KeyError, subprocess.SubprocessError):
        return None, None, 'unverified-progress-response'


def progress_route_readback(operation):
    reader = load('orbis-host-service')
    try:
        job = reader.read_private(STATE / 'job.json')
        state = job.get('state') if isinstance(job, dict) and job.get('id') == operation else None
    except (OSError, ValueError, TypeError):
        state = None
    result = {'acceptedJobState': state if state in (
        'queued', 'running', 'interrupted', 'recovering', 'complete', 'failed', 'rolled-back') else 'unverified'}
    names = {'core': 'runtipi', 'proxy': 'runtipi-reverse-proxy',
             'responder': 'orbis-retained-' + operation + '-responder'}
    for kind, name in names.items():
        try:
            observed = run(DOCKER + ['inspect', '--format', '{{.State.Status}}', name], timeout=2)
        except (OSError, ValueError, subprocess.SubprocessError):
            observed = None
        result[kind] = observed if observed in ('created', 'running', 'restarting', 'exited', 'dead', 'paused') else 'unverified'
    return result


def sample_reload_document(path, operation, target, failure=None):
    connection = HTTPConnection('127.0.0.1', PORT, timeout=2)
    try:
        connection.request('GET', path, headers={'Accept': 'text/html', 'Cache-Control': 'no-cache'})
        response = connection.getresponse()
        content_type = (response.getheader('Content-Type') or '').split(';')[0].strip().lower()
        if response.status != 200 or content_type != 'text/html':
            if failure is not None:
                failure.setdefault('status', response.status)
            return 'invalid'
        marker = response.getheader('X-Orbis-Update')
        if marker is None:
            return 'application' if response.read(256).lstrip().lower().startswith(b'<!doctype html>') else 'invalid'
        cache = (response.getheader('Cache-Control') or '').lower().split(',')
        if marker != '1' or 'no-store' not in {value.strip() for value in cache}:
            return 'invalid'
        body = response.read(64 * 1024 + 1)
        if len(body) > 64 * 1024:
            return 'invalid'
        binding = f'data-job-id="{operation}" data-target-tag="{target}">'.encode('ascii')
        # Current responders bind the document root before streaming the scene.
        # Older responders bind the main element and omit the identity headers.
        job = response.getheader('X-Orbis-Update-Job')
        tag = response.getheader('X-Orbis-Update-Target')
        if job not in (None, operation) or tag not in (None, target):
            return 'invalid'
        if body.startswith(b'<!doctype html>\n<html lang="en" ' + binding):
            return 'maintenance' if (job, tag) == (operation, target) else 'invalid'
        return 'maintenance' if b'<main ' + binding in body else 'invalid'
    except (OSError, HTTPException) as error:
        if failure is not None:
            failure.setdefault('transport', 'timeout' if isinstance(error, TimeoutError) else 'connection')
        return 'invalid'
    finally:
        connection.close()


def update_handoff_name(operation):
    identifier = uuid.UUID(operation)
    require(str(identifier) == operation and identifier.version == 4, 'update-handoff-operation-refused')
    return 'orbis-retained-' + operation + '-handoff'


def sample_update_handoff(operation):
    name = update_handoff_name(operation)
    fields = ('{{.Id}} {{.State.Running}} {{.HostConfig.AutoRemove}} {{.HostConfig.RestartPolicy.Name}} '
              '{{len .HostConfig.PortBindings}} {{index .Config.Labels "io.orbis.restore"}} '
              '{{index .Config.Labels "io.orbis.restore.role"}}')
    try:
        value = run(DOCKER + ['inspect', '--format', fields, name], timeout=2)
    except (OSError, ValueError, subprocess.SubprocessError):
        return False
    return re.fullmatch(r'[a-f0-9]{64} true true no 0 ' + operation + ' handoff', value) is not None


def verify_update_handoff_removed(operation):
    name = update_handoff_name(operation)
    deadline = time.monotonic() + 20
    while time.monotonic() < deadline:
        if not run(DOCKER + ['ps', '--all', '--filter', 'name=^/' + name + '$', '--format', '{{.ID}}'], timeout=3):
            return
        time.sleep(0.25)
    raise Refused('temporary-update-responder-still-present') from None


@contextmanager
def observe_progress(target, result, *, accepted_window=None, legacy_handoff=False):
    stop = Event()
    samples = []
    route_gap = []
    documents = {name: dict.fromkeys(('application', 'maintenance', 'invalid'), 0) for name in UPDATE_RELOAD_PATHS}
    validate = load('orbis-host-sentinel-observer').validate_progress
    handoff = False
    reload_failure = {}
    def collect():
        nonlocal handoff
        last_operation = None
        while not stop.is_set() and len(samples) < 6000:
            started = time.monotonic()
            host_pid, work, missing_reason = sample_progress(target, validate)
            samples.append((started, time.monotonic(), host_pid, work, missing_reason))
            if work is not None:
                last_operation = work[0]
                if (accepted_window is not None and 'start' in accepted_window
                        and accepted_window['start'] <= started <= accepted_window.get('end', float('inf'))):
                    kinds = {name: sample_reload_document(path, last_operation, target, reload_failure) for name, path in UPDATE_RELOAD_PATHS.items()}
                    for name, kind in kinds.items():
                        documents[name][kind] += 1
                        if kind == 'invalid' and 'route' not in reload_failure:
                            reload_failure.update(route=name, sample=len(samples), phase=work[1])
                    if legacy_handoff and not handoff and work[0] == accepted_window['operation'] and 'maintenance' in kinds.values():
                        handoff = sample_update_handoff(work[0])
            elif missing_reason in ('http-502', 'http-503') and last_operation and not route_gap:
                route_gap.append({'reason': missing_reason, **progress_route_readback(last_operation)})
            stop.wait(0.25)
    observer = Thread(target=collect, name='native-progress-readback')
    observer.start()
    try:
        yield
    finally:
        stop.set()
        observer.join()
        valid = [(observed, pid, job) for _, observed, pid, job, _ in samples if job is not None]
        operations = {job[0] for _, _, job in valid}
        gaps = [b[0] - a[0] for a, b in zip(valid, valid[1:]) if a[2][0] == b[2][0]]
        missing = {}
        for _, observed, _, job, reason in samples:
            if job is None and valid and valid[0][0] <= observed <= valid[-1][0]:
                missing[reason] = missing.get(reason, 0) + 1
        result['targetProgress'] = {
            'samples': len(samples),
            'boundSamples': len(valid),
            'operations': sorted(operations),
            'phases': sorted({job[1] for _, _, job in valid if job[1] is not None}),
            'hostPidsDuringBoundSamples': len({pid for _, pid, _ in valid if pid not in (None, '0')}),
            'boundSampleWithHostStopped': any(pid == '0' for _, pid, _ in valid),
            'missingSamplesBetweenBoundReads': sum(missing.values()),
            'missingSampleReasonsBetweenBoundReads': missing,
            'longestBetweenBoundReadsMs': round(1000 * max(gaps)) if gaps else None,
        }
        if route_gap:
            result['targetProgress']['firstUnavailableReadback'] = route_gap[0]
        if accepted_window is not None:
            result['targetProgress']['reloadDocuments'] = documents
            if reload_failure:
                result['targetProgress']['reloadFailure'] = reload_failure
            if legacy_handoff:
                result['targetProgress']['legacyResponderObserved'] = handoff
            if {'start', 'end', 'operation'} <= accepted_window.keys():
                reads = [job for started, observed, _, job, _ in samples
                         if accepted_window['start'] <= started <= observed <= accepted_window['end']]
                matched = sum(job is not None and job[0] == accepted_window['operation'] for job in reads)
                result['targetProgress']['acceptedReads'] = {'matched': matched, 'missing': len(reads) - matched}


def session(operation, credential):
    # First registration can wait for a protected Host ownership request.
    # Allow that request to settle without sending registration a second time.
    timeout = 195 if operation == 'register' else 8
    body, cookies = http('POST', '/api/auth/' + operation, body=credential, expect=(200, 201), timeout=timeout)
    selected = [cookie.split(';', 1)[0] for cookie in cookies if re.match(r'^runtipi-sid=[^;\r\n]+;', cookie)
                and not re.search(r'(?:^|;)\s*Domain=', cookie, re.I)]
    selected.extend(value for value in cookies if BROWSER_AUTHORIZATION.fullmatch(value))
    require(body.get('success') is True and len(selected) == 1, 'fixture-authentication-refused')
    return selected[0]


def build(cookie, pin):
    tag, commit, digest, base, _ = pin
    http('GET', '/login')
    http('GET', '/api/health')
    value, _ = http('GET', '/api/system/build', cookie=cookie)
    require((value['version'], value['commit'], value['imageDigest'], value['runtipiCompatibility'])
            == (tag, commit, digest, base), 'loopback-build-mismatch')


def fixture_app_failure(status, *, started_at=None):
    evidence = {}
    if status in ('failed', 'interrupted', 'unconfirmed', 'cancelled'):
        evidence['fixtureAppTaskStatus'] = status
    if status in ('failed', 'interrupted'):
        signals = {
            'permission': ('permission denied', 'operation not permitted', 'eacces'),
            'mount': ('mount source path', 'invalid mount config', 'mounts denied'),
            'network': ('network_mode', 'failed to create network', 'failed to program'),
            'image': ('manifest unknown', 'pull access denied', 'no such image', 'failed to resolve reference'),
            'compose': ('compose json validation errors', 'invalid compose project', 'services.web'),
            'storage': ('no space left on device', 'read-only file system'),
            'fresh-install-custody': ('fresh install baseline', 'fresh app storage', 'fresh app installation',
                                      'fresh storage', 'fresh install request', 'fresh storage boundary'),
            'app-update-custody': ('app update transaction', 'staged app update', 'app update storage'),
            'runtime-activation': ('could not activate the staged app', 'running frozen app update activate'),
        }
        try:
            selection = ['--since', started_at] if isinstance(started_at, str) and re.fullmatch(
                r'\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z', started_at) else []
            logs = subprocess.run(DOCKER + ['logs', '--tail', '220', *selection, 'runtipi'], env=ENV,
                                  stdin=subprocess.DEVNULL, capture_output=True, timeout=10)
            if logs.returncode == 0:
                body = (logs.stdout + logs.stderr).decode(errors='replace').lower()
                evidence['fixtureAppFailureClasses'] = [
                    kind for kind, phrases in signals.items() if any(phrase in body for phrase in phrases)
                ]
        except (OSError, subprocess.SubprocessError):
            pass
    return Refused('fixture-app-task-refused', **evidence)


def seed(cookie, pin=SOURCE):
    marker = secrets.token_hex(12)
    title, name = 'OTA DB ' + marker[:8], 'orbis-ota-fixture-' + marker[:8]
    url = 'https://ota-fixture.invalid/' + marker
    http('POST', '/api/links', body={'title': title, 'url': url, 'description': title,
                                    'isVisibleOnGuestDashboard': False}, cookie=cookie, expect=(200, 201))
    entries, _ = http('GET', '/api/links', cookie=cookie)
    links = [item for item in entries['links'] if item['url'] == url]
    require(len(links) == 1 and type(links[0]['id']) is int and 0 < links[0]['id'] < 2**31, 'fixture-link-missing')
    program = ("const f=require('node:fs');f.mkdirSync('/ota-data',{recursive:true});"
               f"if(!f.existsSync('/ota-data/marker'))f.writeFileSync('/ota-data/marker','{marker}',{{flag:'wx'}});"
               "setInterval(()=>{},1000)")
    config = {'services': {'web': {'image': f'{IMAGE}@{pin[2]}', 'entrypoint': ['node', '-e'], 'command': [program],
                                   'network_mode': 'none', 'restart': 'no', 'healthcheck': {'disable': True},
                                   'volumes': ['${APP_DATA_DIR}/data:/ota-data'], 'labels': {'io.orbis.ota-fixture': marker},
                                   'x-runtipi': {'is_main': True, 'internal_port': 3000}}},
              'x-runtipi': {'schema_version': 2}}
    urn = name + ':_user'
    created, _ = http('POST', '/api/custom-apps', body={'name': name, 'config': config}, cookie=cookie, expect=(201,))
    require(created['appUrn'] == urn, 'fixture-app-origin-refused')
    installed, _ = http('POST', '/api/app-lifecycle/' + quote(urn, safe='') + '/install',
                        body={'skipPull': True, 'openPort': False, 'exposed': False, 'exposedLocal': False, 'maxBackups': 2},
                        cookie=cookie, expect=(200, 201, 202))
    request_id = installed['requestId']
    require(str(uuid.UUID(request_id)) == request_id, 'fixture-install-request-refused')
    deadline = time.monotonic() + 120
    while time.monotonic() < deadline:
        tasks, _ = http('GET', '/api/tasks', cookie=cookie)
        selected = [task for task in tasks['tasks'] if task['id'] == request_id]
        if selected:
            # Creating a custom app reserves its record. The install endpoint
            # can dispatch Start for that record on the published source.
            require(len(selected) == 1 and selected[0]['appUrn'] == urn and selected[0]['action'] in ('install', 'start'),
                    'fixture-app-task-identity-refused')
            status = selected[0]['status']
            if status == 'succeeded':
                return marker, name, links[0]['id']
            if status not in ('queued', 'running'):
                raise fixture_app_failure(status)
        time.sleep(0.5)
    raise Refused('fixture-app-task-timeout')


def read_fixture_database(statement, *, code):
    # Keep the result from SELECT while all commands share one read-only transaction.
    return run(DOCKER + ['exec', 'runtipi-db', 'psql', '-XqAt', '-v', 'ON_ERROR_STOP=1', '-U', 'tipi', '-d', 'tipi',
                         '-c', 'BEGIN READ ONLY', '-c', statement, '-c', 'ROLLBACK'], code=code)


def app_data(identity, *, reset_link=False):
    marker, name, link_id = identity
    path = ROOT / 'app-data' / '_user' / name / 'data' / 'marker'
    until = time.monotonic() + 12
    while not path.exists() and time.monotonic() < until:
        time.sleep(0.25)
    info = path.lstat()
    require(path.resolve() == path and stat.S_ISREG(info.st_mode) and info.st_nlink == 1 and info.st_size == len(marker),
            'fixture-file-identity-refused')
    body = path.read_bytes()
    require(body == marker.encode(), 'fixture-file-content-refused')
    sql = ("SELECT json_build_object('id',id,'userId',user_id,'url',url,'title',title,'description',description,"
           f"'guest',is_visible_on_guest_dashboard) FROM link WHERE id={link_id}")
    record = read_fixture_database(sql, code='fixture-sql-refused')
    link_sha256 = None
    if reset_link:
        require(not record, 'dashboard-reset-link-still-present')
    else:
        result = json.loads(record)
        require(result['id'] == link_id and result['url'] == 'https://ota-fixture.invalid/' + marker
                and result['guest'] is False, 'fixture-row-refused')
        link_sha256 = sha(json.dumps(result, sort_keys=True).encode())
    identifier = run(DOCKER + ['ps', '-q', '--no-trunc', '--filter', 'label=io.orbis.ota-fixture=' + marker])
    require(re.fullmatch(r'[a-f0-9]{64}', identifier), 'running-fixture-app-refused')
    started = run(DOCKER + ['inspect', '--format', '{{.State.StartedAt}}', identifier])
    return (sha(body), link_sha256, identifier, started)


def verify_dashboard_reset(cookie, credential, identity, target):
    """Use the installed dashboard contract on the disposable release fixture."""
    status_path = '/api/system/operation-status?client=1'
    before = app_data(identity)
    status, _ = http('GET', status_path)
    require(status == {'version': 1, 'status': {'state': 'idle'}, 'resetGeneration': None},
            'dashboard-reset-initial-state-refused')
    body = {'accounts': 'keep', 'confirmation': 'reset orbis', 'method': 'password', 'password': credential['password']}
    http('POST', '/api/system-reset', body=body, expect=(401,))
    http('POST', '/api/system-reset', cookie=cookie, body={**body, 'password': secrets.token_urlsafe(32)}, expect=(400, 401, 403))
    denied, _ = http('GET', status_path)
    require(denied == status, 'dashboard-reset-denied-request-changed-state')
    accepted, _ = http('POST', '/api/system-reset', cookie=cookie, body=body, expect=(202,), timeout=45)
    reset_id = accepted.get('id') if isinstance(accepted, dict) else None
    require(isinstance(reset_id, str) and str(uuid.UUID(reset_id)) == reset_id and accepted.get('state') == 'resetting',
            'dashboard-reset-generation-refused')
    deadline = time.monotonic() + 45
    while time.monotonic() < deadline:
        current, _ = http('GET', status_path, timeout=3)
        require(current.get('resetGeneration') in (None, reset_id), 'dashboard-reset-generation-changed')
        if current == {'version': 1, 'status': {'state': 'idle'}, 'resetGeneration': reset_id}:
            break
        require(current.get('status') != {'state': 'resetting', 'stage': 'recovering'}, 'dashboard-reset-needs-recovery')
        time.sleep(0.25)
    else:
        raise Refused('dashboard-reset-completion-timeout')
    sql = f"SELECT count(*) FROM orbis_reset_receipt WHERE id='{reset_id}'"
    require(read_fixture_database(sql, code='dashboard-reset-receipt-unavailable') == '1', 'dashboard-reset-receipt-refused')
    require(app_data(identity, reset_link=True) == (before[0], None, *before[2:]), 'dashboard-reset-changed-app-data-or-runtime')
    verified_cookie = session('login', credential)
    try:
        build(verified_cookie, target)
    finally:
        http('POST', '/api/auth/logout', cookie=verified_cookie, expect=(204,))



def verify_frozen_compose_ownership(identity, pin):
    """Exercise installed Host discovery after Docker receives Compose on fd 3."""
    marker, name, _ = identity
    require(re.fullmatch(r'[a-f0-9]{24}', marker) and name == 'orbis-ota-fixture-' + marker[:8],
            'frozen-compose-fixture-identity-refused')
    before = app_data(identity)
    urn = name + ':_user'
    project = urn.replace(':', '_')
    directory = ROOT / 'apps' / '_user' / name
    require(directory.is_dir() and directory.resolve(strict=True) == directory, 'frozen-compose-directory-refused')
    # This disposable container uses the existing app registration and data.
    # Force its activation through the same descriptor label as app updates.
    frozen = {'services': {'web': {
        'image': f'{IMAGE}@{pin[2]}', 'entrypoint': ['node', '-e'], 'command': ['setInterval(()=>{},1000)'],
        'network_mode': 'none', 'restart': 'no', 'healthcheck': {'disable': True},
        'volumes': [str(ROOT / 'app-data' / '_user' / name / 'data') + ':/ota-data'],
        'labels': {'runtipi.managed': 'true', 'runtipi.appurn': urn, 'io.orbis.ota-fixture': marker},
    }}}
    plan = WORK / 'frozen-compose-ownership.json'
    with plan.open('x') as stream:
        json.dump(frozen, stream)
    plugins = json.loads(run(DOCKER + ['info', '--format', '{{json .ClientInfo.Plugins}}']))
    compose = [Path(plugin['Path']) for plugin in plugins if plugin.get('Name') == 'compose']
    require(len(compose) == 1 and compose[0].is_absolute() and compose[0].is_file(),
            'frozen-compose-binary-refused')
    run(['/bin/sh', '-c', 'exec 3<"$1"; shift; exec "$@"', 'orbis-frozen-compose-fixture', str(plan),
         str(compose[0]), '--project-name', project, '--project-directory', str(directory),
         '--file', '/proc/self/fd/3', 'up', '-d', '--force-recreate', '--pull', 'never'],
        timeout=90, code='frozen-compose-activation-refused')
    after = app_data(identity)
    require(after[:2] == before[:2] and after[2] != before[2], 'frozen-compose-fixture-data-refused')
    fields = '{{json (index .Config.Labels "com.docker.compose.project.config_files")}}'
    require(json.loads(run(DOCKER + ['inspect', '--format', fields, after[2]])) == '/proc/self/fd/3',
            'frozen-compose-label-refused')
    apps = load('orbis-install-apps', HOST)
    report, installation = apps.selected_installation(apps.Docker('default'), ROOT)
    owned = [app for app in installation['apps'] if app['container']['id'] == after[2]]
    require(not report['unassignedManagedContainers'] and len(owned) == 1
            and owned[0].get('ownershipEvidence') == 'registered-app-and-frozen-compose',
            'frozen-compose-host-ownership-refused')
    update_plan = apps.plan(ROOT, apps.Docker('default'))
    require(any(app['id'] == after[2] for app in update_plan['apps']), 'frozen-compose-host-plan-refused')


def check_host(pin, *, facts=None, status_reader=None):
    # Older installed helpers omit the setup module from their runtime closure.
    # The release-neutral socket reader verifies the actual systemd listener.
    pid = run(['/usr/bin/systemctl', 'show', '--property=MainPID', '--value', 'orbis-host.service'])
    require(re.fullmatch(r'[1-9][0-9]{0,9}', pid), 'installed-host-listener-refused')
    if status_reader is None:
        status_reader = load('orbis-host-service-setup').read_socket_status
    status = status_reader(expected_pid=int(pid))
    stable = pin == STABLE
    expected_sentinel = sentinel_pin(pin)
    capability = 'release-channels.v1' if stable else 'runtipi-412-update.v1'
    if facts is not None:
        facts.update(
            tagMatches=status.get('currentTag') == pin[0],
            digestMatches=status.get('currentDigest') == pin[2],
            imageMatches=status.get('imageMatches') is True,
            enrolled=status.get('enrolled') is True,
            coreHealthy=status.get('coreHealth') == 'healthy',
            supportsUpdate=capability in (status.get('capabilities') or ()),
            administration=status.get('serviceRole') == 'administration',
        )
    require(status['currentTag'] == pin[0] and status['currentDigest'] == pin[2] and status['imageMatches'] is True
            and status['enrolled'] is True and status['coreHealth'] == 'healthy'
            and capability in status['capabilities'] and (stable or status['serviceRole'] == 'administration')
            and run(['/usr/bin/systemctl', 'is-active', 'orbis-host.service']) == 'active',
            'installed-host-refused')
    if not stable:
        sentinel = load('orbis-sentinel-install', HOST)
        sentinel._installed_payload(sentinel.INSTALLED_STATE, sentinel.INSTALLED_ROOT)
        installed = json.loads((sentinel.INSTALLED_STATE / 'installed.json').read_bytes())
        require({key: installed[key] for key in expected_sentinel} == expected_sentinel, 'installed-sentinel-release-refused')
    status_sentinel = load('orbis-host-service', HOST).sentinel_component_status()
    require(status_sentinel['available'] is True, 'installed-sentinel-refused')
    component = status_sentinel['status']['components']['sentinel']
    require(component['installedVersion'] == expected_sentinel['version']
            and component['state'] == 'healthy',
            'installed-sentinel-refused')
    return status


def checkpoint_limit():
    update = load('orbis-host-update', HOST)
    tools, reader = update.controller_tools('default')
    bundle = Path('/var/lib/orbis/snapshots/.official-runtime-readiness')
    reviewed = tools.review(ROOT, reader, bundle, update.checkpoint_path(bundle),
                            scope=update.CONTROLLER.SCOPE, backup=True)
    estimate = reviewed['storage']['estimatedBytes']
    require(type(estimate) is int and 0 < estimate <= 256 * 1024**2
            and not reviewed['storage']['conflictingWriters'], 'unexpected-backup-readiness')
    return estimate


def component_journal(operation_dir, operation, target_body):
    launcher = load('orbis-host-upgrade-launcher')
    runner = load('orbis-host-upgrade-runner')
    directory = operation_dir / 'component-journal'
    with launcher.directory(directory) as descriptor:
        names = sorted(os.listdir(descriptor))
    require(1 <= len(names) <= 64, 'component-journal-inventory-refused')
    previous = None
    journal = {}
    for index, name in enumerate(names):
        require(bool(re.fullmatch(r'[0-9]{2}-[a-z-]+\.json', name)), 'component-journal-name-refused')
        body = launcher.read_file(directory / name)
        record = json.loads(body)
        phase = record['phase']
        require(phase in runner.PHASES and phase not in journal and name == f'{index:02d}-{phase}.json'
                and record['operationId'] == operation and record['targetSetSha256'] == sha(target_body)
                and record['previousSha256'] == previous, 'component-journal-binding-refused')
        journal[phase] = record['value']
        previous = sha(body)
    return journal, previous


def verify_component_order(journal, original_release, target_release):
    required = ('staged', 'sentinel-intent', 'sentinel-ready', 'integration-ready',
                'host-intent', 'host-ready', 'core-intent', 'core-ready', 'complete')
    require(tuple(phase for phase in journal if phase in required) == required,
            'installed-component-order-refused')
    try:
        releases = (
            journal['staged']['original']['sentinel']['release'],
            journal['sentinel-ready']['observed']['release'],
            journal['integration-ready']['observed']['release'],
            journal['host-ready']['collector']['release'],
            journal['complete']['sentinel']['release'],
        )
    except (KeyError, TypeError):
        raise Refused('installed-component-release-refused') from None
    require(releases == (original_release, target_release, target_release, target_release, target_release),
            'installed-component-release-refused')


def queue_container():
    return run(DOCKER + ['container', 'ls', '--all', '--no-trunc', '--filter', 'name=^/runtipi-queue$', '--format', '{{.ID}}'])


def postgres_queue():
    image = run(DOCKER + ['container', 'inspect', '--format', '{{.Image}}', 'runtipi'])
    return run(DOCKER + ['image', 'inspect', '--format', '{{index .Config.Labels "io.orbis.queue.backend"}}', image]) == 'postgres.v1'


def verify_queue_retired():
    # The updated Host removes RabbitMQ by itself. Everything else must keep running untouched.
    names = ['runtipi', 'runtipi-db', 'runtipi-reverse-proxy']
    template = '{{.Id}} {{.State.StartedAt}} {{.State.Running}}'
    before = run(DOCKER + ['container', 'inspect', '--format', template, *names])
    deadline = time.monotonic() + 300
    while queue_container():
        require(time.monotonic() < deadline, 'installed-queue-not-retired')
        time.sleep(2)
    require(run(DOCKER + ['container', 'inspect', '--format', template, *names]) == before, 'queue-retirement-restarted-core')
    host = load('orbis-host')
    services = run(DOCKER + host.compose_args(ROOT) + ['config', '--services']).splitlines()
    require('runtipi-queue' not in services and set(names) <= set(services), 'queue-retirement-compose-refused')
    require(host.saved_state(ROOT)['files']['docker-compose.yml'] == host.file_digest(ROOT / 'docker-compose.yml'),
            'queue-retirement-enrollment-refused')
    http('GET', '/api/health')


def verify_controller_handoff(record, observed):
    # A healthy image alone would also pass after a Compose-only replacement.
    # Require proof of the same stopped-service handoff as a real in-app OTA.
    require(record.get('phase') == 'committed' and record.get('unbackedWritesPossible') is True
            and re.fullmatch(r'[0-9a-f]{64}', record.get('noBackupHandoffSha256') or '')
            and record['candidateId'] != record['source']['Id']
            and observed['runtipi']['id'] == record['candidateId'], 'controller-handoff-unverified')
    for name in [name for name in ('runtipi-db', 'runtipi-queue', 'runtipi-reverse-proxy') if name in observed]:
        proxy = name == 'runtipi-reverse-proxy'
        before = record['proxy'] if proxy else record['peers'][name]
        now = observed[name]
        require(before['Id'] == now['id'] and before['State']['Running'] is True
                and now['running'] is True and bool(now['started'])
                and (now['started'] == before['State']['StartedAt']) == proxy,
                'controller-peer-handoff-unverified')


def read_controller_handoff(snapshot, producer):
    key = sha(str(snapshot).encode())
    path = STATE / 'controller-updates' / key / 'runtime.json'
    launcher = load('orbis-host-upgrade-launcher', HOST)
    record = json.loads(launcher.read_file(path, 16 * 1024 * 1024))
    require(record.get('snapshot') == str(snapshot) and record.get('checkpoint') == producer['checkpoint']
            and record['target']['digest'] == producer['targetDigest']
            and record['current']['digest'] == producer['previousDigest'], 'controller-handoff-binding-refused')
    names = ['runtipi', 'runtipi-db', 'runtipi-queue', 'runtipi-reverse-proxy']
    if postgres_queue() and not queue_container():
        names.remove('runtipi-queue')
    template = '{"id":{{json .Id}},"running":{{json .State.Running}},"started":{{json .State.StartedAt}}}'
    lines = run(DOCKER + ['container', 'inspect', '--format', template, *names]).splitlines()
    require(len(lines) == len(names), 'controller-handoff-inventory-refused')
    verify_controller_handoff(record, dict(zip(names, map(json.loads, lines))))


def verified_operation(status, source, target, policy, prior_operations, *, component_order=False):
    expected_sentinel = sentinel_pin(target)
    operation = status['job']['id']
    require(str(uuid.UUID(operation)) == operation and status['job']['state'] == 'complete'
            and status['job']['backupPolicy'] == policy and operation not in prior_operations,
            'coordinated-job-refused')
    job = json.loads((STATE / 'job.json').read_bytes())
    operation_dir = STATE / 'component-upgrades' / operation
    require({path.name for path in operation_dir.parent.iterdir()} == {*prior_operations, operation},
            'coordinated-operation-inventory-refused')
    target_body = (operation_dir / 'target-set.json').read_bytes()
    target_set = json.loads(target_body)
    require(job['id'] == operation and job['state'] == 'complete' and job['backupPolicy'] == policy
            and job['current']['digest'] == source[2] and job['target']['digest'] == target[2]
            and target_set['core']['digest'] == target[2] and target_set['sentinel']['release'] == expected_sentinel,
            'authoritative-job-refused')
    journal, previous = component_journal(operation_dir, operation, target_body)
    phases = list(journal)
    expected = ['integration-ready', 'host-ready', 'core-ready', 'complete']
    require(phases[-1:] == ['complete'] and all(phase in journal for phase in expected)
            and [phases.index(phase) for phase in expected] == sorted(phases.index(phase) for phase in expected)
            and previous == job['componentReceiptSha256'], 'component-terminal-receipt-refused')
    terminal = journal['complete']
    require(terminal['core'] == {'commit': target[1], 'digest': target[2]}
            and terminal['sentinel']['release'] == expected_sentinel, 'component-set-mismatch')
    if component_order:
        verify_component_order(journal, sentinel_pin(source), expected_sentinel)
    setup = load('orbis-host-service-setup', HOST)
    current_host = setup.actual_copy(setup.INSTALL_DIR, setup.UNIT_FILE)
    target_host = {key: target_set['host'][key] for key in ('inventory', 'unitSha256')}
    require(current_host == target_host, 'component-host-inventory-mismatch')

    update = load('orbis-host-update', HOST)
    snapshot = Path('/var/lib/orbis/snapshots') / f'orbis-{target[0]}-{operation}'
    require(job['snapshot'] == str(snapshot), 'backed-operation-path-mismatch')
    producer = update.read_journal(snapshot, ROOT, 'default', job['current'], job['target'])
    require(producer['stage'] == 'complete' and producer['backupScope'] == update.CONTROLLER.SCOPE,
            'coordinated-producer-refused')
    if policy == 'none':
        read_controller_handoff(snapshot, producer)
    return operation, update, snapshot


def quiescent(operation, *, interrupted=False):
    observation = load('orbis-host-upgrade-supervision', HOST)
    runtime = observation.Runtime()
    scopes = [(observation.unit_name(operation), {'inactive', 'failed'} if interrupted else {'inactive'}),
              (observation.reconciliation_unit_name(operation), {'inactive'})]
    until = time.monotonic() + 20
    while time.monotonic() < until:
        observed = [(runtime.unit(unit), unit, allowed) for unit, allowed in scopes]
        if all(state['ActiveState'] in allowed and state['MainPID'] == state['ControlPID'] == '0'
               and not state['Job'] and runtime.cgroup_empty(unit) for state, unit, allowed in observed):
            return
        time.sleep(0.25)
    raise Refused('worker-quiescence-refused')


def completed(status, source, target, prior_operations=(), *, interrupted=False):
    operation, update, snapshot = verified_operation(status, source, target, 'automatic', prior_operations)
    tools, reader = update.controller_tools('default')
    record = tools.read_record(update.checkpoint_path(snapshot), ROOT, reader)
    manifest = tools.STORAGE.verified_manifest(snapshot)
    require(manifest['stage'] == 'complete' and record['backupFingerprint'] == tools.APPS.digest(manifest)
            and record['runtipiConfigurationStaging']['phase'] == 'staged'
            and record['runtipiConfigurationStaging']['completed'] == 3, 'backed-operation-custody-refused')
    for name, expected_hash in record['runtipiConfiguration']['stagedFileSha256'].items():
        require(name in ('.env', 'VERSION', 'orbis-compose.yml') and sha((ROOT / name).read_bytes()) == expected_hash,
                'installed-config-mismatch')
    require((ROOT / 'VERSION').read_text().strip() == target[3], 'installed-base-version-mismatch')
    require(run(DOCKER + ['inspect', '--format', '{{.State.Health.Status}}', 'runtipi-db']) == 'healthy',
            'installed-postgres-refused')
    if not postgres_queue():
        run(DOCKER + ['exec', 'runtipi-queue', 'rabbitmq-diagnostics', '-q', 'check_running'], code='installed-queue-refused')
    quiescent(operation, interrupted=interrupted)


def verify_internal_network():
    # Match the Engine's actual bridge membership, runtime network IDs and host
    # port mappings. A private declaration alone cannot establish isolation.
    network = load('orbis-host-controller-update', HOST).CORE_NETWORK
    bridge, = json.loads(run(DOCKER + ['network', 'inspect', network]))
    endpoints = bridge.get('Containers')
    identifier = bridge.get('Id')
    require(bridge.get('Name') == network and bridge.get('Driver') == 'bridge' and bridge.get('Scope') == 'local'
            and bridge.get('Internal') is True and isinstance(identifier, str)
            and re.fullmatch(r'[a-f0-9]{64}', identifier), 'installed-private-network-refused')
    require(isinstance(endpoints, dict), 'installed-private-bridge-membership-refused')
    observed_members = {item.get('Name') for item in endpoints.values()}
    peers = {'runtipi-db', 'runtipi-queue'} if 'runtipi-queue' in observed_members else {'runtipi-db'}
    private_members = peers | {'runtipi'}
    require(len(endpoints) == len(private_members) and observed_members == private_members,
            'installed-private-bridge-membership-refused')
    networks = {}
    for container in sorted(private_members | {'runtipi-reverse-proxy'}):
        template = '{{json .NetworkSettings}}'
        settings = json.loads(run(DOCKER + ['container', 'inspect', '--format', template, container]))
        connected = settings.get('Networks')
        require(type(connected) is dict and connected, 'installed-service-network-refused')
        networks[container] = set(connected)
        if container in private_members:
            require(connected.get(network, {}).get('NetworkID') == identifier, 'installed-private-network-id-refused')
        if container in peers:
            ports = settings.get('Ports')
            require(set(connected) == {network}, 'installed-service-isolation-refused')
            require(ports is None or (isinstance(ports, dict) and all(mapping is None for mapping in ports.values())),
                    'installed-management-port-exposure-refused')
    proxy = networks['runtipi-reverse-proxy']
    controller = networks['runtipi']
    require(network not in proxy and len((controller - {network}) & proxy) == 1,
            'installed-proxy-isolation-refused')


def verify_installed_app_backup(cookie, identity, original):
    app = identity[1] + ':_user'
    route = '/api/backups/' + quote(app, safe='')
    before, _ = http('GET', route, cookie=cookie)
    # This runs only after the OTA itself has preserved the original app
    # instance. Backups can pause that instance to acquire a safe archive.
    body = run(DOCKER + ['exec', 'runtipi', 'orbis-cli', 'app', 'backup', app],
               timeout=180, code='installed-cli-app-backup-refused')
    jobs = re.findall(r'^App backup accepted for ' + re.escape(app) + r' \(([a-f0-9-]{36})\)\.$', body, re.M)
    require(len(jobs) == 1 and str(uuid.UUID(jobs[0])) == jobs[0]
            and body.splitlines()[-1] == f'App backup completed for {app}.', 'installed-cli-app-backup-output-refused')
    tasks, _ = http('GET', '/api/tasks', cookie=cookie)
    selected = [task for task in tasks['tasks'] if task['id'] == jobs[0]]
    require(len(selected) == 1 and selected[0]['appUrn'] == app and selected[0]['action'] == 'backup'
            and selected[0]['status'] == 'succeeded', 'installed-cli-app-backup-job-refused')
    after, _ = http('GET', route, cookie=cookie)
    before_names = {item['id'] for item in before['data']}
    added = [item for item in after['data'] if item['id'] not in before_names]
    require(after['total'] == before['total'] + 1 and len(added) == 1 and added[0]['size'] > 0
            and app_data(identity)[:2] == original[:2], 'installed-cli-app-backup-archive-refused')


def committed_boundary(job, snapshot, update, target):
    # A healthy target alone does not establish that the data commit is durable.
    runtime = update.CONTROLLER.ControllerUpdate(update.HOST, ROOT, 'default', snapshot,
                                                   job['current'], job['target'], STATE)
    if runtime.read().get('phase') != 'committed':
        return None
    launcher = load('orbis-host-upgrade-launcher')
    directory = STATE / 'component-upgrades' / job['id']
    target_body = launcher.read_file(directory / 'target-set.json')
    selected = json.loads(target_body)
    require(selected['core']['digest'] == target[2] and selected['core']['commit'] == target[1]
            and selected['sentinel']['release'] == sentinel_pin(target), 'commit-window-target-refused')
    journal, receipt = component_journal(directory, job['id'], target_body)
    phases = list(journal)
    required = ('integration-ready', 'host-ready', 'core-intent', 'core-ready')
    if phases[-1:] != ['core-ready'] or any(phase not in journal for phase in required):
        return None
    require([phases.index(phase) for phase in required] == sorted(phases.index(phase) for phase in required)
            and journal['core-ready']['result'] == 'healthy', 'commit-window-component-order-refused')
    return receipt


def reviewed_checkpoint(source, target, committed=False):
    launcher = load('orbis-host-upgrade-launcher')
    service = load('orbis-host-service')
    job = service.read_private(STATE / 'job.json')
    if not job or job.get('state') != 'running' or job.get('backupPolicy') != 'automatic':
        return None
    require(tuple(job['current'][field] for field in ('tag', 'commit', 'digest')) == source[:3]
            and tuple(job['target'][field] for field in ('tag', 'commit', 'digest')) == target[:3],
            'interruption-job-release-refused')
    operation = job['id']
    require(str(uuid.UUID(operation)) == operation, 'interruption-job-refused')
    snapshot = Path('/var/lib/orbis/snapshots') / f'orbis-{target[0]}-{operation}'
    require(str(snapshot) == job['snapshot'], 'interruption-checkpoint-path-refused')
    update = service.UPDATE
    observation = service.read_private(update.journal_path(snapshot))
    stages = ('complete',) if committed else ('stopped', 'snapshotting', 'snapshot-ready')
    if not observation or observation['stage'] not in stages:
        return None
    producer = update.read_journal(snapshot, ROOT, 'default', job['current'], job['target'])
    if producer['stage'] != observation['stage'] or producer['backupScope'] != update.CONTROLLER.SCOPE:
        return None
    receipt = committed_boundary(job, snapshot, update, target) if committed else None
    if committed and receipt is None:
        return None
    witness = launcher.Bootstrap(STATE, operation, job['worker'])
    frame = witness.verify_bootstrap(current=False)
    claim = launcher.decoded(launcher.read_file(witness.directory / 'claim.json', 16384))
    require(claim == {'schema': 'orbis.host-upgrade-claim.v1',
                      'requestSha256': witness.reference['requestSha256'], **frame},
            'interruption-generation-refused')
    return job, producer['stage'], frame, receipt


@contextmanager
def interrupt_at_checkpoint(source, target, result, committed=False):
    stop = Event()
    failure = {}
    evidence_key = 'coreCommitInterruption' if committed else 'checkpointInterruption'
    intent = 'core-commit-interruption-intent' if committed else 'checkpoint-interruption-intent'
    def act():
        try:
            while not stop.wait(0.05 if committed else 0.15):
                try:
                    reviewed = reviewed_checkpoint(source, target, committed)
                except (Refused, FileNotFoundError, ProcessLookupError):
                    continue
                if not reviewed:
                    continue
                job, stage, frame, receipt = reviewed
                try:
                    pid = os.pidfd_open(frame['pid'])
                except ProcessLookupError:
                    continue
                try:
                    exact = reviewed_checkpoint(source, target, committed)
                    if exact != reviewed or stop.is_set():
                        continue
                    # Only the pinned process descriptor can receive this one
                    # deliberate test fault. The product checks quiescence.
                    fence(intent, target)
                    result[evidence_key] = {'operation': job['id'], 'stage': stage, 'sent': False}
                    if committed:
                        result[evidence_key]['coreReadyReceiptSha256'] = receipt
                    signal.pidfd_send_signal(pid, signal.SIGKILL)
                    result[evidence_key]['sent'] = True
                    return
                finally:
                    os.close(pid)
        except (OSError, ValueError, KeyError, TypeError, RuntimeError, subprocess.SubprocessError):
            failure['checkpointObservationRefused'] = True
    observer = Thread(target=act, name='disposable-checkpoint-interruption')
    observer.start()
    try:
        yield
    finally:
        stop.set()
        observer.join()
        result.update(failure)


def reconcile_interruption(source, target, fault, expected_state, *, before_dispatch=None):
    operation = fault['operation']
    launcher = load('orbis-host-upgrade-launcher')
    service = load('orbis-host-service')
    job = service.read_private(STATE / 'job.json')
    require(job['id'] == operation and job['state'] in ('running', 'interrupted')
            and job['current']['digest'] == source[2] and job['target']['digest'] == target[2],
            'interruption-accepted-job-changed')
    witness = launcher.ReconciliationBootstrap(STATE, operation, job['worker'])
    witness.verify_original_claim()
    deadline = time.monotonic() + 15
    while True:
        try:
            witness.supervision.observe_quiescence(launcher.Files(), STATE, operation, witness.original_frame)
            break
        except witness.supervision.UpgradeSupervisionError:
            require(time.monotonic() < deadline, 'interruption-original-unit-not-quiescent')
            time.sleep(0.25)
    if before_dispatch is not None:
        before_dispatch(job)
    if expected_state == 'complete':
        require(committed_boundary(job, Path(job['snapshot']), service.UPDATE, target)
                == fault['coreReadyReceiptSha256'], 'commit-window-closed-before-interruption')
    # This fixed entry point rechecks the installed bootstrap and is the only
    # dispatcher used here. It does not replay the original Apply.
    worker = witness.directory / 'bootstrap/scripts/orbis-host-upgrade-launcher.py'
    run([sys.executable, '-I', '-B', str(worker), 'dispatch-reconciliation', operation,
         '--state-dir', str(STATE)], timeout=45, code='interruption-recovery-dispatch-refused')
    runtime = witness.supervision.Runtime()
    unit = witness.supervision.reconciliation_unit_name(operation)
    deadline = time.monotonic() + 420
    while time.monotonic() < deadline:
        current = service.read_private(STATE / 'job.json')
        require(current['id'] == operation and current['current'] == job['current'] and current['target'] == job['target'],
                'interruption-recovery-job-changed')
        if current['state'] == expected_state:
            break
        if expected_state == 'rolled-back':
            try:
                observed = runtime.unit(unit)
            except witness.supervision.UpgradeSupervisionError:
                observed = None
            if (observed and observed['ActiveState'] == 'failed' and observed['MainPID'] == observed['ControlPID'] == '0'
                    and not observed['Job'] and runtime.cgroup_empty(unit)):
                raise Refused('interruption-recovery-unit-failed')
        time.sleep(0.5)
    else:
        raise Refused('interruption-recovery-terminal-not-observed')
    witness.supervision.observe_quiescence(launcher.Files(), STATE, operation, witness.original_frame)
    deadline = time.monotonic() + 20
    while time.monotonic() < deadline:
        observed = runtime.unit(unit)
        if (observed['ActiveState'] == 'inactive' and observed['MainPID'] == observed['ControlPID'] == '0'
                and not observed['Job'] and runtime.cgroup_empty(unit)):
            break
        time.sleep(0.25)
    else:
        raise Refused('interruption-recovery-unit-not-quiescent')
    return job, current, witness.directory


def verify_checkpoint_return(credential, identity, original, proxy, source, target, result):
    fault = result['checkpointInterruption']
    operation = fault['operation']
    job, current, directory = reconcile_interruption(source, target, fault, 'rolled-back')
    launcher = load('orbis-host-upgrade-launcher')
    service = load('orbis-host-service')
    recovered = check_host(source)
    require(recovered['job']['id'] == operation and recovered['job']['state'] == 'rolled-back',
            'interruption-host-terminal-refused')
    target_body = launcher.read_file(directory / 'target-set.json')
    selected = json.loads(target_body)
    require(selected['core']['commit'] == target[1] and selected['core']['digest'] == target[2],
            'interruption-component-target-refused')
    journal, terminal = component_journal(directory, operation, target_body)
    require(list(journal)[-1] == 'rolled-back' and terminal == current['componentReceiptSha256'],
            'interruption-component-return-unverified')
    setup = load('orbis-host-service-setup', HOST)
    restored_host = setup.actual_copy(setup.INSTALL_DIR, setup.UNIT_FILE)
    original_host = journal['staged']['original']['host']
    require(restored_host['unitSha256'] == original_host['unitSha256']
            and sha(launcher.canonical(restored_host['inventory'])) == original_host['inventorySha256'],
            'interruption-original-host-copy-refused')
    snapshot = Path(job['snapshot'])
    producer = service.UPDATE.read_journal(snapshot, ROOT, 'default', job['current'], job['target'])
    require(producer['stage'] == 'rolled-back', 'interruption-core-return-unverified')
    cookie = session('login', credential)
    try:
        build(cookie, source)
        require(app_data(identity) == original, 'interruption-data-return-refused')
        require(run(DOCKER + ['inspect', '--format', '{{.Id}} {{.State.StartedAt}} {{.State.Running}}',
                             'runtipi-reverse-proxy']) == proxy, 'interruption-proxy-changed')
    finally:
        http('POST', '/api/auth/logout', cookie=cookie, expect=(204,))
    result.update(phase='checkpoint-recovery-complete', markerChecks=2, componentTerminalVerified=True,
                  originalReleaseVerified=True, passed=True)


def verify_committed_return(source, target, result):
    fault = result['coreCommitInterruption']
    operation = fault['operation']
    _, current, directory = reconcile_interruption(source, target, fault, 'complete')
    launcher = load('orbis-host-upgrade-launcher')
    target_body = launcher.read_file(directory / 'target-set.json')
    journal, terminal = component_journal(directory, operation, target_body)
    phases = list(journal)
    require(phases[-2:] == ['core-ready', 'complete'] and terminal == current['componentReceiptSha256'],
            'committed-reconciliation-terminal-unverified')
    before = directory / 'component-journal' / f'{phases.index("core-ready"):02d}-core-ready.json'
    require(sha(launcher.read_file(before)) == fault['coreReadyReceiptSha256'], 'commit-receipt-rewritten')
    result['committedReconciliationVerified'] = True


def prepare_adopted_layout_fixture():
    """Reproduce retained Keep history and helper bytecode from an older install."""
    reset = load('orbis-reset-authority')
    apps = load('orbis-install-apps')
    reset_daemon = apps.digest_daemon(apps.Docker('default'))
    fresh = reset.read_external_enrollment(ROOT, reset_daemon, 'default')
    path = reset.external_directory(ROOT)
    mounts = json.loads(run(DOCKER + ['inspect', '--format', '{{json .Mounts}}', 'runtipi']))
    reset.require_runtime(ROOT, mounts, fresh)
    require(fresh['schema'] == reset.SCHEMA_V3 and not any(path.iterdir()), 'legacy-fixture-fresh-reset-in-use')

    # Register the live override with the installed Stable helper before
    # adopting the layout. Creating it after enrollment would invalidate the
    # source fingerprint before the upgrade could review the configuration.
    evidence = fresh_journal_evidence(STABLE)
    require(evidence is not None and evidence[0] == 'complete', 'legacy-fixture-source-custody-refused')
    manifest_path = evidence[1] / 'release-manifest.json'
    launcher = load('orbis-host-upgrade-launcher')
    manifest = launcher.decoded(launcher.read_file(manifest_path, 16384))
    require(tuple(manifest.get(field) for field in ('tag', 'commit', 'digest')) == STABLE[:3],
            'legacy-fixture-source-manifest-refused')
    override = ROOT / 'user-config' / 'tipi-compose.yml'
    with override.open('x') as handle:
        json.dump({'services': {}}, handle)
    run([sys.executable, '-I', '-B', str(HOST / 'orbis-host.py'), 'enroll', str(ROOT), str(manifest_path),
         '--docker-context', 'default', '--confirm-root', str(ROOT)], timeout=35, code='legacy-fixture-override-enrollment-refused')
    check_host(STABLE)

    # The adopted legacy layout uses a reviewed v4 reset mount. Preserve the
    # original fixture authority and recreate only its disposable controller.
    run(DOCKER + ['stop', '--time', '10', 'runtipi'], timeout=25, code='legacy-fixture-stop-refused')
    archive = path.parent.with_name('.' + path.parent.name + '-fixture-v3')
    require(not os.path.lexists(archive), 'legacy-fixture-reset-history-exists')
    path.parent.rename(archive)
    owner = pwd.getpwnam('runner')
    os.chown(ROOT, owner.pw_uid, owner.pw_gid)
    ROOT.chmod(0o775)
    (ROOT / 'VERSION').chmod(0o664)
    plan = reset.review_external_legacy(ROOT, reset_daemon, 'default')
    adopted = reset.prepare_external_reviewed(ROOT, reset_daemon, 'default', reset.review_plan_sha256(plan))
    require(adopted['schema'] == reset.SCHEMA_V4, 'legacy-fixture-reviewed-reset-refused')
    run(DOCKER + load('orbis-host').compose_args(ROOT) + [
        'up', '--detach', '--no-deps', '--force-recreate', '--no-build', '--pull', 'never',
        '--wait', '--wait-timeout', '180', 'runtipi'], timeout=210, code='legacy-fixture-restart-refused')
    mounts = json.loads(run(DOCKER + ['inspect', '--format', '{{json .Mounts}}', 'runtipi']))
    reset.require_runtime(ROOT, mounts, reset.read_external_enrollment(ROOT, reset_daemon, 'default'))
    check_host(STABLE)
    layout = load('orbis-host-layout')
    daemon = run(DOCKER + ['info', '--format', '{{.ID}}'])
    plan = layout.review(ROOT, daemon, 'default')
    layout.prepare(ROOT, daemon, 'default', layout.plan_sha256(plan))
    require(layout.read(ROOT, daemon, 'default') is not None, 'legacy-existing-layout-unverified')
    history = STATE / 'fixture-previous-installer'
    history.mkdir(mode=0o700)
    journal, executor = history / 'replacement.json', history / 'orbis-install-replace.py'
    executor.write_bytes((SCRIPTS / 'orbis-install-replace.py').read_bytes())
    executor.chmod(0o600)
    journal.write_text(json.dumps({'schema': 'orbis.installation-replacement.v1', 'stage': 'complete',
        'review': {'root': str(ROOT), 'dockerContext': 'default', 'mode': 'keep'}}))
    journal.chmod(0o600)
    marker = ROOT / '.orbis-installation.json'
    marker.rename(history / 'fixture-initial-installer.json')
    marker.write_text(json.dumps({'schema': 'orbis.installer-pointer.v1', 'kind': 'replacement',
        'root': str(ROOT), 'dockerContext': 'default', 'journal': str(journal), 'executor': str(executor),
        'executorSha256': sha(executor.read_bytes())}))
    marker.chmod(0o600)
    # The hosted image can inherit a writable group ACL under /opt. Match
    # the protected system-generated cache observed on actual legacy hosts.
    cache = HOST / '__pycache__'
    cache.mkdir(mode=0o700)
    acl = 'system.posix_acl_default'
    if acl in os.listxattr(cache):
        os.removexattr(cache, acl)
    cache.chmod(0o755)
    compiled = Path(py_compile.compile(str(HOST / 'orbis-host-service.py'), doraise=True))
    compiled.chmod(0o600)
    require(compiled.is_file() and compiled.parent == cache, 'legacy-helper-bytecode-unverified')
    return marker, sha(marker.read_bytes()), layout.namespace(ROOT), (owner.pw_uid, owner.pw_gid), sha(override.read_bytes())


def adopt_fixture_proxy():
    """Exercise real proxy adoption on the disposable shared-root installation."""
    adoption_module = load('orbis-proxy-adoption')
    config = ROOT / 'traefik'
    shared = config / 'shared'
    stock_shared = ROOT.parent / ('.' + ROOT.name + '.orbis-proxy-identity')
    stock_receipt = stock_shared.with_suffix(stock_shared.suffix + '.json')
    mounts = json.loads(run(DOCKER + ['inspect', '--format', '{{json .Mounts}}',
                                      'runtipi-reverse-proxy']))
    identity_mounts = [mount for mount in mounts if mount['Destination'] == '/shared']
    require(len(identity_mounts) == 1 and identity_mounts[0]['Type'] == 'bind'
            and identity_mounts[0]['RW'] is True
            and identity_mounts[0]['Source'] in {str(shared), str(stock_shared)},
            'fixture-legacy-proxy-identity-mount-refused')
    live_shared = Path(identity_mounts[0]['Source'])
    require(not live_shared.is_symlink() and live_shared.is_dir(),
            'fixture-legacy-proxy-identity-directory-refused')
    archive = WORK / 'pre-adoption-proxy-identity'
    archive.mkdir(mode=0o700)
    run(DOCKER + ['stop', '--time', '10', 'runtipi-reverse-proxy'], timeout=25,
        code='fixture-proxy-stop-refused')
    if live_shared == stock_shared:
        if os.path.lexists(shared):
            require(not shared.is_symlink() and shared.is_dir() and not any(shared.iterdir()),
                    'fixture-legacy-proxy-destination-occupied')
            shared.rename(archive / 'unused-legacy-directory')
        shutil.copytree(stock_shared, shared)
        stock_shared.rename(archive / 'shared')
    if os.path.lexists(stock_receipt):
        require(not stock_receipt.is_symlink() and stock_receipt.is_file(),
                'fixture-legacy-proxy-stock-receipt-refused')
        stock_receipt.rename(archive / 'receipt.json')

    hostname = 'orbis-adoption-fixture.test'
    cert = config / 'tls' / 'adoption-fixture-cert.pem'
    key = config / 'tls' / 'adoption-fixture-key.pem'
    run(['/usr/bin/openssl', 'req', '-x509', '-nodes', '-days', '2', '-newkey', 'rsa:2048',
         '-subj', '/CN=' + hostname, '-addext', 'subjectAltName=DNS:' + hostname,
         '-keyout', str(key), '-out', str(cert)], code='fixture-proxy-certificate-refused')
    key.chmod(0o600)
    (config / 'dynamic' / 'adoption-fixture.yaml').write_text(
        'tls:\n  certificates:\n'
        '    - certFile: /etc/traefik/tls/adoption-fixture-cert.pem\n'
        '      keyFile: /etc/traefik/tls/adoption-fixture-key.pem\n')
    overlay = WORK / 'legacy-proxy.compose.json'
    router = 'traefik.http.routers.dashboard-local.'
    overlay.write_text(json.dumps({'services': {
        'runtipi': {'labels': {
            router + 'rule': f'Host(`{hostname}`)',
            router + 'entrypoints': 'websecure',
            router + 'tls': 'true',
            router + 'service': 'dashboard',
            router + 'priority': '100',
        }},
        'runtipi-reverse-proxy': {'volumes': [
            {'type': 'bind', 'source': str(config), 'target': '/etc/traefik', 'read_only': False},
            {'type': 'bind', 'source': str(shared), 'target': '/shared', 'read_only': False},
        ]},
    }}))
    run(DOCKER + adoption_module.HOST.compose_args(ROOT) + ['-f', str(overlay), 'up',
        '--detach', '--no-deps', '--force-recreate', '--no-build', '--pull', 'never',
        '--wait', '--wait-timeout', '180', 'runtipi', 'runtipi-reverse-proxy'],
        timeout=210, code='fixture-legacy-proxy-recreate-refused')

    with adoption_module.HOST.host_lock(ROOT):
        adoption = adoption_module.Adoption(ROOT, 'default')
        controller = adoption.runtime.inspect('runtipi')
        for attempt in range(12):
            try:
                plan = adoption.review([controller['Id']])
                break
            except ValueError:
                if attempt == 11:
                    raise
                time.sleep(2)
        old_proxy_id = plan['proxy']['Id']
        verified = adoption.resume(adoption.approve(plan, adoption_module.digest(plan)))
        require(verified['proxyId'] != old_proxy_id
                and adoption_module.verified_preserved_pair(
                    ROOT, 'default', adoption.runtime.inspect('runtipi-reverse-proxy'), adoption.runtime)
                == {'liveId': verified['proxyId'], 'retainedId': old_proxy_id},
                'fixture-adopted-proxy-authority-refused')
    return verified['proxyId']


def verify_adopted_layout_fixture(evidence, proxy_id=None):
    marker, expected, namespace, owner, override_digest = evidence
    details = ROOT.stat()
    require(sha(marker.read_bytes()) == expected and stat.S_IMODE(details.st_mode) == 0o775
            and (details.st_uid, details.st_gid) == owner and stat.S_IMODE((ROOT / 'VERSION').stat().st_mode) == 0o664,
            'legacy-layout-installation-changed')
    require(sha((ROOT / 'user-config' / 'tipi-compose.yml').read_bytes()) == override_digest,
            'legacy-layout-live-compose-override-changed')
    require(not (HOST / '__pycache__').exists(), 'legacy-helper-bytecode-still-in-runtime')
    selected = namespace / '.secrets'
    if proxy_id is not None:
        adoption_module = load('orbis-proxy-adoption')
        proxy = adoption_module.Adoption(ROOT, 'default').runtime.inspect('runtipi-reverse-proxy')
        require(proxy['Id'] == proxy_id and adoption_module.verified_authority(ROOT, 'default', proxy)['proxyId'] == proxy_id,
                'fixture-adopted-proxy-identity-changed')
        selected = namespace.with_name(namespace.name + '-cli-auth') / '.secrets'
    container = json.loads(run(DOCKER + ['inspect', '--format', '{{json .Mounts}}', 'runtipi']))
    require(sum(row.get('Destination') == '/data/.secrets' and row.get('Source') == str(selected)
                and row.get('Type') == 'bind' and row.get('RW') is True for row in container) == 1,
            'legacy-layout-private-cli-bind-refused')
    key = (selected / 'cli-secret').lstat()
    require(stat.S_ISREG(key.st_mode) and stat.S_IMODE(key.st_mode) == 0o600
            and key.st_uid == 0 and key.st_nlink == 1 and key.st_size == 64,
            'legacy-layout-private-cli-key-refused')


def legacy_helper_failure_readback(source, pin, identity, original):
    """Expose fixed source coordinates for a replay on the disposable runner."""
    output = {'legacyCacheStillPresent': (HOST / '__pycache__').exists(),
              'oldHelperHealthy': False, 'helperReplay': 'not-observed'}
    helper_source = None
    try:
        selection, custody = executed_launcher(source, 'bridge', pin)
        helper_source = selection / 'scripts'
        observed = load('orbis-host-service-setup').read_socket_status()
        require(observed.get('currentTag') == STABLE[0] and observed.get('currentDigest') == STABLE[2]
                and observed.get('coreHealth') == 'healthy' and observed.get('imageMatches') is True
                and not observed.get('job') and app_data(identity) == original,
                'legacy-helper-diagnostics-original-unverified')
        output['oldHelperHealthy'] = True
        # Preserve the original attempted installer result. The additional
        # exact extracted helper replay runs only on the disposable fixture.
        helper = load('orbis-host-service-upgrade', helper_source)
        helper.upgrade(ROOT, 'default', helper_source, str(ROOT), source_custody=custody)
    except Exception as verified_error:
        current = verified_error
        locations = []
        while current is not None and len(locations) < 3:
            trace = traceback.extract_tb(current.__traceback__)
            points = [f'{Path(site.filename).name}:{site.lineno}' for site in trace
                      if Path(site.filename).parent in (helper_source, HOST, SCRIPTS)]
            kind = next((item.__name__ for item in (ValueError, OSError, RuntimeError, KeyError, TypeError)
                         if isinstance(current, item)), 'other')
            locations.append({'kind': kind, 'sites': points[-8:]})
            current = current.__cause__
        output.update(helperReplay='refused', helperReplaySites=locations)
    else:
        output['helperReplay'] = 'completed'
    return output


def legacy_bridge_updates(credential, predecessor, result):
    helper = load('orbis-official-in-app-ota', Path(__file__).parent)
    runtime = sys.modules[__name__]
    cookie = session('login', credential)
    helper.select_nightly(runtime, cookie)
    build(cookie, STABLE)
    progress_result = {}
    started = time.monotonic()
    # Use the installed 0.9.1 HTTP API. The fixture supplies authenticated
    # draft assets to the existing Host reader, as for the target update.
    try:
        with observe_progress(predecessor[0], progress_result):
            operation = helper.accept(runtime, cookie, STABLE, predecessor)
            helper.terminal(runtime, operation, STABLE, predecessor)
    finally:
        if 'targetProgress' in progress_result:
            result['legacyBridgeProgress'] = progress_result['targetProgress']
        result['legacyBridgeElapsedMs'] = round((time.monotonic() - started) * 1000)
    progress = result['legacyBridgeProgress']
    progress['boundToTerminalOperation'] = progress['operations'] == [operation]
    require(progress['boundToTerminalOperation'] and progress['boundSamples'] > 0
            and progress['missingSamplesBetweenBoundReads'] == 0, 'legacy-bridge-progress-not-verified')
    return operation


def installed_cli_check():
    command = Path('/usr/local/bin/orbis')
    require(command.is_file() and not command.is_symlink() and command.stat().st_uid == 0
            and not command.stat().st_mode & 0o022 and os.access(command, os.X_OK)
            and command.read_bytes() == (HOST / 'orbis-host-cli.py').read_bytes(), 'installed-cli-identity-mismatch')
    return subprocess.run([str(command), 'update', '--check'], capture_output=True, text=True, timeout=150)


def verify_offer_rejections(reader, predecessor, target, release):
    # These mutations stay in memory. Only the genuine offer can reach apply.
    tag = target[0]
    reader.release_asset(release, tag)
    require(reader.PLAN.POLICY.version_order(predecessor[0], tag) == -1, 'public-release-order-invalid')
    for check, args in (
        (reader.release_asset, ({**release, 'tag_name': predecessor[0]}, tag)),
        (reader.release_asset, ({**release, 'assets': []}, tag)),
        (reader.verify_index, (b'{}', target[2], target[2])),
    ):
        try:
            check(*args)
        except ValueError:
            continue
        raise Refused('invalid-public-offer-accepted')


def fixture(environment, result, resources):
    result['phase'] = 'scope'
    draft_case = environment.get('DRAFT_UPGRADE_CASE', '')
    restore_option = environment.get('DRAFT_VERIFY_APP_RESTORE', 'false')
    require(restore_option in ('true', 'false') and (restore_option == 'false' or draft_case in FRESH_VERIFICATION_CASES),
            'installed-app-restore-rehearsal-scope-refused')
    app_restore = restore_option == 'true' or draft_case == NIGHTLY_FRESH_RESTORE
    catalogue_option = environment.get('DRAFT_VERIFY_CATALOGUE_UPDATE', 'false')
    require(catalogue_option in ('true', 'false')
            and (catalogue_option == 'false'
                 or draft_case in (SAME_RUNTIME, 'stock-412-keep', 'stock-412-fresh', LOCAL_RECOVERY_PAIRED)
                 and environment.get('DRAFT_STAGED_TARGET') == 'true'),
            'installed-catalogue-update-rehearsal-scope-refused')
    app_catalogue = catalogue_option == 'true'
    require(draft_case in ('', *DRAFT_PRE_EFFECT, 'checkpoint-recovery', 'core-commit-recovery',
                           'installed-cli-update', 'updates-after-enrollment', ADOPTED_LAYOUT_CASE, ADOPTED_PROXY_CASE,
                           PUBLIC_DISCOVERY_CASE, *SAME_RUNTIME_CASES, *LEGACY_UPDATES_CASES),
            'draft-upgrade-case-refused')
    if draft_case:
        require(not environment.keys() & {'STABLE_BRIDGE', 'CHECKPOINT_RECOVERY', 'CORE_COMMIT_RECOVERY',
                                          'INSTALLED_CLI_UPDATE', 'PRE_EFFECT_RECOVERY', 'OTA_DELIVERY'},
                'draft-upgrade-case-conflict')
    public_discovery = draft_case in (PUBLIC_DISCOVERY_CASE, SAME_RUNTIME_PUBLIC)
    same_runtime = draft_case in SAME_RUNTIME_CASES
    legacy_updates = draft_case in LEGACY_UPDATES_CASES
    adopted_layout = draft_case in (ADOPTED_LAYOUT_CASE, ADOPTED_PROXY_CASE, LEGACY_UPDATES_CASES[1])
    paired_updates = draft_case in DRAFT_STABLE_CASES
    if draft_case:
        predecessor, target = draft_pins()
    else:
        target = target_pin(environment)
        predecessor = source_pin(target)
    mode = environment.get('STABLE_BRIDGE', 'false')
    require(mode in ('true', 'false'), 'stable-bridge-mode-refused')
    bridge = paired_updates or mode == 'true'
    fault = 'true' if draft_case == 'checkpoint-recovery' else environment.get('CHECKPOINT_RECOVERY', 'false')
    require(fault in ('true', 'false') and not (bridge and fault == 'true'), 'checkpoint-recovery-mode-refused')
    committed_input = 'true' if draft_case == 'core-commit-recovery' else environment.get('CORE_COMMIT_RECOVERY', 'false')
    require(committed_input in ('true', 'false') and not (committed_input == 'true' and (bridge or fault == 'true')),
            'commit-recovery-mode-refused')
    committed_fault = committed_input == 'true'
    installed_cli = 'true' if draft_case == 'installed-cli-update' else environment.get('INSTALLED_CLI_UPDATE', 'false')
    require(installed_cli in ('true', 'false')
            and not (installed_cli == 'true' and (bridge or fault == 'true' or committed_fault)),
            'installed-cli-test-mode-refused')
    require(not committed_fault or predecessor[1] == target[1] and predecessor[2] != target[2],
            'commit-interruption-release-pair-refused')
    status_pre_effect = draft_case in INSTALLED_STATUS_PRE_EFFECT
    pre_effect = (INSTALLED_STATUS_PRE_EFFECT[draft_case] if status_pre_effect else
                  DRAFT_PRE_EFFECT.get(draft_case, environment.get('PRE_EFFECT_RECOVERY', 'none')))
    require(pre_effect in ('none', 'source-selection', 'target-custody')
            and (pre_effect == 'none' or (
                not bridge and fault == 'false' and not committed_fault and installed_cli == 'false'
                and (status_pre_effect or draft_case in DRAFT_PRE_EFFECT
                     or (predecessor[0], target[0]) == ('v0.9.2-beta.10', 'v0.9.2-beta.11'))
            )), 'pre-effect-test-mode-refused')
    ota = environment.get('OTA_DELIVERY', 'installer')
    require(ota in ('installer', 'in-app', 'legacy-discovery') and (ota == 'installer' or (
        (ota == 'in-app' or not bridge) and fault == 'false' and not committed_fault and installed_cli == 'false' and pre_effect == 'none'
        and (predecessor[0], target[0]) == ('v0.9.2-beta.10', 'v0.9.2-beta.11')
    )), 'ota-delivery-mode-refused')
    legacy_discovery = ota == 'legacy-discovery'
    verify_fresh = draft_case in FRESH_VERIFICATION_CASES
    local_recovery_fresh = draft_case == LOCAL_RECOVERY_FRESH
    local_recovery_paired = draft_case == LOCAL_RECOVERY_PAIRED
    docker_adoption = draft_case in DOCKER_ADOPTION_CASES
    require(not docker_adoption or environment.get('DRAFT_STAGED_TARGET') == 'true',
            'docker-adoption-rehearsal-scope-refused')
    require(not local_recovery_paired or environment.get('DRAFT_STAGED_TARGET') == 'true',
            'paired-local-recovery-rehearsal-scope-refused')
    fresh = verify_fresh or local_recovery_fresh or local_recovery_paired or docker_adoption
    paired_proof = None
    dashboard_reset = False
    component_order = False
    reload_documents = False
    legacy_handoff = first_cli = False
    if draft_case in (*FRESH_VERIFICATION_CASES, SAME_RUNTIME, SAME_RUNTIME_PUBLIC):
        gate = load('orbis-ota-release-gate', SCRIPTS.parent / '.github' / 'scripts')
        dashboard_reset = gate.requires_dashboard_reset(draft_case, target[0])
        component_order = gate.requires_component_order(draft_case, target[0])
        reload_documents = gate.requires_reload_document(draft_case, target[0])
        legacy_handoff = gate.requires_legacy_responder(draft_case, predecessor[0], target[0])
        first_cli = legacy_handoff and gate.first_installed_cli(predecessor[0], target[0])
        if first_cli:
            require(tuple(predecessor[1:3]) == (gate.LEGACY_STABLE_INSTALLER_SOURCE, gate.LEGACY_STABLE_INSTALLER_TARGET['digest']),
                    'legacy-cli-source-mismatch')
    stable_public = draft_case == SAME_RUNTIME_PUBLIC and '-' not in target[0]
    return_to_stable = stable_public and '-' in predecessor[0]
    if bridge or legacy_discovery:
        initial = STABLE
    else:
        initial = target if fresh else predecessor
    result['fixtureDefaultAclRemoved'], result['fixtureTimezoneProtected'] = preflight(environment)
    if app_restore:
        clean_app_host = load('orbis-official-clean-app-host', Path(__file__).parent)
        clean_app_host.assert_clean_source_runner(sys.modules[__name__], environment)
    if draft_case:
        directory = Path(__file__).parent
        transport = load('orbis-official-draft-transport', directory)
        draft = load('orbis-official-draft-pair', directory)
        result['phase'] = 'draft-fixture-transport'
        private_input = transport.private_directory(draft.INPUT)
        require(not public_discovery or not os.path.lexists(private_input / 'sentinel'), 'public-sentinel-replay-refused')
        if paired_updates or same_runtime:
            selected_assets = transport.routes(private_input, [predecessor[0], target[0]])
            origin = f'https://github.com/{REPO}/releases/download/{target[0]}'
            require(selected_assets[f'{origin}/{CORE_MANIFEST}'] is None
                    and selected_assets.get(f'{origin}/{QUALIFIED_CORE_MANIFEST}') is not None,
                    'draft-updates-qualified-manifest-required')
            result['draftManifestAsset'] = QUALIFIED_CORE_MANIFEST
        expected_replay_tags = [predecessor[0]] if public_discovery else [predecessor[0], target[0]]
        require(json.loads(transport.read(private_input / 'tags.json', 4096)) == expected_replay_tags,
                'draft-replay-scope-refused')
        proof_input = private_input / 'paired-publisher'
        require(local_recovery_paired == os.path.lexists(proof_input), 'paired-publisher-input-scope-refused')
        if local_recovery_paired:
            publisher_input = load('orbis-official-paired-publisher', directory)
            paired_proof = publisher_input.copy_to_fixture(runtime=sys.modules[__name__], transport=transport,
                root=proof_input, destination=WORK / 'paired-publisher', target=target)
        shutil.copytree(private_input, WORK / 'draft-release-responses',
                        ignore=shutil.ignore_patterns('paired-publisher'))
        resources.enter_context(transport.activate())
        result['draftTransport'] = True
        if environment.get('DRAFT_STAGED_TARGET') == 'true':
            result['draftStagedTarget'] = True
        result['draftRehearsal'] = draft_case
        result['rehearsalArchitecture'] = environment.get('DRAFT_ARCHITECTURE', 'amd64')
        result['draftPublisherRuns'] = [predecessor[4], target[4]]
        result['draftSourceCommit'] = predecessor[1]
        result['draftSourceDigest'] = predecessor[2]
        result['draftTargetDigest'] = target[2]
        result['draftAssetDigests'] = {
            pin[0]: {item['name']: item['digest'] for item in json.loads(
                transport.read(private_input / pin[0] / 'metadata.json', 16384))['assets']}
            for pin in (predecessor, target)
        }
    result['phase'] = 'publisher'
    modules = [load(name) for name in ('orbis-release-check', 'install-orbis', 'orbis-host-upgrade-launcher')]
    source, candidate = [publisher(pin, *modules, environment.get('GITHUB_TOKEN'), staged_draft=bool(draft_case))
                         for pin in (predecessor, target)]
    if status_pre_effect:
        result['draftStagedSource'] = True
    if initial == STABLE:
        bootstrap = publisher(STABLE, *modules, environment.get('GITHUB_TOKEN'))
    else:
        bootstrap = candidate if fresh else source
    result['phase'] = 'loopback-isolation'
    isolate_dashboard()
    if draft_case in STOCK_ADOPTION_CASES:
        stock = load('orbis-official-stock-adoption', Path(__file__).parent)
        stock.run(sys.modules[__name__], environment, result, target, candidate)
        return
    result['phase'] = 'guided-source'
    if initial == STABLE:
        fence('stable-install-intent', STABLE)
        launch(bootstrap, 'source', 600, channel='stable', installed_pin=initial)
        result['phase'] = 'stable-install-readback'
        require(fresh_journal_phase(STABLE) == 'complete', 'stable-install-receipt-refused')
    else:
        launch(bootstrap, 'source', 600, channel='nightly' if '-' in initial[0] else 'stable', installed_pin=initial)
    result['phase'] = 'source-host-readback'
    baseline = check_host(initial)
    require(baseline.get('job') is None, 'fresh-source-job-refused')
    result['phase'] = 'source-ingress-readback'
    until = time.monotonic() + 20
    while True:
        try:
            http('GET', '/api/health')
            break
        except (OSError, HTTPException, Refused):
            if time.monotonic() >= until:
                raise
            time.sleep(0.5)
    context, _ = http('GET', '/api/user-context')
    require(isinstance(context, dict) and context.get('isConfigured') is False, 'fresh-fixture-account-refused')
    if local_recovery_fresh:
        result['phase'] = 'local-recovery-readback'
        recovery = load('orbis-official-local-recovery', Path(__file__).parent)
        recovery.verify(sys.modules[__name__], bootstrap, initial, baseline, result)
        result.update(phase='complete', passed=True)
        return
    result['phase'] = 'fixture-registration'
    credential = {'username': 'ota-fixture-' + secrets.token_hex(5), 'password': secrets.token_urlsafe(32)}
    started = time.monotonic()
    try:
        cookie = session('register', credential)
    except Refused:
        try:
            context, _ = http('GET', '/api/user-context', timeout=5)
            if type(context) is dict and type(context.get('isConfigured')) is bool:
                result['registrationObservedAccount'] = context['isConfigured']
        except (OSError, ValueError, HTTPException):
            pass
        raise
    finally:
        result['registrationElapsedMs'] = round(1000 * (time.monotonic() - started))
    build(cookie, initial)
    if local_recovery_paired:
        result['phase'] = 'paired-local-recovery'
        require(paired_proof is not None, 'paired-publisher-input-scope-refused')
        attempt, bundle = paired_proof
        recovery = load('orbis-official-local-recovery', Path(__file__).parent)
        enrollment = load('orbis-official-paired-root-enrollment', Path(__file__).parent)
        origin = enrollment.run(sys.modules[__name__], recovery, bootstrap, initial, attempt=attempt,
                                bundle=bundle, operator_session=cookie, result=result)
        require(result.get('localRecoveryPairedSignInVerified') is True
                and result.get('localRecoveryIndependentTransportVerified') is True
                and result.get('localRecoveryFixtureKeyRemoved') is True,
                'paired-local-recovery-result-refused')
        if app_catalogue:
            result['phase'] = 'paired-store-catalogue-update'
            store = load('orbis-official-store-cli', Path(__file__).parent)
            store.exercise_paired_catalogue_update(sys.modules[__name__], cookie, target, origin, result)
            result['localRecoveryPairedCatalogueUpdateVerified'] = True
        http('POST', '/api/auth/logout', cookie=cookie, expect=(204,))
        result.update(phase='complete', passed=True, target=target[0], targetCommit=target[1],
                      targetDigest=target[2], runtipi=target[3])
        return
    if docker_adoption:
        result['phase'] = 'installed-docker-adoption'
        runtime = sys.modules[__name__]
        compose = draft_case == DOCKER_ADOPTION_COMPOSE
        module = 'orbis-official-docker-adoption-compose' if compose else 'orbis-official-docker-adoption'
        adoption = load(module, Path(__file__).parent)
        store_cli = load('orbis-official-store-cli', Path(__file__).parent)
        required = ('passed', 'originalRetained', 'originalReturnVerified', 'catalogueUpdateVerified')
        if compose:
            required += ('composePostgresAdoptionVerified', 'originalSqlRetained', 'targetSqlSurvivedUpdateRestart')
        try:
            verify_internal_network()
            evidence = adoption.run(runtime, store_cli, cookie, predecessor, target, environment)
            require(all(evidence.get(name) is True for name in required), 'docker-adoption-rehearsal-evidence-refused')
            result['dockerAdoptionReadback'] = {name: True for name in required}
            verify_internal_network()
            require(check_host(target).get('job') is None, 'docker-adoption-dispatched-core-operation')
            build(cookie, target)
        finally:
            http('POST', '/api/auth/logout', cookie=cookie, expect=(204,))
        result.update(phase='complete', passed=True, installedDockerAdoptionVerified=True, target=target[0],
                      targetCommit=target[1], targetDigest=target[2], runtipi=target[3])
        return
    if legacy_handoff:
        recovery = load('orbis-official-local-recovery', Path(__file__).parent)
        recovery.require_unprepared_predecessor(sys.modules[__name__])
    if verify_fresh:
        fresh_channel = 'nightly' if draft_case == NIGHTLY_FRESH_RESTORE else 'stable'
        if app_restore:
            runtime = sys.modules[__name__]
            app_data_restore = load('orbis-official-app-data-restore', Path(__file__).parent)
            source_root = runtime.ROOT
            try:
                verify_internal_network()
                saved_app = app_data_restore.capture(runtime, cookie, initial, result)
            finally:
                http('POST', '/api/auth/logout', cookie=cookie, expect=(204,))
            result['phase'] = 'clean-app-host-retire-source'
            clean_app_host.retire_source(runtime, saved_app.container_ids)
            runtime.ROOT = WORK / 'restore-target'
            result['phase'] = 'clean-app-host-target-install'
            launch(bootstrap, 'restore-target-install', 600, channel=fresh_channel, installed_pin=initial)
            require(check_host(initial).get('job') is None, 'clean-app-host-target-job-refused')
            context, _ = http('GET', '/api/user-context')
            require(context.get('isConfigured') is False, 'clean-app-host-target-account-already-exists')
            prior_login, prior_cookies = http('POST', '/api/auth/login', body=credential, expect=(400,))
            require(prior_login.get('success') is not True and not any(cookie.startswith('runtipi-sid=') for cookie in prior_cookies),
                    'clean-app-host-source-account-still-active')
            credential = {'username': 'ota-fixture-' + secrets.token_hex(5), 'password': secrets.token_urlsafe(32)}
            cookie = session('register', credential)
            build(cookie, initial)
        result['phase'] = f'{fresh_channel}-fresh-verification'
        try:
            helper = load('orbis-official-in-app-ota', Path(__file__).parent)
            channel = helper.get(sys.modules[__name__], helper.CHANNEL, cookie)
            require(channel.get('current') == fresh_channel, f'fresh-{fresh_channel}-channel-refused')
            fresh_identity = seed(cookie, initial)
            app_data(fresh_identity)
            if target[0] == 'v0.9.4':
                result['phase'] = 'stable-fresh-frozen-compose-ownership'
                verify_frozen_compose_ownership(fresh_identity, target)
                result['frozenComposeOwnershipVerified'] = True
            verify_internal_network()
            if app_restore:
                original = app_data(fresh_identity)
                app_data_restore.restore(runtime, cookie, initial, saved_app, result)
                clean_app_host.verify_separate_installation(runtime, saved_app, source_root)
                require(app_data(fresh_identity) == original, 'installed-app-restore-disturbed-unrelated-app')
            if dashboard_reset:
                result['phase'] = f'{fresh_channel}-fresh-dashboard-reset'
                verify_dashboard_reset(cookie, credential, fresh_identity, target)
                result['dashboardResetVerified'] = True
        finally:
            http('POST', '/api/auth/logout', cookie=cookie, expect=(204,))
        result.update(phase='complete', passed=True, target=target[0], targetCommit=target[1], targetDigest=target[2],
                      runtipi=target[3], sentinel=sentinel_pin(target)['version'],
                      privateNetworkVerified=True)
        result[f'{fresh_channel}FreshInstallVerified'] = True
        return
    if draft_case == PUBLIC_DISCOVERY_CASE:
        result['phase'] = 'legacy-catalogue-readback'
        helper = load('orbis-official-in-app-ota', Path(__file__).parent)
        runtime = sys.modules[__name__]
        helper.select_nightly(runtime, cookie)
        helper.verify_qualified_target_hidden(runtime, cookie, target)
        result['legacyQualifiedTargetHiddenVerified'] = True
    if legacy_discovery:
        result['phase'] = 'legacy-ota-discovery'
        helper = load('orbis-official-in-app-ota', Path(__file__).parent)
        runtime = sys.modules[__name__]
        helper.select_nightly(runtime, cookie)
        helper.review(runtime, cookie, initial, target, supported=False)
        host = check_host(initial)
        require(host.get('job') is None and 'runtipi-412-update.v1' not in host['capabilities'],
                'legacy-updater-capability-not-reproduced')
        http('POST', '/api/auth/logout', cookie=cookie, expect=(204,))
        result.update(passed=True, legacyOtaBlocked=True, source=initial[0], target=target[0],
                      targetCommit=target[1], targetDigest=target[2], updateSubmitted=False)
        return
    result['phase'] = 'fixture-markers'
    identity = seed(cookie, initial)
    original = app_data(identity)
    http('POST', '/api/auth/logout', cookie=cookie, expect=(204,))
    proxy_id = None
    if adopted_layout:
        result['phase'] = 'legacy-layout-preparation'
        legacy_layout = prepare_adopted_layout_fixture()
    if draft_case == ADOPTED_PROXY_CASE:
        result['phase'] = 'proxy-adoption'
        proxy_id = adopt_fixture_proxy()
    proxy_inspect = DOCKER + ['inspect', '--format', '{{.Id}} {{.State.StartedAt}} {{.State.Running}}',
                              'runtipi-reverse-proxy']
    legacy_proxy = run(proxy_inspect) if legacy_updates else None
    prior_operations = ()
    if bridge:
        bridge_started = time.monotonic()
        result['phase'] = 'guided-bridge'
        fence('bridge-intent', predecessor)
        if legacy_updates:
            result['phase'] = 'legacy-in-app-bridge'
            result.update(legacyStartTag=STABLE[0], legacyStartDigest=STABLE[2])
            bridge_operation = legacy_bridge_updates(credential, predecessor, result)
        else:
            try:
                launch(source, 'bridge', 900)
            except Refused as error:
                if adopted_layout and error.evidence.get('installerFailureSites'):
                    result['legacyHelperReadback'] = legacy_helper_failure_readback(source, predecessor, identity, original)
                raise
            _, bridge_receipt = executed_launcher(source, 'bridge', predecessor)
        result['phase'] = 'bridge-readback'
        operation, _, _ = verified_operation(check_host(predecessor), STABLE, predecessor, 'none', ())
        if legacy_updates:
            require(operation == bridge_operation, 'legacy-bridge-operation-changed')
            result['legacyBridgeViaUpdatesVerified'] = True
        quiescent(operation)
        prior_operations = (operation,)
        cookie = session('login', credential)
        try:
            build(cookie, predecessor)
            require(app_data(identity) == original, 'bridge-fixture-continuity-refused')
        finally:
            http('POST', '/api/auth/logout', cookie=cookie, expect=(204,))
        if adopted_layout:
            verify_adopted_layout_fixture(legacy_layout, proxy_id)
        result['stableBridgeVerified'] = True
        result['bridgeElapsedMs'] = round((time.monotonic() - bridge_started) * 1000)
    proxy = run(proxy_inspect)
    require(proxy.endswith(' true') and (legacy_proxy is None or proxy == legacy_proxy), 'source-ingress-refused')
    if not same_runtime:
        result['snapshotEstimateBytes'] = checkpoint_limit()
    result['phase'] = 'guided-target'
    fence('apply-intent', target)
    if status_pre_effect:
        rehearsal = load('orbis-official-pre-effect', Path(__file__).parent)
        helper = load('orbis-official-in-app-ota', Path(__file__).parent)
        policy = load('orbis-release-policy', HOST)
        require(predecessor[3] == target[3] == '4.12.0'
                and policy.is_stable_release_tag(target[0])
                and policy.downgrade_allowed_on_channel(target[0], predecessor[0], 'nightly'),
                'installed-status-release-policy-refused')
        runtime = sys.modules[__name__]
        result['phase'] = 'installed-pre-effect-status'
        generation = rehearsal.installed_generation(runtime, predecessor, signed_files=source[2])
        cookie = session('login', credential)
        try:
            helper.select_nightly(runtime, cookie)
            with observe_progress(target[0], result):
                with ExitStack() as source_hold, rehearsal.interrupt(
                        runtime, predecessor, target, pre_effect, result, backup_policy='none', acknowledged_start=True):
                    arm_source = None
                    if pre_effect == 'source-selection':
                        arm_source = lambda plan: source_hold.enter_context(
                            transport.hold_source_selection(plan, predecessor, target))
                    operation = helper.accept(runtime, cookie, predecessor, target, reviewed_downgrade=True,
                                              before_apply=arm_source)
                    deadline = time.monotonic() + 60
                    while not result.get('preEffectInterruption', {}).get('sent'):
                        require(not result.get('preEffectObserverRefused') and time.monotonic() < deadline,
                                'installed-status-interruption-not-observed')
                        # Stay on the protected job file until the first explicit Status trigger.
                        accepted = load('orbis-host-service').read_private(STATE / 'job.json')
                        require(accepted is not None and accepted.get('id') == operation and accepted.get('state') == 'running',
                                'installed-status-accepted-job-changed')
                        time.sleep(0.1)
                rehearsal.verify_installed_status(runtime, predecessor, target, result, credential, identity,
                                                  original, proxy, generation, source[2], operation=operation)
        finally:
            http('POST', '/api/auth/logout', cookie=cookie, expect=(204,))
        progress = result['targetProgress']
        require(progress['boundSamples'] > 0 and progress['operations'] == [operation],
                'installed-status-progress-operation-refused')
        progress['boundToTerminalOperation'] = True
        result.update(source=predecessor[0], target=target[0], targetCommit=target[1], targetDigest=target[2], passed=True)
        return
    if pre_effect != 'none':
        rehearsal = load('orbis-official-pre-effect', Path(__file__).parent)
        runtime = sys.modules[__name__]
        generation = rehearsal.installed_generation(runtime, predecessor)
        with observe_progress(target[0], result):
            try:
                with rehearsal.interrupt(runtime, predecessor, target, pre_effect, result):
                    launch(candidate, 'target', 1500)
            except Refused as error:
                if not result.get('preEffectInterruption', {}).get('sent'):
                    raise Refused('pre-effect-interruption-not-observed', originalInstallerFailure=str(error),
                                  **error.evidence) from None
            else:
                raise Refused('pre-effect-expected-target-refusal-not-observed')
            rehearsal.verify(runtime, predecessor, target, result, credential, identity, original, proxy, generation)
        progress = result['targetProgress']
        operation = result['preEffectInterruption']['operation']
        require(progress['boundSamples'] > 0 and progress['operations'] == [operation],
                'pre-effect-progress-operation-refused')
        progress['boundToTerminalOperation'] = True
        result.update(source=predecessor[0], target=target[0], targetCommit=target[1], targetDigest=target[2], passed=True)
        return
    if fault == 'true':
        with observe_progress(target[0], result):
            try:
                with interrupt_at_checkpoint(predecessor, target, result):
                    launch(candidate, 'target', 1500)
            except Refused as error:
                if result.get('checkpointInterruption', {}).get('sent') is not True:
                    raise Refused('checkpoint-interruption-not-observed', originalInstallerFailure=str(error), **error.evidence) from None
            else:
                raise Refused('interruption-expected-target-refusal-not-observed')
            result['phase'] = 'checkpoint-recovery'
            verify_checkpoint_return(credential, identity, original, proxy, predecessor, target, result)
        result['targetProgress']['boundToTerminalOperation'] = (
            result['targetProgress']['operations'] == [result['checkpointInterruption']['operation']])
        return
    ota_operation = None
    accepted_window = {} if reload_documents else None
    with observe_progress(target[0], result, accepted_window=accepted_window, legacy_handoff=legacy_handoff):
        if committed_fault:
            try:
                with interrupt_at_checkpoint(predecessor, target, result, committed=True):
                    launch(candidate, 'target', 1500)
            except Refused as error:
                if result.get('coreCommitInterruption', {}).get('sent') is not True:
                    raise Refused('commit-interruption-not-observed', originalInstallerFailure=str(error), **error.evidence) from None
                result['phase'] = 'committed-recovery'
                verify_committed_return(predecessor, target, result)
            else:
                raise Refused('commit-interruption-expected-target-refusal-not-observed')
        elif ota == 'in-app' or paired_updates or same_runtime:
            helper = load('orbis-official-in-app-ota', Path(__file__).parent)
            runtime = sys.modules[__name__]
            cookie = session('login', credential)
            if not stable_public or return_to_stable:
                helper.select_nightly(runtime, cookie)
            if (paired_updates or same_runtime) and not public_discovery:
                # The signed draft is replayed only for the privileged Host
                # reader. The installed Core still sends its real API requests.
                # Node catalogue discovery is covered by the public rehearsal.
                build(cookie, predecessor)
            else:
                result['phase'] = 'in-app-update-discovery'
                expected_manifest = QUALIFIED_CORE_MANIFEST if public_discovery else CORE_MANIFEST
                helper.review(runtime, cookie, predecessor, target, manifest_asset=expected_manifest,
                              channel='stable' if stable_public else 'nightly')
            if draft_case == SAME_RUNTIME_PUBLIC and (
                    environment.get('DRAFT_TARGET_RUN') == environment.get('GITHUB_RUN_ID')
                    or environment.get('GITHUB_WORKFLOW_REF', '').endswith('/installer-recovery.yml@refs/heads/main')):
                installed = load('orbis-release-check', HOST)
                release = installed.read_json(f'{installed.GITHUB_API}/releases/tags/{target[0]}', 1024 * 1024)
                verify_offer_rejections(installed, predecessor, target, release)
                result['publicRejectionsVerified'] = True
                result['phase'] = 'installed-cli-discovery'
                if not first_cli:
                    cli = installed_cli_check()
                    policy = installed.PLAN.POLICY
                    label = policy.display_version(policy.parse_version(target[0]))
                    require(cli.returncode == 0 and cli.stdout.split() in (['Update', 'available', 'Orbis', target[0]],
                                                                        ['Update', 'available', 'Orbis', *label.split()]),
                            'public-cli-offer-mismatch')
                    result['publicCliVerified'] = True
            if same_runtime:
                cached = run([*DOCKER, 'image', 'ls', '-a', '--digests', '--no-trunc', '--format', '{{.Digest}}']).splitlines()
                require(target[2] not in cached, 'upgrade-target-already-cached')
                result['coldTargetVerified'] = True
            result['phase'] = 'in-app-update-apply'
            ota_operation = helper.accept(runtime, cookie, predecessor, target, return_to_stable=return_to_stable)
            if accepted_window is not None:
                accepted_window.update(start=time.monotonic(), operation=ota_operation)
            helper.terminal(runtime, ota_operation, predecessor, target)
            if accepted_window is not None:
                accepted_window['end'] = time.monotonic()
        else:
            launch(candidate, 'target', 1500)
    result['phase'] = 'terminal-readback'
    if bridge and not legacy_updates and ota_operation is None:
        _, target_receipt = executed_launcher(candidate, 'target', target)
        require(target_receipt != bridge_receipt, 'launcher-receipt-replayed')
    target_host = check_host(target)
    if same_runtime:
        operation, update, snapshot = verified_operation(target_host, predecessor, target, 'none', prior_operations,
                                                         component_order=component_order)
        require(predecessor[3] == target[3] and (ROOT / 'VERSION').read_text().strip() == target[3]
                and not os.path.lexists(snapshot), 'same-runtime-update-custody-refused')
        quiescent(operation)
        result.update(sameRuntimeVerified=True, noSnapshotVerified=True)
        if component_order:
            result['componentOrderVerified'] = True
    else:
        completed(target_host, predecessor, target, prior_operations, interrupted=committed_fault)
    if committed_fault:
        require(target_host['job']['id'] == result['coreCommitInterruption']['operation'], 'commit-operation-changed')
    result['targetProgress']['boundToTerminalOperation'] = result['targetProgress']['operations'] == [target_host['job']['id']]
    if ota_operation is not None:
        progress = result['targetProgress']
        require(target_host['job']['id'] == ota_operation and progress['boundToTerminalOperation']
                and progress['boundSamples'] > 0 and progress['missingSamplesBetweenBoundReads'] == 0,
                'in-app-update-progress-not-verified')
        result['updatesPlanApplyVerified'] = True
        if ota == 'in-app' or public_discovery:
            result['updatesApiVerified'] = True
    if committed_fault:
        require(result['targetProgress']['boundToTerminalOperation'], 'commit-progress-operation-refused')
    store_cli = load('orbis-official-store-cli', Path(__file__).parent) if installed_cli == 'true' or app_catalogue else None
    if draft_case == 'installed-cli-update':
        # Prove the installed credentials before seeding the separate Store fixture.
        result['phase'] = 'installed-operator-reset'
        credential = store_cli.verify_installed_operator_reset(sys.modules[__name__], credential, target)
        result['installedOperatorResetVerified'] = True
    if legacy_handoff:
        require(result['targetProgress'].get('legacyResponderObserved') is True, 'temporary-update-responder-not-observed')
        verify_update_handoff_removed(ota_operation)
        result['legacyResponderRemoved'] = True
    cookie = session('login', credential)
    try:
        build(cookie, target)
        if reload_documents:
            require(all(sample_reload_document(path, ota_operation, target[0]) == 'application'
                        for path in UPDATE_RELOAD_PATHS.values()), 'installed-update-reload-return-refused')
            result['reloadReturnVerified'] = True
        if legacy_handoff:
            result['phase'] = 'post-ota-local-recovery'
            recovery.verify_post_ota(sys.modules[__name__], cookie, target, ota_operation)
            result['postOtaLocalRecoveryVerified'] = True
            if first_cli:
                result['phase'] = 'upgraded-cli-discovery'
                cli = installed_cli_check()
                require(cli.returncode == 0 and cli.stdout.strip() == 'Orbis is up to date.', 'upgraded-cli-status-mismatch')
                result['installedCliCurrentVerified'] = True
        if stable_public:
            channel = helper.get(runtime, helper.CHANNEL, cookie)
            require(channel.get('current') == 'stable'
                    and (not return_to_stable or channel.get('revision') == ota_operation),
                    'stable-channel-terminal-state-refused')
            result['stableChannelVerified'] = True
        require(app_data(identity) == original, 'fixture-continuity-refused')
        require(run(DOCKER + ['inspect', '--format', '{{.Id}} {{.State.StartedAt}} {{.State.Running}}',
                             'runtipi-reverse-proxy']) == proxy, 'proxy-continuity-refused')
        if adopted_layout:
            verify_adopted_layout_fixture(legacy_layout, proxy_id)
            result['adoptedLayoutUpgradeVerified'] = True
            result['adoptedLiveOverrideVerified'] = True
        if proxy_id is not None:
            result['adoptedProxyUpgradeVerified'] = True
        result.update(coordinatedUpgradePassed=True, markerChecks=2, appAndProxyUninterrupted=True)
        result['phase'] = 'installed-private-network'
        verify_internal_network()
        if postgres_queue():
            result['phase'] = 'installed-queue-retirement'
            verify_queue_retired()
            verify_internal_network()
            result['queueRetirementVerified'] = True
        result['privateNetworkVerified'] = True
        # The historical first beta.6 target predates the CLI app commands.
        if target[0] != 'v0.9.2-beta.6':
            result['phase'] = 'installed-app-cli'
            verify_installed_app_backup(cookie, identity, original)
            result['installedAppBackupVerified'] = True
        if store_cli is not None:
            result['phase'] = 'installed-store-cli-update'
            # The preceding backup may restart the original app. The distinct
            # store update must preserve its post-backup runtime and OTA data.
            before_store_update = app_data(identity)
            require(before_store_update[:2] == original[:2], 'installed-cli-post-backup-markers-changed')
            if app_catalogue:
                store_cli.exercise_catalogue_update(sys.modules[__name__], cookie, predecessor, target)
            else:
                store_cli.installed_cli_update(sys.modules[__name__], cookie, predecessor, target)
            require(app_data(identity) == before_store_update, 'installed-cli-update-changed-ota-markers')
            result['installedAppUpdateVerified'] = True
        if dashboard_reset:
            result['phase'] = 'stable-upgraded-dashboard-reset'
            verify_dashboard_reset(cookie, credential, identity, target)
            result['dashboardResetVerified'] = True
    finally:
        http('POST', '/api/auth/logout', cookie=cookie, expect=(204,))
    result.update(phase='complete', source=predecessor[0], target=target[0], targetCommit=target[1], targetDigest=target[2],
                  runtipi=target[3], sentinel=sentinel_pin(target)['version'],
                  markerChecks=2, appAndProxyUninterrupted=True,
                  componentTerminalVerified=True, automaticBackupVerified=not same_runtime, loopbackVerified=True, passed=True)


def timezone_permission_evidence(source):
    # Report fixed mount and ancestor categories only. Do not expose host paths.
    roles = {Path('/'): 'root', Path('/etc'): 'etc', Path('/usr'): 'usr',
             Path('/usr/share'): 'share', Path('/usr/share/zoneinfo'): 'zoneinfo'}
    failures = []
    for mount in source['Mounts']:
        target = mount.get('Destination')
        if target not in ('/etc/localtime', '/etc/timezone'):
            continue
        location = mount.get('Source')
        if not isinstance(location, str):
            continue
        try:
            resolved = Path(location).resolve(strict=True)
            for path in (*reversed(resolved.parents), resolved):
                meta = path.stat()
                if meta.st_uid != 0 or meta.st_mode & 0o022:
                    failures.append({'mount': target.rsplit('/', 1)[1],
                                     'role': roles.get(path, 'file' if path == resolved else 'ancestor'),
                                     'rootOwner': meta.st_uid == 0, 'mode': stat.S_IMODE(meta.st_mode)})
        except OSError:
            continue
    return failures


def bootstrap_refusal_evidence(update, job, snapshot):
    # The exact protected operation is settled before this diagnostic is used.
    # Observe the failed proof from the existing read-only Engine interface.
    host, controller = update.HOST, update.CONTROLLER
    authority, publication = host.AUTHORITY, host.IDENTITY.PUBLICATION
    record_path = STATE / 'controller-updates' / sha(str(snapshot).encode())
    with authority.protected_directory(record_path) as directory:
        with authority.protected_file(directory, 'runtime.json', 16 * 1024 * 1024) as body:
            record = publication.metadata(body, byte_limit=16 * 1024 * 1024, string_limit=2 * 1024 * 1024)
    require(record['snapshot'] == str(snapshot) and record['root'] == str(ROOT) and record['context'] == 'default'
            and record['current'] == job['current'] and record['target'] == job['target'], 'bootstrap-record-identity')
    manager = SimpleNamespace(host=host, authority=authority, root=ROOT, context='default')
    runtime = controller.D.DockerRestoreRuntime(manager)
    source = runtime.inspect('runtipi')
    require(source['Id'] == record['source']['Id'] and source['Image'] == record['source']['Image']
            and source['State']['Running'] is True, 'bootstrap-source-changed')
    result = {
        'bootstrapEnablementRecorded': isinstance(record.get('sourceBootstrapEnablement'), dict),
        'bootstrapProofRecorded': isinstance(record.get('sourceBootstrapProfile'), dict),
        'bootstrapProbePhase': 'unavailable',
    }
    entry = record.get('bootstrapProbes', {}).get('review', {})
    phase = entry.get('phase')
    if phase in ('allocating', 'created', 'starting', 'observed', 'retired'):
        result['bootstrapProbePhase'] = phase
    if phase is None:
        probe = controller.BOOTSTRAP
        try:
            probe.require_image_startup(SimpleNamespace(runtime=runtime, P=publication), {'source': source})
        except (OSError, ValueError, RuntimeError, subprocess.SubprocessError) as error:
            origin = Path(probe.__file__)
            result['bootstrapStartupSites'] = [frame.lineno for frame in traceback.extract_tb(error.__traceback__)
                                                if Path(frame.filename) == origin][-4:]
            result['bootstrapStartupChecked'] = False
            result['bootstrapTimezonePermissions'] = timezone_permission_evidence(source)
        else:
            result['bootstrapStartupChecked'] = True
    identifier = entry.get('id')
    if phase in ('created', 'starting') and isinstance(identifier, str) and re.fullmatch(r'[a-f0-9]{64}', identifier):
        inspected = runtime.inspect(identifier)
        status = inspected['State'].get('Status')
        exit_code = inspected['State'].get('ExitCode')
        result['bootstrapProbeExited'] = status in ('exited', 'dead')
        result['bootstrapProbeExitCode'] = exit_code if type(exit_code) is int and 0 <= exit_code <= 255 else None
    return result


def public_source_readback(target):
    """Recheck the fixed read-only inputs without replaying worker admission."""
    stage = 'load-source-verifier'
    try:
        boot = load('install-orbis', HOST)
        launcher = load('orbis-host-upgrade-launcher', HOST)
        prefix = launcher.RELEASES + target[0] + '/'
        stage = 'launcher'
        wrapper = boot.fetch(prefix + 'install-orbis.py', 1024 * 1024)
        identity = launcher.literal(wrapper, 'EXPECTED_RELEASE')
        require((identity['tag'], identity['commit']) == target[:2], 'readback-launcher-identity-refused')
        stage = 'installer-manifest'
        body = boot.fetch(prefix + boot.MANIFEST, 65536)
        manifest = boot.verify_manifest(body, identity, required=boot.SOURCE_CUSTODY_REQUIRED)
        stage = 'release-manifest'
        core_body = boot.fetch(prefix + 'release-manifest.json', 16384)
        core = json.loads(core_body)
        require(sha(core_body) == manifest['releaseManifestSha256']
                and (core['tag'], core['commit'], core['digest'], core['runtipiCompatibility']) == target[:4],
                'readback-core-identity-refused')
        stage = 'installer-archive'
        archive = boot.fetch(prefix + boot.ARCHIVE, manifest['archiveBytes'])
        _, files = boot.verify_source_package(body, identity, archive)
        if 'gitSourceProof' in manifest:
            stage = 'embedded-git-tree'
            launcher.authenticate_embedded_tree(manifest['gitSourceProof'], target[1], files)
        else:
            stage = 'git-tree'
            launcher.authenticate_tree(boot.fetch, target[1], files)
        stage = 'source-protocol'
        require(launcher.source_protocol(files['scripts/orbis-install.py'], legacy=True) == launcher.PROTOCOL
                and boot._render_installer('release', identity, files['scripts/install-orbis.py']) == wrapper,
                'readback-source-protocol-refused')
    except HTTPError as error:
        return {'stage': stage, 'outcome': 'http-refused', 'status': error.code}
    except (OSError, ValueError, RuntimeError, KeyError, TypeError, AttributeError) as error:
        categories = (OSError, ValueError, RuntimeError, KeyError, TypeError, AttributeError)
        kind = next(category.__name__ for category in categories if isinstance(error, category))
        return {'stage': stage, 'outcome': 'verification-refused', 'kind': kind}
    return {'stage': 'complete', 'outcome': 'verified', 'members': len(files)}


def checkpoint_custody(update, job, snapshot, saved, result):
    try:
        runtime = update.CONTROLLER.ControllerUpdate(update.HOST, ROOT, 'default', snapshot,
                                                       job['current'], job['target'], STATE)
        record = runtime.read()
        require(record.get('checkpoint') == saved['review'], 'checkpoint-controller-binding-refused')
        retirement = runtime.validate_retirement(record) if 'sourceRetirement' in record else {}
        evidence = {
            'sourceEnablementRequired': record.get('sourceBootstrapEnablement') is not None,
            'sourceRetirementPhase': retirement.get('phase'),
            'retirementCheckpointRecorded': bool(retirement.get('checkpointManifestSha256')),
            'checkpointFingerprintRecorded': bool(saved.get('backupFingerprint')),
        }
        result['checkpointControllerCustody'] = evidence
        tools, _ = update.controller_tools('default')
        try:
            manifest = tools.RESTORE.private_json(snapshot / 'storage.json')
        except FileNotFoundError:
            evidence['storageManifestStage'] = 'absent'
        else:
            stage = manifest.get('stage')
            evidence['storageManifestStage'] = (
                stage if manifest.get('plan') == saved['review']['storage']
                and stage in ('copying', 'verifying', 'complete') else 'unverified')
    except (OSError, ValueError, RuntimeError, KeyError, TypeError):
        result.setdefault('checkpointControllerCustody', {})['readback'] = 'unverified'


def observer_return_readback(launcher, directory, operation):
    # These transcripts remain in the private operation namespace. Only fixed
    # states and line numbers in the authenticated toolkit reach the CI result.
    evidence = {}
    try:
        record = launcher.decoded(launcher.read_file(Path('/var/lib/orbis-sentinel/observer-change.json'), 32768))
        if (record.get('ticket', {}).get('binding', {}).get('operationId') == operation
                and record.get('phase') in ('prepared', 'installed', 'complete', 'returning', 'returned', 'recovery-required')):
            evidence['phase'] = record['phase']
    except (OSError, ValueError, KeyError, AttributeError):
        pass
    with launcher.directory(directory) as fd:
        preparations = sorted(name for name in os.listdir(fd) if re.fullmatch(r'sentinel-install-[a-f0-9]{32}', name))
    attempts = []
    if len(preparations) > 16:
        return {**evidence, 'readback': 'many-preparations'}
    for name in preparations:
        scope = directory / name
        with launcher.directory(scope) as fd:
            returns = sorted(name for name in os.listdir(fd) if re.fullmatch(r'observer-return-[a-f0-9]{32}', name))
        if len(returns) > 16:
            return {**evidence, 'readback': 'many-returns'}
        for name in returns:
            path = scope / name
            try:
                stderr = launcher.read_file(path / 'observer-return.stderr', 16384)
                stdout = launcher.read_file(path / 'observer-return.stdout', 65536)
            except FileNotFoundError:
                attempts.append({'transcript': 'missing'})
                continue
            frames = re.findall(rb'File "[^"\r\n]*/activate_release\.py", line ([1-9][0-9]{0,4}), in [a-zA-Z_]+', stderr)
            attempts.append({'transcript': 'complete', 'hasStdout': bool(stdout), 'hasStderr': bool(stderr),
                             'toolkitLines': sorted({int(line) for line in frames})})
    return {**evidence, 'attempts': attempts}


def ota_worker_state(operation):
    supervision = load('orbis-host-upgrade-supervision')
    try:
        unit = supervision.Runtime().unit(supervision.unit_name(operation))
        state = unit['ActiveState']
        return state if state in ('inactive', 'failed', 'active', 'activating', 'deactivating') else 'unverified'
    except (OSError, ValueError, RuntimeError, subprocess.SubprocessError):
        return 'unverified'


def worker_failure_sites(supervision, operation):
    # Publish coordinates from the verified product source only. The journal
    # can contain runtime data and its raw lines must stay on the runner.
    worker = supervision.unit_name(operation)
    output = run(['/usr/bin/journalctl', '--no-pager', '--quiet', '--output=cat',
                  '--lines=100', '_SYSTEMD_UNIT=' + worker], timeout=5, code='worker-failure-journal-unavailable')
    bootstrap = str(supervision.operation_directory(STATE, operation) / 'bootstrap/scripts')
    selected = str(supervision.operation_directory(STATE, operation) / 'selection/scripts')
    origins = (bootstrap, selected, str(HOST))
    files = {item.name for item in SCRIPTS.glob('orbis-*.py')}
    sites = []
    for origin in origins:
        pattern = re.escape(origin) + r'/([a-z0-9-]+\.py)", line ([1-9][0-9]{0,4}), in [a-zA-Z_][a-zA-Z0-9_<>]*'
        locations = [{'file': match[1], 'line': int(match[2])}
                     for match in re.finditer(r'^  File "' + pattern + r'$', output, re.MULTILINE)
                     if match[1] in files]
        sites.extend(locations)
    return sites[-20:]


def _worker_exit_result(operation, claim, supervision):
    properties = ('InvocationID', 'ExecMainPID', 'ExecMainCode', 'ExecMainStatus', 'Result')
    output = run(['/usr/bin/systemctl', 'show', supervision.unit_name(operation), '--no-pager',
                  '--property=' + ','.join(properties)], timeout=4, code='worker-exit-unavailable')
    pairs = [line.split('=', 1) for line in output.splitlines()]
    require(len(pairs) == len(properties) and all(len(pair) == 2 for pair in pairs), 'worker-exit-incomplete')
    fields = dict(pairs)
    require(set(fields) == set(properties), 'worker-exit-incomplete')
    invocation = fields['InvocationID']
    pid_match = fields['ExecMainPID'] == str(claim['pid'])
    if invocation == claim['invocationId'] and pid_match:
        binding = 'invocation-and-pid'
    elif not invocation and pid_match:
        binding = 'pid-only'
    else:
        return {'binding': 'mismatch'}
    result = fields['Result']
    kind = {'1': 'exited', '2': 'signalled', '3': 'core-dumped'}.get(fields['ExecMainCode'], 'unverified')
    evidence = {'binding': binding, 'result': result if result in (
        'success', 'resources', 'protocol', 'timeout', 'exit-code', 'signal', 'core-dump',
        'watchdog', 'start-limit-hit', 'oom-kill', 'exit-condition', 'dependency') else 'unverified', 'exitKind': kind}
    status = fields['ExecMainStatus']
    if kind != 'unverified' and re.fullmatch(r'[0-9]{1,3}', status) and int(status) <= 255:
        evidence['exitStatus'] = int(status)
    return evidence


def _worker_durable_readback(operation, job, result):
    """Observe bounded execution facts without taking the worker lock."""
    evidence = result['otaWorkerReadback'] = {'claim': 'unverified', 'quiescence': 'unverified'}
    launcher, supervision = load('orbis-host-upgrade-launcher'), load('orbis-host-upgrade-supervision')
    root = supervision.operation_directory(STATE, operation)
    request = job['worker']['requestSha256']
    claim = launcher.decoded(launcher.read_file(root / 'claim.json', 16384))
    require(set(claim) == {'schema', 'requestSha256', 'unit', 'unitSha256', 'pid', 'bootId', 'startTime',
                          'invocationId'} and claim['schema'] == 'orbis.host-upgrade-claim.v1'
            and claim['requestSha256'] == request and re.fullmatch('[a-f0-9]{64}', request)
            and claim['unit'] == job['worker']['unit'] == supervision.unit_name(operation)
            and claim['unitSha256'] == sha(supervision.unit_body(STATE, operation))
            and type(claim['pid']) is int and 1 < claim['pid'] < 2**31
            and supervision.INVOCATION.fullmatch(claim['invocationId']),
            'worker-exit-unbound-claim')
    evidence['claim'] = 'matched'
    try:
        evidence['exit'] = _worker_exit_result(operation, claim, supervision)
    except (OSError, ValueError, RuntimeError, TypeError, subprocess.SubprocessError):
        evidence['exit'] = {'binding': 'unavailable'}
    frame = {key: claim[key] for key in ('unit', 'unitSha256', 'pid', 'bootId', 'startTime', 'invocationId')}
    try:
        observed = supervision.observe_quiescence(launcher.Files(), STATE, operation, frame)
        if observed['quiescent'] is True:
            evidence['quiescence'] = 'verified'
    except (OSError, ValueError, RuntimeError, TypeError, KeyError, subprocess.SubprocessError):
        pass
    try:
        receipt = launcher.decoded(launcher.read_file(root / 'component-progress.json', 16384))
        require(set(receipt) == {'schema', 'requestSha256', 'progress'}
                and receipt['schema'] == 'orbis.component-upgrade-progress.v1'
                and receipt['requestSha256'] == request, 'worker-progress-unbound')
        progress = load('orbis-host-sentinel-observer').validate_progress(receipt['progress'])['job']
        require(progress['id'] == operation and progress['targetTag'] == job['targetTag'], 'worker-progress-unbound')
        evidence['lastProgress'] = {key: progress[key] for key in ('state', 'phase')}
    except (OSError, ValueError, RuntimeError, TypeError, KeyError, subprocess.SubprocessError):
        evidence['lastProgress'] = 'unverified'
    try:
        with launcher.directory(root / 'component-journal') as directory:
            evidence['componentJournal'] = 'nonempty' if os.listdir(directory) else 'empty'
    except (OSError, ValueError, RuntimeError):
        evidence['componentJournal'] = 'unverified'


def _worker_toolkit_readback(operation, expected_target, result):
    """Classify just the two known toolkit pins and protected script transcripts."""
    result['otaWorkerToolkit'] = 'unverified'
    launcher = load('orbis-host-upgrade-launcher')
    root = STATE / 'component-upgrades' / operation
    target = launcher.decoded(launcher.read_file(root / 'target-set.json'))
    require((target['core']['commit'], target['core']['digest']) == expected_target[1:3]
            and target['selectionDirectory'] == str(root / 'selection'), 'worker-toolkit-unbound')
    name = 'orbis-sentinel-install.py'
    source = launcher.read_file(root / 'selection/scripts' / name, 1024 * 1024)
    require(sha(source) == target['host']['inventory'][name], 'worker-toolkit-unbound')
    assignments = [node.value for node in ast.parse(source).body if isinstance(node, ast.Assign)
                   and any(isinstance(item, ast.Name) and item.id == 'TOOLKIT' for item in node.targets)]
    require(len(assignments) == 1, 'worker-toolkit-missing-pins')
    pins = ast.literal_eval(assignments[0])
    names = ('activate_release.py', 'stage_release.py')
    for name in names:
        size, fingerprint = pins[name]
        require(type(size) is int and 0 < size < 128 * 1024 and re.fullmatch(r'[a-f0-9]{64}', fingerprint),
                'worker-toolkit-invalid-pin')
    with launcher.directory(root) as directory:
        prepared = sorted(name for name in os.listdir(directory) if re.fullmatch(r'sentinel-install-[a-f0-9]{32}', name))
    require(len(prepared) <= 8, 'worker-toolkit-too-many-attempts')
    observations = []
    for folder in prepared:
        attempt = {}
        for name in names:
            try:
                body = launcher.read_file(root / folder / 'toolkit' / name, 128 * 1024)
            except FileNotFoundError:
                attempt[name] = 'missing'
            else:
                if not body:
                    attempt[name] = 'empty'
                else:
                    attempt[name] = 'matches-target-pin' if pins[name] == (len(body), sha(body)) else 'target-pin-mismatch'
        with launcher.directory(root / folder) as directory:
            present = set(os.listdir(directory))
        # A transcript pair means the command returned, not that it passed.
        require(len(present) <= 128, 'worker-toolkit-too-many-transcripts')
        commands = ('download-activate-release', 'download-stage-release', 'verify-package',
                    'activate-sentinel', 'restore-sentinel')
        attempt['transcriptPairs'] = [name for name in commands if {name + '.stdout', name + '.stderr'} <= present]
        nested = sorted((entry, match[1]) for entry in present
                        if (match := re.fullmatch(r'observer-(spec|observe|prepare|enroll|return|reconcile)-[a-f0-9]{32}', entry)))
        require(len(nested) <= 16, 'worker-toolkit-too-many-observer-attempts')
        returned = set()
        for entry, action in nested:
            with launcher.directory(root / folder / entry) as directory:
                children = set(os.listdir(directory))
            if {'observer-' + action + '.stdout', 'observer-' + action + '.stderr'} <= children:
                returned.add('observer-' + action)
        attempt['transcriptPairs'].extend(sorted(returned))
        observations.append(attempt)
    result['otaWorkerToolkit'] = observations


def readback_update_worker(operation, result):
    result['otaWorkerState'] = ota_worker_state(operation)
    try:
        supervision = load('orbis-host-upgrade-supervision')
        result['otaWorkerFailureSites'] = worker_failure_sites(supervision, operation)
    except (OSError, ValueError, RuntimeError, subprocess.SubprocessError):
        result['otaWorkerFailureSites'] = 'unavailable'


def legacy_overlay_preflight(service, saved):
    """Read the exact installed preflight after a refusal, without reapplying."""
    stage = 'installation'
    try:
        installed = service.HostService(ROOT, 'default', Path('/var/lib/orbis/snapshots'), STATE,
                                        recover_interrupted_job=False)
        runtime = installed.core_overlays().runtime
        stage = 'docker-sockets'
        runtime.live_docker_sockets(allow_stale_controller=True)
        stage = 'controller-snapshot'
        source = runtime.source_snapshot(policy='controller-overlay.v1')
        if source['publication'] != saved['current']:
            return {'stage': 'controller-publication', 'outcome': 'different'}
    except (OSError, ValueError, RuntimeError, TypeError, KeyError, subprocess.SubprocessError) as error:
        frames = traceback.extract_tb(error.__traceback__)
        if error.__cause__ is not None:
            frames.extend(traceback.extract_tb(error.__cause__.__traceback__))
        sites = [f'{path.name}:{frame.lineno}' for frame in frames if (path := Path(frame.filename)).parent == HOST
                 and re.fullmatch(r'orbis-[a-z0-9-]+\.py', path.name)]
        result = {'stage': stage, 'outcome': 'refused', 'installedSites': sites[-6:]}
        if stage == 'docker-sockets':
            comparisons = {'rawOrderChanges': 0, 'actualMountChanges': 0}
            try:
                for name in ('runtipi', 'runtipi-reverse-proxy'):
                    for _ in range(8):
                        before = runtime.inspect(name)
                        after = runtime.inspect(before['Id'])
                        left, right = before['Mounts'], after['Mounts']
                        comparisons['rawOrderChanges'] += left != right
                        comparisons['actualMountChanges'] += sorted(left, key=lambda mount: mount['Destination']) != sorted(
                            right, key=lambda mount: mount['Destination'])
            except (OSError, ValueError, RuntimeError, TypeError, KeyError, subprocess.SubprocessError):
                pass
            else:
                result['mountComparisons'] = comparisons
        return result
    return {'stage': 'controller-snapshot', 'outcome': 'verified'}


def download_readback(digest):
    """Only report fixed signals. Docker messages can contain private URLs."""
    evidence = {}
    try:
        refs = run([*DOCKER, 'image', 'inspect', '--format', '{{json .RepoDigests}}', f'{IMAGE}@{digest}'], timeout=8)
        values = json.loads(refs)
        evidence['downloadDigestPresent'] = isinstance(values, list) and f'{IMAGE}@{digest}' in values
    except (OSError, ValueError, subprocess.SubprocessError):
        evidence['downloadDigestPresent'] = None
    try:
        logs = run(['/usr/bin/journalctl', '-u', 'docker.service', '--since=-90s', '-n', '100',
                    '--quiet', '--no-pager', '--output=cat'], timeout=8).lower()
        signals = {'timeout': ('timeout', 'deadline exceeded'), 'rate-limit': ('too many requests', '429 too many'),
                   'network': ('connection reset', 'unexpected eof', 'no such host'),
                   'unavailable': ('manifest unknown', '503 service unavailable', 'bad gateway'),
                   'storage': ('no space left', 'input/output error'), 'integrity': ('digest mismatch', 'checksum failed')}
        evidence['recentDockerSignals'] = [key for key, terms in signals.items() if any(term in logs for term in terms)]
    except (OSError, ValueError, subprocess.SubprocessError):
        pass
    return evidence


def probe_failed_download(target):
    """Repeat only the image read on the failed disposable runner. Never apply."""
    try:
        update = load('orbis-host-update', HOST)
        update.pull_verified_image('default', dict(image=IMAGE, digest=target[2], tag=target[0]),
                                   ROOT, lambda _: None)
        return 'verified-on-second-read'
    except Exception as error:
        for frame in reversed(traceback.extract_tb(error.__traceback__)):
            if Path(frame.filename) == HOST / 'orbis-host-update.py':
                return f'orbis-host-update.py:{frame.lineno}'
        return 'unavailable'


def failure_readback(environment, result):
    phase = result.get('phase')
    if phase not in ('guided-bridge', 'legacy-in-app-bridge', 'bridge-readback', 'guided-target', 'terminal-readback',
                     'in-app-update-apply', 'checkpoint-recovery', 'committed-recovery', 'installed-private-network',
                     'installed-app-cli', 'installed-store-cli-update', 'installed-pre-effect-status'):
        return
    try:
        upgrade = target_pin(environment)
        if phase == 'in-app-update-apply' and result.get('error') == 'ota-download-not-verified':
            result.update(download_readback(upgrade[2]))
            if environment.get('DRAFT_UPGRADE_CASE') == 'same-runtime-updates':
                result['downloadProbe'] = probe_failed_download(upgrade)
            return
        predecessor = source_pin(upgrade)
        bridge = phase in ('guided-bridge', 'legacy-in-app-bridge', 'bridge-readback')
        source, target, intent = (STABLE, predecessor, 'bridge-intent') if bridge else (predecessor, upgrade, 'apply-intent')
        if (WORK / intent).read_bytes() != (target[2] + '\n').encode('ascii'):
            return
        service = load('orbis-host-service', HOST)
        job = service.read_private(STATE / 'job.json')
        if not job or job.get('target', {}).get('digest') != target[2] or job.get('current', {}).get('digest') != source[2]:
            reviewed = result.get('reviewedPlanId')
            if (isinstance(reviewed, str) and str(uuid.UUID(reviewed, version=4)) == reviewed and
                    result.get('loopbackRoute') == 'update-apply'):
                saved = service.read_private(STATE / f'plan-{reviewed}.json')
                if (saved and saved.get('id') == reviewed and saved.get('target', {}).get('digest') == target[2]
                        and saved.get('current', {}).get('digest') == source[2]):
                    result['reviewedUpdatePlanVerified'] = True
                    receipt = service.read_private(STATE / 'core-overlays' / reviewed / 'acceptance.json')
                    if receipt and receipt.get('phase') in ('allocating', 'abort-approved', 'aborted', 'accepted'):
                        result['updateOverlayAcceptance'] = receipt['phase']
                    elif bridge and result.get('legacyStartTag') == STABLE[0] and job is None:
                        result['legacyOverlayPreflight'] = legacy_overlay_preflight(service, saved)
            return
        state = job.get('state')
        if state in ('complete', 'running', 'interrupted', 'rolled-back', 'failed', 'recovering'):
            result['acceptedJobState'] = state
        operation = job['id']
        if str(uuid.UUID(operation)) != operation:
            return
        inspect_worker = phase in ('in-app-update-apply', 'legacy-in-app-bridge', 'installed-pre-effect-status') or (
            phase == 'guided-target' and result.get('error') == 'commit-interruption-not-observed'
        )
        if inspect_worker and job.get('worker'):
            readback_update_worker(operation, result)
            for observe, data in ((_worker_durable_readback, job), (_worker_toolkit_readback, target)):
                try:
                    observe(operation, data, result)
                except (OSError, ValueError, RuntimeError, TypeError, KeyError, AttributeError, subprocess.SubprocessError):
                    pass
        update = service.UPDATE
        snapshot = Path('/var/lib/orbis/snapshots') / f'orbis-{target[0]}-{operation}'
        journal = service.read_private(update.journal_path(snapshot))
        if journal and journal.get('targetDigest') == target[2] and journal.get('previousDigest') == source[2]:
            stage = journal.get('stage')
            if stage in update.FAILURE_STAGES | update.TERMINAL_STAGES | {'rolling-back', 'rollback-failed', 'recovery-required'}:
                result['producerStage'] = stage
            failure = update.safe_failure(journal)
            result.update(failure)
            if journal.get('backupScope') == update.CONTROLLER.SCOPE:
                try:
                    tools, reader = update.controller_tools('default')
                    reviewed = tools.read_record(update.checkpoint_path(snapshot), ROOT, reader)
                    if reviewed.get('review') == journal.get('checkpoint'):
                        result['checkpointStage'] = reviewed['stage']
                        if phase == 'checkpoint-recovery':
                            checkpoint_custody(update, job, snapshot, reviewed, result)
                    else:
                        result['checkpointStage'] = 'binding-refused'
                except FileNotFoundError:
                    result['checkpointStage'] = 'absent'
                except (OSError, ValueError, RuntimeError, TypeError, KeyError):
                    result['checkpointStage'] = 'unverified'

            if stage == 'aborted' and failure.get('failureCode') == 'source-bootstrap-preservation-unsupported':
                result.update(bootstrap_refusal_evidence(update, job, snapshot))
    except Exception:
        # Secondary readback never changes an outcome or reveals raw state.
        return
    try:
        launcher = load('orbis-host-upgrade-launcher')
        directory = STATE / 'component-upgrades' / operation
        with launcher.directory(directory) as descriptor:
            names = set(os.listdir(descriptor))
        known = {'intake.json': 'intake', 'claim.json': 'claimed', 'selection': 'source-selection-present', 'source-preparation.json': 'source-prepared',
                 'source-checked.json': 'source-authenticated', 'target-set.json': 'target-bound',
                 'execution-intent.json': 'execution-intent', 'component-journal': 'component-journal'}
        result['acceptedCustody'] = [label for name, label in known.items() if name in names]
        if 'claim.json' in names and 'source-preparation.json' not in names:
            result['publicSourceReadback'] = public_source_readback(target)
        if 'target-set.json' in names and 'component-journal' in names:
            target_body = launcher.read_file(directory / 'target-set.json')
            selected = json.loads(target_body)
            require(selected['core']['commit'] == target[1] and selected['core']['digest'] == target[2],
                    'diagnostic-target-mismatch')
            phases, _ = component_journal(directory, operation, target_body)
            result['componentJournalPhases'] = list(phases)
        if phase == 'checkpoint-recovery':
            result['reconciliationClaims'] = sum(bool(re.fullmatch(r'reconciliation-[a-f0-9]{32}\.json', name)) for name in names)
            supervision = load('orbis-host-upgrade-supervision')
            unit = supervision.Runtime().unit(supervision.reconciliation_unit_name(operation))
            if unit['ActiveState'] in ('inactive', 'failed', 'active', 'activating', 'deactivating'):
                result['reconciliationUnitState'] = unit['ActiveState']
            if 'integration-return-intent' in result.get('componentJournalPhases', []):
                result['observerReturnReadback'] = observer_return_readback(launcher, directory, operation)
    except Exception:
        # An incomplete stage or absent custody supplies no authority.
        return


def main():
    if sys.argv[1:] == ['--acquire-drafts']:
        try:
            load('orbis-official-draft-pair', Path(__file__).parent).acquire(sys.modules[__name__], os.environ)
        except Refused as error:
            print(json.dumps({'phase': 'draft-acquisition', 'passed': False, 'error': str(error)}))
            return 1
        except (OSError, ValueError, TypeError, KeyError, BadZipFile, subprocess.SubprocessError) as error:
            # Provider exceptions can include authenticated URLs or response bodies.
            classes = (HTTPError, BadZipFile, OSError, ValueError, TypeError, KeyError, subprocess.SubprocessError)
            details = {'phase': 'draft-acquisition', 'passed': False, 'error': 'draft-acquisition-refused',
                       'failureKind': next(kind.__name__ for kind in classes if isinstance(error, kind))}
            sources = {Path(__file__), Path(__file__).with_name('orbis-official-draft-pair.py'),
                       Path(__file__).with_name('orbis-official-draft-transport.py'),
                       SCRIPTS.parent / '.github/scripts/orbis-core-publisher.py',
                       *(SCRIPTS / name for name in ('orbis-release-check.py', 'orbis-release-policy.py', 'install-orbis.py'))}
            frames = traceback.extract_tb(error.__traceback__)
            site = next((frame for frame in reversed(frames) if Path(frame.filename) in sources), None)
            if site is not None:
                details['failureSite'] = f'{Path(site.filename).name}:{site.lineno}'
            if isinstance(error, HTTPError) and type(error.code) is int and 400 <= error.code <= 599:
                details['httpStatus'] = error.code
            print(json.dumps(details))
            return 1
        print(json.dumps({'phase': 'draft-acquisition', 'passed': True}))
        return 0
    result = {'schema': 'orbis.official-upgrade-runtime.v1', 'passed': False}
    try:
        with ExitStack() as resources:
            fixture(os.environ, result, resources)
    except Refused as error:
        result['error'] = str(error)
        result.update(error.evidence)
    except Exception as error:
        # Emit the exact fixture source coordinate and a fixed exception class
        # only. Installed process and API messages may contain credentials.
        result['error'] = 'fixture-step-failed'
        classes = (OSError, ValueError, RuntimeError, KeyError, TypeError, AttributeError,
                   subprocess.SubprocessError)
        result['failureKind'] = next((kind.__name__ for kind in classes if isinstance(error, kind)), 'other')
        frames = traceback.extract_tb(error.__traceback__)
        result['fixtureFailureLine'] = next((frame.lineno for frame in reversed(frames)
                                             if Path(frame.filename) == Path(__file__)), None)
        if os.environ.get('DRAFT_UPGRADE_CASE') in STOCK_ADOPTION_CASES:
            sources = {Path(__file__).with_name('orbis-official-stock-adoption.py'),
                       Path(__file__).with_name('orbis-official-stock-rollback.py'),
                       *(SCRIPTS / name for name in ('orbis-install-replace.py', 'orbis-install-fresh.py',
                                                    'orbis-install-storage.py', 'orbis-install-detect.py'))}
            location = next((frame for frame in reversed(frames) if Path(frame.filename) in sources), None)
            if location is not None:
                result['stockFailureFile'] = Path(location.filename).name
                result['stockFailureLine'] = location.lineno
    if not result['passed']:
        failure_readback(os.environ, result)
    print(json.dumps(result, sort_keys=True))
    return 0 if result['passed'] else 1


if __name__ == '__main__':
    sys.exit(main())
