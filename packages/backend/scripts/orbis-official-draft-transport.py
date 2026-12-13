"""Exact release response replay for the disposable Linux upgrade fixture."""

from contextlib import contextmanager
from email.message import Message
from hashlib import sha256
from io import BytesIO
import json
import os
from pathlib import Path
import re
import site
import stat
import sys
import time
import urllib.request
from urllib.error import HTTPError
from urllib.response import addinfourl


WORK = Path('/opt/orbis-official-upgrade-fixture')
STATE = Path('/var/lib/orbis/state')
SOURCE_HOLD = 'installed-status-source-check.json'
OPERATION = re.compile(r'[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}')
REPO = 'twentylines/orbis'
SENTINEL_REPO = 'twentylines/orbis-sentinel'
SENTINEL_ARCHIVE_LIMIT = 72 * 1024 * 1024
SENTINEL_BUNDLE_LIMIT = 4 * 1024 * 1024
MODULE = 'orbis_official_draft_fixture_transport'
TAG = re.compile(r'v[0-9]{1,5}\.[0-9]{1,5}\.[0-9]{1,5}(?:-(?:beta|rc)\.[0-9]{1,8})?')
ASSETS = {'install-orbis.py': 1024 * 1024, 'orbis-installer-manifest.json': 65536,
          'orbis-installer.tar.gz': 64 * 1024 * 1024, 'release-manifest.json': 16384}
CORE_MANIFEST = 'release-manifest.json'
QUALIFIED_CORE_MANIFEST = 'qualified-release-manifest.json'
CORE_PUBLISHER_RESPONSE = 'core-publisher-attestation.json'
CORE_PUBLISHER_LIMIT = 4 * 1024 * 1024


def require(condition):
    if not condition:
        raise ValueError('Draft fixture transport binding is invalid')


def private_directory(path):
    path = Path(path)
    require(path == path.resolve(strict=True))
    info = path.lstat()
    require(stat.S_ISDIR(info.st_mode) and info.st_uid == os.geteuid() and not info.st_mode & 0o077)
    return path


def read(path, limit, *, owner=None):
    if owner is None:
        owner = os.geteuid()
    with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), 'rb') as stream:
        info = os.fstat(stream.fileno())
        require(stat.S_ISREG(info.st_mode) and info.st_uid == owner and not info.st_mode & 0o077
                and info.st_nlink == 1 and 0 < info.st_size <= limit)
        body = stream.read(limit + 1)
        require(len(body) == info.st_size)
        return body


def tag_readback_routes(source, origin, tag):
    ref = json.loads(read(source / 'ref.json', 16384))
    response = {f'{origin}/git/ref/tags/{tag}': (source / 'ref.json', 16384)}
    if ref.get('object', {}).get('type') == 'tag':
        tagged = ref['object'].get('sha')
        require(type(tagged) is str and re.fullmatch(r'[a-f0-9]{40}', tagged))
        response[f'{origin}/git/tags/{tagged}'] = (source / 'tag.json', 16384)
    return response


def stable_readback_routes(directory):
    source = private_directory(directory)
    origin = f'https://api.github.com/repos/{REPO}'
    release = json.loads(read(source / 'metadata.json', 512 * 1024))
    run = json.loads(read(source / 'publisher.json', 512 * 1024))
    commit = json.loads(read(source / 'commit.json', 65536))
    tag, run_id, commit_sha, tree_sha = release.get('tag_name'), run.get('id'), commit.get('sha'), commit.get('tree', {}).get('sha')
    require(tag == 'v0.9.1' and type(run_id) is int and run_id > 0
            and all(type(sha) is str and re.fullmatch(r'[a-f0-9]{40}', sha) for sha in (commit_sha, tree_sha))
            and run.get('head_sha') == commit_sha and run.get('conclusion') == 'success')
    responses = {
        f'{origin}/actions/runs/{run_id}': (source / 'publisher.json', 512 * 1024),
        f'{origin}/releases/tags/{tag}': (source / 'metadata.json', 512 * 1024),
        **tag_readback_routes(source, origin, tag),
        f'{origin}/git/commits/{commit_sha}': (source / 'commit.json', 65536),
        f'{origin}/git/trees/{tree_sha}?recursive=1': (source / 'tree.json', 4 * 1024 * 1024),
    }
    return responses


def sentinel_asset_name(pin):
    require(type(pin) is dict and pin.keys() == {'version', 'sha256', 'sourceCommit'}
            and type(pin['version']) is str
            and len(pin['version']) <= 128
            and re.fullmatch(r'[0-9]+\.[0-9]+\.[0-9]+(?:-[A-Za-z0-9]+(?:[.-][A-Za-z0-9]+)*)?', pin['version'])
            and type(pin['sha256']) is str and re.fullmatch(r'[a-f0-9]{64}', pin['sha256'])
            and type(pin['sourceCommit']) is str and re.fullmatch(r'[a-f0-9]{40}', pin['sourceCommit']))
    return f'orbis-sentinel-{pin["version"]}.tar.gz'


def sentinel_routes(directory):
    source = private_directory(directory)
    pin = json.loads(read(source / 'pin.json', 4096))
    asset = sentinel_asset_name(pin)
    base = f'https://github.com/{SENTINEL_REPO}/releases/download/v{pin["version"]}'
    return {
        f'{base}/{asset}': (source / asset, SENTINEL_ARCHIVE_LIMIT),
        f'{base}/{asset}.sigstore.json': (source / (asset + '.sigstore.json'), SENTINEL_BUNDLE_LIMIT),
    }


def routes(directory, tags):
    directory = private_directory(directory)
    require(type(tags) is list and 1 <= len(tags) <= 2
            and all(type(tag) is str and TAG.fullmatch(tag) for tag in tags)
            and len(set(tags)) == len(tags))
    values = {}
    for tag in tags:
        release = private_directory(directory / tag)
        origin = f'https://github.com/{REPO}/releases/download/{tag}'
        limits = dict(ASSETS)
        if os.path.lexists(release / QUALIFIED_CORE_MANIFEST):
            require(not os.path.lexists(release / CORE_MANIFEST))
            limits[QUALIFIED_CORE_MANIFEST] = limits.pop(CORE_MANIFEST)
            values[f'{origin}/{CORE_MANIFEST}'] = None
        for file, limit in limits.items():
            values[f'{origin}/{file}'] = (release / file, limit)
        api = f'https://api.github.com/repos/{REPO}'
        values[f'{api}/releases/tags/{tag}'] = (release / 'metadata.json', 65536)
        values.update(tag_readback_routes(release, api, tag))
        proof = release / CORE_PUBLISHER_RESPONSE
        if os.path.lexists(proof):
            manifest, = (file for file in (CORE_MANIFEST, QUALIFIED_CORE_MANIFEST) if file in limits)
            digest = sha256(read(release / manifest, limits[manifest])).hexdigest()
            route = f'{api}/attestations/sha256:{digest}?per_page=10'
            require(route not in values)
            values[route] = (proof, CORE_PUBLISHER_LIMIT)
    stable = directory / 'stable-readback'
    if os.path.lexists(stable):
        values.update(stable_readback_routes(stable))
    sentinel = directory / 'sentinel'
    if os.path.lexists(sentinel):
        values.update(sentinel_routes(sentinel))
    return values


def replay(original, values):
    def open_url(url, *args, **kwargs):
        address = url.full_url if isinstance(url, urllib.request.Request) else url
        if address not in values:
            return original(url, *args, **kwargs)
        if isinstance(url, urllib.request.Request) and url.get_method() != 'GET':
            raise HTTPError(address, 405, 'Draft fixture supports readback only', {}, None)
        entry = values[address]
        if entry is None:
            raise HTTPError(address, 404, 'Draft fixture has no legacy manifest asset', {}, None)
        path, limit = entry
        body = read(path, limit)
        headers = Message()
        headers['Content-Type'] = 'application/octet-stream'
        headers['Content-Length'] = str(len(body))
        return addinfourl(BytesIO(body), headers, address, 200)
    return open_url


@contextmanager
def hold_source_selection(operation, source, target):
    """Arm only the disposable source-selection fault for this reviewed plan."""
    require(os.environ.get('DRAFT_UPGRADE_CASE') == 'installed-source-selection-status'
            and OPERATION.fullmatch(operation))
    marker = private_directory(WORK) / SOURCE_HOLD
    with os.fdopen(os.open(marker, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600), 'w') as output:
        json.dump({'operation': operation, 'current': source[:3], 'target': target[:3]}, output)
    try:
        yield
    finally:
        marker.unlink()


def hold_exact_source_child(argv):
    """Keep the real parent waiting before its verified source-only child runs."""
    if len(argv) != 5 or argv[1] != 'source-check' or not OPERATION.fullmatch(argv[2]):
        return
    operation = argv[2]
    directory = STATE / 'component-upgrades' / operation
    entry = directory / 'bootstrap/scripts/orbis-host-upgrade-launcher.py'
    if argv != [str(entry), 'source-check', operation, '--state-dir', str(STATE)]:
        return
    marker = WORK / SOURCE_HOLD
    if not os.path.lexists(marker):
        return
    selected = json.loads(read(marker, 4096))
    if selected.get('operation') != operation:
        return
    job = json.loads(read(STATE / 'job.json', 1024 * 1024))
    claim = json.loads(read(directory / 'claim.json', 16384))
    worker = job['worker']
    current, target = ([job[role][key] for key in ('tag', 'commit', 'digest')] for role in ('current', 'target'))
    require(job['id'] == operation and job['state'] == 'running'
            and current == selected['current'] and target == selected['target']
            and claim['schema'] == 'orbis.host-upgrade-claim.v1'
            and claim['pid'] == os.getppid()
            and re.fullmatch(r'[a-f0-9]{32}', claim['invocationId'])
            and claim['invocationId'] == os.environ.get('INVOCATION_ID')
            and claim['unit'] == worker['unit'] == f'orbis-upgrade-{operation}.service'
            and claim['requestSha256'] == worker['requestSha256'])
    deadline = time.monotonic() + 25
    while os.path.lexists(marker) and time.monotonic() < deadline:
        time.sleep(0.025)


def install():
    # The runner startup file loads this in isolated Python processes too.
    # Non-root services and machines without the private fixture are unaffected.
    if sys.platform != 'linux' or os.getuid() != 0 or not WORK.is_dir():
        return
    directory = private_directory(WORK) / 'draft-release-responses'
    tags = json.loads(read(directory / 'tags.json', 4096))
    urllib.request.urlopen = replay(urllib.request.urlopen, routes(directory, tags))
    hold_exact_source_child(sys.argv)


@contextmanager
def activate():
    require(sys.platform == 'linux' and os.getuid() == os.geteuid() == 0
            and os.environ.get('GITHUB_ACTIONS') == 'true'
            and os.environ.get('RUNNER_ENVIRONMENT') == 'github-hosted'
            and os.environ.get('GITHUB_REPOSITORY') == REPO
            and os.environ.get('GITHUB_REF') == 'refs/heads/main')
    private_directory(WORK)
    directory = WORK / 'draft-release-responses'
    values = routes(directory, json.loads(read(directory / 'tags.json', 4096)))
    require(all(read(*entry) for entry in values.values() if entry is not None))
    # Use a protected system site path on disposable Ubuntu. No product source
    # or installed unit is rewritten, including units that use Python -I.
    available = [Path(path) for path in site.getsitepackages() if path.startswith(('/usr/local/lib/', '/usr/lib/'))]
    writable = [path for path in available if path.is_dir() and path == path.resolve(strict=True)
                and all(parent.stat().st_uid == 0 and not parent.stat().st_mode & 0o022
                        for parent in (path, *path.parents))]
    require(writable)
    packages = writable[0]
    module = packages / f'{MODULE}.py'
    startup = packages / 'orbis-official-draft-fixture.pth'
    original = urllib.request.urlopen
    created = []
    try:
        for destination, body in ((module, Path(__file__).read_bytes()),
                                  (startup, f'import {MODULE}; {MODULE}.install()\n'.encode())):
            with destination.open('xb') as output:
                created.append(destination)
                output.write(body)
        urllib.request.urlopen = replay(original, values)
        yield
    finally:
        urllib.request.urlopen = original
        for path in reversed(created):
            path.unlink()
