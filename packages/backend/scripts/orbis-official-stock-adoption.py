"""Exercise a signed installer on a disposable, official Runtipi 4.12 installation."""

import base64
from contextlib import closing
import hashlib
import hmac
from http.client import HTTPConnection, HTTPException
from io import BytesIO
import json
import os
from pathlib import Path
import pwd
import re
import secrets
import stat
import subprocess
import sys
import tarfile
import time
import traceback
from urllib.request import urlopen


TAG = 'v4.12.0'
STOCK = 'ghcr.io/runtipi/runtipi'
INDEX = 'sha256:24ec6bbe57f9da03765c6db5bcf7b3914719dba5ec81670ade73d4ae880e5d13'
RELEASE = f'https://github.com/runtipi/runtipi/releases/download/{TAG}'
# Official binary archive, native OCI config and ELF machine values.
SOURCES = {
    'amd64': ('x86_64', '79e8e11dc7de5479c31403a5b4614431880d43a113e2fb32586bc1e5823d8efa',
              'sha256:eafec50a372815ca84d5a501bf479f8a458c00c1bd277ff5536fa6cbcf6810e0', 62),
    'arm64': ('aarch64', '5217fe9b7dee6f344b75b88f3762c6bb4841de41c01cd4c3450bb9f2c5cb2a2c',
              'sha256:0b39afdb7a6f9939c52afc20d89fa8919015411d83121e0f1aafedb656a001c6', 183),
}
ROLLBACK = 'stock-412-fresh-rollback'
MODES = {'stock-412-keep': 'keep', 'stock-412-fresh': 'fresh', ROLLBACK: 'fresh'}
STORE = 'orbis-stock-fixture'
APP = 'retained-app'
URN = f'{APP}:{STORE}'
PROJECT = f'{APP}_{STORE}'
LEDGER = 'SELECT count(*) FROM drizzle.__drizzle_migrations;'


def cli_body(blob, arch):
    machine, archive, _, elf = SOURCES[arch]
    if hashlib.sha256(blob).hexdigest() != archive:
        raise ValueError('stock-cli-archive-digest-refused')
    with tarfile.open(fileobj=BytesIO(blob), mode='r:gz') as package:
        item = package.next()
        if (item is None or not item.isfile() or item.name != f'runtipi-cli-linux-{machine}'
                or not 1 <= item.size <= 32 * 1024**2 or package.next() is not None):
            raise ValueError('stock-cli-archive-members-refused')
        with closing(package.extractfile(item)) as source:
            raw = source.read(item.size + 1)
        if (len(raw) != item.size or raw[:6] != b'\x7fELF\x02\x01'
                or int.from_bytes(raw[18:20], 'little') != elf):
            raise ValueError('stock-cli-binary-architecture-refused')
        return raw


def write_file(path, body, mode=0o600):
    descriptor = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, mode)
    with os.fdopen(descriptor, 'wb') as stream:
        stream.write(body)
        os.fsync(stream.fileno())


def stock_start(runtime, arch):
    runtime.require(not runtime.run(runtime.DOCKER + ['volume', 'ls', '-q', '--filter',
                                                       'label=com.docker.compose.project=runtipi']),
                    'stock-volume-preexists')
    machine, _, expected_image, _ = SOURCES[arch]
    with urlopen(f'{RELEASE}/runtipi-cli-linux-{machine}.tar.gz', timeout=50) as response:
        blob = response.read(8 * 1024**2 + 1)
    runtime.require(len(blob) <= 8 * 1024**2, 'stock-cli-archive-too-large')
    runtime.ROOT.mkdir(mode=0o750)
    binary = runtime.ROOT / 'runtipi-cli'
    write_file(binary, cli_body(blob, arch), 0o700)
    override = runtime.WORK / 'stock-ports.conf'
    write_file(override, f'NGINX_PORT={runtime.PORT}\nNGINX_PORT_SSL={runtime.TLS_PORT}\n'.encode())
    runtime.run([str(binary), 'prepare', '--env-file', str(override)], timeout=90, code='stock-cli-prepare-refused')
    runtime.require((runtime.ROOT / 'VERSION').read_text().strip() == TAG, 'stock-cli-tag-refused')
    config = runtime.ROOT / 'docker-compose.yml'
    runtime.require(config.is_file() and not config.is_symlink(), 'stock-cli-compose-refused')
    compose = runtime.DOCKER + ['compose', '--project-name', 'runtipi', '--env-file', str(runtime.ROOT / '.env'),
                                '--file', str(config)]
    pinned = f'{STOCK}@{INDEX}'
    runtime.run(runtime.DOCKER + ['pull', pinned], timeout=300, code='stock-oci-pull-refused')
    inspection = ['image', 'inspect', '--format', '{{.Id}} {{.Os}}/{{.Architecture}}']
    accepted_image_ids = {expected_image, INDEX}
    runtime.require(runtime.run(runtime.DOCKER + inspection + [pinned]) in {
        f'{image_id} linux/{arch}' for image_id in accepted_image_ids
    },
                    'stock-oci-identity-refused')
    runtime.run(runtime.DOCKER + ['tag', pinned, f'{STOCK}:{TAG}'], code='stock-oci-tag-refused')
    runtime.run(compose + ['pull', 'runtipi-db', 'runtipi-queue', 'runtipi-reverse-proxy'],
                timeout=300, code='stock-control-image-pull-refused')
    runtime.run(compose + ['up', '--detach', '--pull', 'never', '--no-build'], timeout=170, code='stock-start-refused')
    stock_image = runtime.load('orbis-install-fresh').stock_controller_image
    deadline = time.monotonic() + 110
    while time.monotonic() < deadline:
        try:
            context, _ = runtime.http('GET', '/api/user-context')
            identity = runtime.run(runtime.DOCKER + ['inspect', '--format',
                '{{.Config.Image}} {{.Image}} {{.State.Health.Status}}', 'runtipi'])
            if context.get('isConfigured') is False:
                if identity == f'{STOCK}:{TAG} {expected_image} healthy':
                    return
                if identity == f'{STOCK}:{TAG} {INDEX} healthy':
                    # A containerd store reports the index ID. Inspect the selected
                    # platform descriptor without recording the full environment.
                    descriptor = json.loads(runtime.run(runtime.DOCKER + ['inspect', '--format',
                        '{{json .ImageManifestDescriptor}}', 'runtipi']))
                    if stock_image({'Image': INDEX, 'ImageManifestDescriptor': descriptor}) and descriptor['platform']['architecture'] == arch:
                        return
        except (OSError, HTTPException, runtime.Refused):
            pass
        time.sleep(1)
    raise runtime.Refused('stock-source-readiness-refused')


def query(runtime, sql):
    return runtime.run(runtime.DOCKER + ['exec', 'runtipi-db', 'psql', '-XqAt', '-v', 'ON_ERROR_STOP=1',
                                         '-U', 'tipi', '-d', 'tipi', '-c', sql],
                       timeout=30, code='stock-fixture-database-query-refused')


def seed(runtime, target, cookie, marker, *, store_cli=None):
    base = runtime.ROOT
    installed = base / 'apps' / STORE / APP
    installed.mkdir(parents=True)
    data = base / 'app-data' / STORE / APP / 'data'
    data.mkdir(parents=True)
    write_file(data / 'marker', marker.encode())
    (data / 'marker-link').symlink_to('marker')
    image = f'{runtime.IMAGE}@{target[2]}'
    runtime.run(runtime.DOCKER + ['pull', image], timeout=300, code='stock-fixture-app-image-refused')
    compose = {'services': {'web': {
        'image': image, 'entrypoint': ['node', '-e'], 'command': ['setInterval(()=>{},1000)'],
        'network_mode': 'none', 'restart': 'unless-stopped', 'healthcheck': {'disable': True},
        'volumes': [f'{data}:/fixture'], 'labels': {'runtipi.managed': 'true', 'runtipi.appurn': URN},
    }}}
    store_url = 'https://example.invalid'
    config = {'id': APP, 'name': 'Retained app', 'version': '1.0.0'}
    settings = {}
    if store_cli is not None:
        store_url = store_cli.STORE_URL
        config = store_cli.package_info(APP, 1)
        settings = {'openPort': False, 'exposed': False, 'exposedLocal': False, 'maxBackups': 2}
        compose['services']['web']['volumes'] = [f'{data}:/ota-data']
        compose['services']['web']['labels']['io.orbis.cli-update-revision'] = '1'
    write_file(installed / 'config.json', json.dumps(config).encode())
    config_file = installed / 'docker-compose.generated.yml'
    write_file(config_file, json.dumps(compose).encode())
    query(runtime, f"""
      BEGIN;
      INSERT INTO public.app_store (slug, name, url, hash) VALUES ('{STORE}', 'Retained Store', '{store_url}', 'fixture');
      INSERT INTO public.app(app_store_slug,app_name,status,migrations_baselined,config,open_port)
        VALUES ('{STORE}','{APP}','running',true,'{json.dumps(settings)}',{'true' if store_cli is None else 'false'});
      INSERT INTO public.app_migration(app_id,migration_id)
        SELECT id,'2026-baseline' FROM public.app WHERE app_store_slug='{STORE}' AND app_name='{APP}';
      COMMIT;
    """)
    url = 'https://example.invalid/' + marker
    runtime.http('POST', '/api/links', body={'title': 'Retained link', 'url': url, 'description': 'Stock adoption fixture',
                                            'isVisibleOnGuestDashboard': False}, cookie=cookie, expect=(200, 201))
    runtime.run(runtime.DOCKER + ['compose', '--project-name', PROJECT, '--project-directory', str(installed),
                                  '--file', str(config_file), 'up', '-d', '--pull', 'never', '--no-build'],
                timeout=90, code='stock-fixture-app-start-refused')


def app_data(runtime, marker):
    data = runtime.ROOT / 'app-data' / STORE / APP / 'data'
    runtime.require((data / 'marker').read_bytes() == marker.encode()
                    and (data / 'marker-link').is_symlink() and os.readlink(data / 'marker-link') == 'marker',
                    'stock-fixture-app-bytes-refused')
    identity = runtime.run(runtime.DOCKER + ['ps', '-q', '--no-trunc', '--filter',
                                             f'label=com.docker.compose.project={PROJECT}'])
    runtime.require(re.fullmatch(r'[a-f0-9]{64}', identity), 'stock-fixture-app-identity-refused')
    started = runtime.run(runtime.DOCKER + ['inspect', '--format', '{{.State.StartedAt}}', identity])
    # psql -c returns the last command's result. Leave the read as one SELECT.
    state = json.loads(query(runtime, f"""
      SELECT json_build_array(a.id,a.status,a.migrations_baselined,a.config,s.url,m.migration_id)
      FROM public.app a JOIN public.app_store s ON s.slug=a.app_store_slug
      JOIN public.app_migration m ON m.app_id=a.id
      WHERE s.slug='{STORE}' AND a.app_name='{APP}';
    """))
    runtime.require(len(state) == 6 and state[1:3] == ['running', True] and state[-1] == '2026-baseline',
                    'stock-fixture-app-metadata-refused')
    return identity, started, state


def credential(runtime):
    replacement = runtime.load('orbis-install-replace')
    reader = replacement.APPS.Docker('default')
    raw = replacement.inspect(reader, 'runtipi')
    volume = replacement.cli_volume(reader, raw)
    snapshot = replacement.FRESH.cli_credential(volume)
    key = Path(volume['Source']) / 'cli-secret'
    info = key.lstat()
    runtime.require(stat.S_ISREG(info.st_mode) and info.st_uid == 0 and stat.S_IMODE(info.st_mode) == 0o600,
                    'stock-cli-key-permissions-refused')
    secret = key.read_bytes()
    runtime.require(hashlib.sha256(secret).hexdigest() == snapshot['sha256'], 'stock-cli-key-readback-refused')
    return volume, snapshot, secret


def cli_token(key):
    def encode(data):
        return base64.urlsafe_b64encode(data).rstrip(b'=')

    now = int(time.time())
    payload = json.dumps({'sub': 'cli', 'iat': now, 'nbf': now, 'exp': now + 120}).encode()
    signing = encode(b'{"alg":"HS256","typ":"JWT"}') + b'.' + encode(payload)
    return (signing + b'.' + encode(hmac.digest(key, signing, 'sha256'))).decode()


def link_access(runtime, *, token=None, cookie=None):
    headers = {'Accept': 'application/json', 'Origin': f'http://127.0.0.1:{runtime.PORT}'}
    if token is not None:
        headers['Authorization'] = 'Bearer ' + token
    elif cookie is not None:
        headers.update(runtime.dashboard_session_headers(cookie))
    with closing(HTTPConnection('127.0.0.1', runtime.PORT, timeout=12)) as connection:
        connection.request('GET', '/api/links', headers=headers)
        reply = connection.getresponse()
        payload = reply.read(65537)
        runtime.require(len(payload) <= 65536, 'stock-link-response-too-large')
        return reply.status, json.loads(payload) if reply.status == 200 else None


def shared_fixture_root(runtime, environment):
    # Only this disposable native case uses a traversable parent. The rest of
    # the fixture's state, signed responses and credentials stay under WORK.
    uid = environment.get('SUDO_UID', '')
    runtime.require(os.geteuid() == 0 and re.fullmatch(r'[1-9][0-9]{0,9}', uid),
                    'stock-fixture-runner-identity-refused')
    user = pwd.getpwuid(int(uid))
    runtime.require(user.pw_name == 'runner', 'stock-fixture-runner-identity-refused')
    parent = runtime.WORK.with_name(runtime.WORK.name + '-stock-data')
    parent.mkdir(mode=0o755)
    descriptor = os.open(parent, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC)
    try:
        name = 'system.posix_acl_default'
        if name in os.listxattr(descriptor):
            os.removexattr(descriptor, name)
        os.fchmod(descriptor, 0o755)
    finally:
        os.close(descriptor)
    runtime.ROOT = parent / 'server'
    return user


def authorize_fresh_fixture(runtime, manifest, user):
    # This review writes the standalone approval only for the brand-new,
    # separately verified disposable fixture under the hosted-runner guard.
    replacement = runtime.load('orbis-install-replace')
    legacy, host = replacement.OWNERSHIP.L, replacement.HOST
    reader = replacement.APPS.Docker('default')
    root = runtime.ROOT
    layout = host.AUTHORITY.LAYOUT
    os.chown(root, user.pw_uid, user.pw_gid, follow_symlinks=False)
    runtime.require(root.stat().st_uid == user.pw_uid and stat.S_IMODE(root.parent.stat().st_mode) == 0o755,
                    'stock-fixture-shared-custody-refused')
    layout.STATE_ROOT.mkdir(mode=0o700, parents=True, exist_ok=True)
    selected = layout.review(root, reader.daemon(), reader.context)
    enrolled = layout.prepare(root, reader.daemon(), reader.context, layout.plan_sha256(selected))
    runtime.require(enrolled['plan'] == selected and selected['ancestry'][-1]['uid'] == user.pw_uid,
                    'stock-fixture-layout-enrollment-refused')
    with host.host_lock(root) as descriptor:
        reader.lock_fd = descriptor
        review = legacy.review(host, root, reader, manifest)
        entries = review.get('stockPermissionPlan', {}).get('entries', {})
        runtime.require(review.get('custody', {}).get('kind') == 'adopted'
                        and entries.get('.env', {}).get('mode') == 0o664
                        and entries.get('state', {}).get('mode') == 0o777,
                        'stock-fixture-upstream-permissions-refused')
        body = {'schema': legacy.AUTHORIZATION, 'policy': legacy.POLICY,
                'planSha256': legacy.K.digest(review), 'approvalId': secrets.token_hex(32)}
        write_file(legacy.authorization_path(root, host, reader), legacy.K.canonical(body) + b'\n')
        with legacy.authorized(host, root, reader, manifest) as authorized:
            runtime.require(authorized.verify()['planSha256'] == body['planSha256'], 'stock-fresh-fixture-authorization-refused')


REPLACEMENT_STAGES = {
    'reviewed', 'checkpointing', 'checkpointed', 'converting-database', 'database-converted',
    'retaining-original', 'holding', 'held', 'resetting', 'reset', 'resuming', 'resumed',
    'committing', 'complete', 'rolling-back', 'rolled-back',
}


def transaction_directories(workdir, prefix):
    return [path for root in ('*', 'release-*/selection')
            for path in (workdir / 'custody').glob(f'{root}/transactions/{prefix}-*')]


def replacement_directories(workdir):
    return transaction_directories(workdir, 'replacement')


def capture_replacement_progress(workdir, progress):
    directories = replacement_directories(workdir)
    if len(directories) != 1:
        return
    journal = directories[0] / 'transaction.json'
    try:
        if journal.stat().st_size > 8 * 1024 * 1024:
            return
        record = json.loads(journal.read_bytes())
    except (OSError, UnicodeError, ValueError):
        return
    stage = record.get('stage') if isinstance(record, dict) else None
    if not isinstance(stage, str) or stage not in REPLACEMENT_STAGES:
        return
    observation = {'stage': stage}
    phase, candidate = record.get('candidatePhase'), record.get('candidate')
    if phase in ('hold', 'resume', 'normal'):
        observation['candidatePhase'] = phase
    if isinstance(candidate, dict):
        observation['candidate'] = 'validated' if candidate.get('validated') is True else 'created'
    elif isinstance(record.get('createdId'), str):
        observation['candidate'] = 'created'
    if len(progress) < 48 and (not progress or observation != progress[-1]):
        progress.append(observation)


def replacement_failure(runtime, workdir, signals):
    directories = replacement_directories(workdir)
    if len(directories) != 1:
        return {}
    directory, = directories
    child = directory / 'apply-0.stderr.json'
    result = {'childStarted': child.is_file()}
    if result['childStarted']:
        _, evidence = runtime.installer_failure(child, signals)
        if evidence.get('installerFailureSites'):
            result['childSites'] = evidence['installerFailureSites']
    journal = directory / 'transaction.json'
    if journal.is_file() and journal.stat().st_size <= 8 * 1024 * 1024:
        try:
            record = json.loads(journal.read_bytes())
        except (OSError, UnicodeError, ValueError):
            return {**result, 'stage': 'unreadable'}
        if not isinstance(record, dict):
            return {**result, 'stage': 'unclassified'}
        result['stage'] = record.get('stage') if record.get('stage') in REPLACEMENT_STAGES else 'unclassified'
        permit = record.get('ownershipPermit')
        operation = permit.get('operationId') if isinstance(permit, dict) else None
        if isinstance(operation, str) and re.fullmatch(r'[a-f0-9]{64}', operation):
            root = runtime.ROOT
            namespace = Path('/var/lib/orbis/state/installations') / hashlib.sha256(os.fsencode(str(root))).hexdigest()
            binding = hashlib.sha256(json.dumps({'root': str(root)}, separators=(',', ':')).encode()).hexdigest()
            prefix = f'.orbis-fresh-ownership-{binding}-{operation}'
            phases = ('cutover', 'stock-mode-intent', 'stock-mode-prepared', 'hold', 'reset-intent', 'reset',
                      'birth', 'resume', 'forward', 'normal', 'complete', 'rollback', 'restored', 'rolled-back',
                      'abort', 'aborted')
            result['phases'] = [phase for phase in phases if (namespace / f'{prefix}.{phase}.json').is_file()]
            rollback = namespace / f'{prefix}.rollback.json'
            try:
                if rollback.stat().st_size <= 65536:
                    data = json.loads(rollback.read_bytes())
                    if data.get('operationId') == operation and data.get('name') == 'rollback':
                        staged = data['data'].get('staged')
                        if type(staged) is bool:
                            result['stagedBeforeRollback'] = staged
            except (OSError, UnicodeError, ValueError, AttributeError, KeyError):
                pass
    return result



def held_replacement_readback(runtime, workdir, target, inventory):
    """Recheck the retained fixture's hold predicates with the released readers."""
    if runtime.ROOT != Path('/opt/orbis-official-upgrade-fixture-stock-data/server'):
        return {'phase': 'fixture-root-refused'}
    directories = replacement_directories(workdir)
    if len(directories) != 1:
        return {'phase': 'replacement-directory-refused'}
    directory, = directories
    selected = directory.parent.parent
    scripts = selected / 'scripts'
    phase = 'source'
    try:
        launcher = runtime.load('orbis-host-upgrade-launcher')
        core = launcher.decoded(launcher.read_file(selected / 'release-manifest.json', 16384))
        if tuple(core[key] for key in ('tag', 'commit', 'digest')) != target[:3]:
            return {'phase': 'released-manifest-refused'}
        for name, (size, digest) in inventory.items():
            content = launcher.read_file(selected / name, max(size, 1), private=False)
            if (len(content), runtime.sha(content)) != (size, digest):
                return {'phase': 'released-member-refused'}
        record = launcher.decoded(launcher.read_file(directory / 'transaction.json', 8 * 1024 * 1024))
        if record.get('stage') != 'held':
            return {'phase': 'held-transaction-unavailable'}
        replacement = runtime.load('orbis-install-replace', scripts)
        reader = replacement.APPS.Docker('default')
        phase = 'custody'
        with replacement.HOST.credential_fence_lock(runtime.ROOT, reader.context) as guard:
            reader.lock_fd = replacement.HOST.LOCK_DESCRIPTOR.get()
            issuer = replacement.ownership_issuer(runtime.ROOT, reader, guard)
            with issuer.transaction(guard, record, record['ownershipPermit']) as permit:
                phase = 'cutover'
                permit._cutover(record)
                phase = 'staged'
                permit._staged(record)
                phase = 'hold'
                permit._runtime().hold(record)
        return {'phase': 'verified-after-failure'}
    except Exception as error:
        # Report only fixed stages and line numbers from verified archive code.
        sites = []
        for frame in traceback.extract_tb(error.__traceback__):
            path = Path(frame.filename)
            if path.parent == scripts and 'scripts/' + path.name in inventory:
                sites.append(f'{path.name}:{frame.lineno}')
        return {'phase': phase, 'sites': sites[-12:]}


def stock_hold_trace(runtime, workdir, target, mode):
    """Observe the first error in the held draft on its disposable runner."""
    if (mode != 'fresh' or target[:2] != ('v0.9.9', 'b8a6558101f0dc6363ef974bbe8304f1ad781ba8')
            or os.environ.get('GITHUB_SHA') == target[1]
            or runtime.ROOT != Path('/opt/orbis-official-upgrade-fixture-stock-data/server')):
        return None
    directory = workdir / 'trace'
    directory.mkdir(mode=0o700)
    write_file(directory / 'sitecustomize.py', b"""import json
import os
from pathlib import Path
import sys

script = Path(sys.argv[0])
workspace = Path(__file__).parent.parent
if (os.geteuid() == 0 and script.is_absolute() and script.name == 'orbis-install-replace.py'
        and script.is_relative_to(workspace / 'custody')
        and sys.argv[1:3] == ['apply', '/opt/orbis-official-upgrade-fixture-stock-data/server']):
    def failure(frame, event, arg):
        if event == 'exception':
            stack = []
            trace = arg[2]
            while trace:
                path = Path(trace.tb_frame.f_code.co_filename)
                if path.parent == script.parent:
                    stack.append(['scripts/' + path.name, trace.tb_lineno])
                trace = trace.tb_next
            output = Path(__file__).with_name('observed.json')
            try:
                fd = os.open(output, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
            except FileExistsError:
                return failure
            with os.fdopen(fd, 'w') as stream:
                json.dump(stack[-12:], stream)
        return failure

    def call(frame, event, arg):
        if (event == 'call' and frame.f_code.co_name == '_apply_record'
                and frame.f_code.co_filename == str(script)):
            frame.f_trace_lines = False
            return failure
        return None

    sys.settrace(call)
""")
    return directory


def stock_hold_sites(directory, inventory):
    observed = directory / 'observed.json'
    if not observed.is_file() or observed.stat().st_size > 4096:
        return []
    try:
        sites = json.loads(observed.read_bytes())
        if not isinstance(sites, list) or len(sites) > 12:
            return []
        return [f'{name.removeprefix("scripts/")}:{line}' for name, line in sites
                if name in inventory and type(line) is int and 0 < line < 50000]
    except (OSError, ValueError, TypeError):
        return []


def guided_adoption(runtime, target, release, mode):
    workdir = runtime.WORK / 'stock-adoption'
    workdir.mkdir(mode=0o700)
    channel = 'nightly' if '-' in target[0] else 'stable'
    launcher, signals, inventory = release
    nightly = ['--accept-nightly'] if channel == 'nightly' else []
    log_path = workdir / 'installer.log'
    progress = []
    trace = stock_hold_trace(runtime, workdir, target, mode)
    child_env = runtime.ENV if trace is None else {**runtime.ENV, 'PYTHONPATH': str(trace), 'PYTHONDONTWRITEBYTECODE': '1'}
    command = [sys.executable, '-I', '-B', str(launcher), '--work-dir', str(workdir / 'custody'),
               '--root', str(runtime.ROOT), '--docker-context', 'default', '--channel', channel,
               '--mode', mode, '--yes', '--host-writers-stopped', '--no-animation', '--no-color', *nightly]
    with log_path.open('xb') as log, subprocess.Popen(
        command, env=child_env, cwd=runtime.WORK, stdin=subprocess.DEVNULL, stdout=log, stderr=log,
    ) as process:
        deadline = time.monotonic() + 900
        try:
            while process.poll() is None:
                capture_replacement_progress(workdir, progress)
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    raise subprocess.TimeoutExpired(command, 900)
                time.sleep(min(remaining, 0.2))
        except BaseException:
            process.kill()
            process.wait()
            raise
        capture_replacement_progress(workdir, progress)
    if process.returncode:
        code, evidence = runtime.installer_failure(log_path, signals)
        if evidence.get('installerStep') == 'enable-sentinel':
            directories = transaction_directories(workdir, 'sentinel-install')
            if len(directories) == 1:
                directory = directories[0]
                activation = directory / 'activate-sentinel.stdout'
                error = directory / 'activate-sentinel.stderr'
                outcome = 'unrecorded'
                if activation.is_file() and error.is_file():
                    if activation.stat().st_size <= 65536:
                        try:
                            status = json.loads(activation.read_bytes())
                        except (UnicodeError, ValueError):
                            status = None
                        if isinstance(status, dict) and status.get('activated') is True:
                            outcome = 'activated'
                    if outcome != 'activated' and error.stat().st_size:
                        outcome = 'failed'
                evidence['installerSentinelOutcome'] = outcome
                journal = Path('/var/lib/orbis-sentinel/activation.json')
                if journal.is_file() and journal.stat().st_size <= 65536:
                    try:
                        phase = json.loads(journal.read_bytes()).get('phase')
                    except (AttributeError, UnicodeError, ValueError):
                        phase = None
                    if phase in ('prepared', 'complete', 'rolled-back', 'recovery-required'):
                        evidence['installerSentinelPhase'] = phase
        if evidence.get('installerStep') == 'apply-replacement':
            evidence['installerReplacementEvidence'] = replacement_failure(runtime, workdir, signals)
            evidence['installerReplacementProgress'] = progress
            if mode == 'fresh' and evidence['installerReplacementEvidence'].get('stage') == 'held':
                evidence['installerHeldReadback'] = held_replacement_readback(runtime, workdir, target, inventory)
        if trace is not None:
            evidence['installerOriginalFailureSites'] = stock_hold_sites(trace, inventory)
        raise runtime.Refused(code, installerExitCode=process.returncode, **evidence)
    if trace is not None:
        raise runtime.Refused('stock-fresh-tracing-completed-without-failure')


def verify_catalogue_update(runtime, store_cli, cookie, original, marker, source, target):
    source_image, target_image = (f'{runtime.IMAGE}@{pin[2]}' for pin in (source, target))
    runtime.require(source_image != target_image, 'stock-catalogue-images-must-differ')
    with store_cli.catalogue_fixture(runtime, APP, source_image, target_image, marker) as (worktree, bare, revisions):
        try:
            store_cli.refresh_catalogue(runtime, cookie)
            runtime.require(store_cli.deployment(runtime, cookie, URN, 1, 1, source_image, marker) == original[0],
                            'stock-catalogue-original-app-refused')
        except runtime.Refused as error:
            raise runtime.Refused(str(error), stockCataloguePhase='first-revision', **error.evidence) from None
        store_cli.update_deployment(runtime, cookie, URN, worktree, bare, revisions[1], source_image, target_image,
                                    marker, original[0])
        updated = app_data(runtime, marker)
        # The normal updater fills configuration defaults missing on the stock row.
        # Preserve the row identity, running state, catalogue and baseline independently.
        after, before = updated[2], original[2]
        runtime.require(updated[0] != original[0] and after[:3] == before[:3] and after[4:] == before[4:]
                        and all(after[3].get(key) == value for key, value in before[3].items()),
                        'stock-catalogue-app-identity-or-ledger-changed')


def run(runtime, environment, result, target, release):
    case = environment['DRAFT_UPGRADE_CASE']
    mode = MODES[case]
    arch = environment['DRAFT_ARCHITECTURE']
    result['phase'] = 'stock-source'
    user = shared_fixture_root(runtime, environment) if mode == 'fresh' else None
    stock_start(runtime, arch)
    runtime.require(query(runtime, LEDGER) == '34', 'stock-source-ledger-size-refused')
    # Stock Runtipi validates the first operator name as an email address.
    old = {'username': f'stock-{secrets.token_hex(8)}@example.com', 'password': secrets.token_urlsafe(32)}
    result['phase'] = 'stock-source-register'
    old_cookie = runtime.session('register', old)
    marker = secrets.token_hex(16)
    result['phase'] = 'stock-source-seed'
    store_cli = None
    fixture_pin = target
    if environment.get('DRAFT_VERIFY_CATALOGUE_UPDATE') == 'true':
        store_cli = runtime.load('orbis-official-store-cli', Path(__file__).parent)
        fixture_pin = runtime.source_pin(target)
    seed(runtime, fixture_pin, old_cookie, marker, store_cli=store_cli)
    result['phase'] = 'stock-source-app-readback'
    original_app = app_data(runtime, marker)
    result['phase'] = 'stock-source-cli-readback'
    cli_before = credential(runtime)
    runtime.require(link_access(runtime, token=cli_token(cli_before[2]))[0] == 200, 'stock-cli-source-access-refused')
    result['phase'] = 'stock-source-link-readback'
    _, original_links = link_access(runtime, cookie=old_cookie)
    runtime.require(len(original_links['links']) == 1, 'stock-source-linked-record-refused')
    result.update(stockRelease=TAG, stockImageIndex=INDEX, stockCliArchiveSha256=SOURCES[arch][1],
                  stockSourceVerified=True)
    if mode == 'fresh':
        directory = runtime.WORK / 'draft-release-responses' / target[0]
        manifest = json.loads((directory / runtime.QUALIFIED_CORE_MANIFEST).read_bytes())
        runtime.require(tuple(manifest[name] for name in ('tag', 'commit', 'digest')) == target[:3],
                        'stock-fresh-target-custody-refused')
        result['phase'] = 'stock-fresh-authorization'
        authorize_fresh_fixture(runtime, manifest, user)
    if case == ROLLBACK:
        result['phase'] = 'stock-permission-interruption'
        rollback = runtime.load('orbis-official-stock-rollback', Path(__file__).parent)
        original = rollback.data_snapshot(runtime.ROOT)
        original_environment = (runtime.ROOT / '.env').read_bytes().splitlines()
        evidence = rollback.exercise(runtime, target, release)
        result['phase'] = 'stock-rollback-readback'
        actual_app = app_data(runtime, marker)
        _, returned_links = link_access(runtime, cookie=runtime.session('login', old))
        restored = rollback.data_snapshot(runtime.ROOT)
        original_volume, original_cli, original_key = cli_before
        restored_volume, restored_cli, restored_key = credential(runtime)
        checks = {
            'databaseLedger': query(runtime, LEDGER) == '34',
            'appIdentity': actual_app[0] == original_app[0],
            'appMetadata': actual_app[2] == original_app[2],
            # Rollback restores authenticated contents and permissions. Copying
            # the protected snapshot may give its files new inodes/timestamps.
            'cliCredential': (
                restored_volume == original_volume and restored_key == original_key
                and restored_cli['sha256'] == original_cli['sha256']
                and restored_cli['file'][2:5] == original_cli['file'][2:5]
                and restored_cli['directory'][2:5] == original_cli['directory'][2:5]
            ),
            'accountLinks': returned_links == original_links,
            'cliAccess': link_access(runtime, token=cli_token(cli_before[2]))[0] == 200,
        }
        if restored != original or not all(checks.values()):
            result['stockRollbackDifferences'] = {
                'files': [name for name in original['files'] if original['files'][name] != restored['files'][name]],
                'modes': [name for name in original['modes'] if original['modes'][name] != restored['modes'][name]],
                'owner': restored['owner'] != original['owner'],
                'failedChecks': [name for name, passed in checks.items() if not passed],
                'environmentLineOrderOnly': (
                    original['files']['.env'] != restored['files']['.env']
                    and sorted(original_environment) == sorted((runtime.ROOT / '.env').read_bytes().splitlines())
                ),
            }
            raise runtime.Refused('stock-original-state-after-rollback-refused')
        result.update(phase='complete', passed=True, stockAdoptionMode=mode, stockAppPreserved=True,
                      stockSharedLayoutVerified=True, stockCliContinuityVerified=True,
                      stockRollbackIntentSha256=evidence['intentSha256'], stockOutcome='original-restored',
                      target=target[0], targetCommit=target[1], targetDigest=target[2], runtipi=target[3])
        return
    result['phase'] = 'stock-guided-adoption'
    if mode == 'fresh':
        environment_before = (runtime.ROOT / '.env').read_bytes()
    guided_adoption(runtime, target, release, mode)
    result['phase'] = 'stock-target-readback'
    runtime.check_host(target)
    runtime.verify_internal_network()
    runtime.require(query(runtime, LEDGER) == '35', 'stock-target-ledger-size-refused')
    actual_app = app_data(runtime, marker)
    runtime.require(actual_app[0] == original_app[0] and actual_app[2] == original_app[2]
                    and (mode != 'keep' or actual_app[1] == original_app[1]), 'stock-target-app-continuity-refused')
    cli_after = credential(runtime)
    runtime.require(cli_before[0] == cli_after[0] and cli_before[1]['directory'] == cli_after[1]['directory'],
                    'stock-target-cli-volume-replaced')
    if mode == 'keep':
        runtime.require(cli_before == cli_after, 'stock-keep-cli-key-changed')
        target_cookie = runtime.session('login', old)
        status, returned = link_access(runtime, cookie=target_cookie)
        # Orbis adds API capability metadata alongside the saved links.
        runtime.require(status == 200 and returned['links'] == original_links['links'],
                        'stock-keep-account-links-changed')
    else:
        runtime.require(runtime.ROOT.stat().st_uid == user.pw_uid
                        and stat.S_IMODE((runtime.ROOT / '.env').stat().st_mode) == 0o600
                        and stat.S_IMODE((runtime.ROOT / 'state').stat().st_mode) == 0o755,
                        'stock-target-shared-permissions-refused')
        after = (runtime.ROOT / '.env').read_bytes()
        jwt = rb'(?m)^[ 	]*(?:export[ 	]+)?JWT_SECRET[ 	]*=[^\r\n]*'
        runtime.require(after != environment_before and len(re.findall(jwt, after)) == 1
                        and len(re.findall(jwt, environment_before)) == 1
                        and re.sub(jwt, b'', after) == re.sub(jwt, b'', environment_before),
                        'stock-target-environment-custody-refused')
        result['stockSharedLayoutVerified'] = True
        context, _ = runtime.http('GET', '/api/user-context')
        runtime.require(context.get('isConfigured') is False and link_access(runtime, cookie=old_cookie)[0] == 401
                        and cli_after[1]['sha256'] != cli_before[1]['sha256'], 'stock-fresh-revocation-refused')
        rejection, cookies = runtime.http('POST', '/api/auth/login', body=old, expect=(400,))
        runtime.require(isinstance(rejection, dict)
                        and rejection.get('message') == 'AUTH_ERROR_INVALID_CREDENTIALS'
                        and not cookies, 'stock-fresh-retired-password-not-rejected')
        new = {'username': 'new-stock-' + secrets.token_hex(8), 'password': secrets.token_urlsafe(32)}
        target_cookie = runtime.session('register', new)
        runtime.require(link_access(runtime, token=cli_token(cli_before[2]))[0] == 401, 'stock-fresh-retired-cli-key-accepted')
        runtime.require(query(runtime, 'SELECT id FROM public."user";') == '1'
                        and query(runtime, 'SELECT count(*) FROM public.link;') == '0', 'stock-fresh-account-state-refused')
    runtime.build(target_cookie, target)
    runtime.require(link_access(runtime, token=cli_token(cli_after[2]))[0] == 200, 'stock-target-cli-access-refused')
    if store_cli is not None:
        result['phase'] = 'stock-retained-app-catalogue-update'
        verify_catalogue_update(runtime, store_cli, target_cookie, original_app, marker, fixture_pin, target)
        result['stockCatalogueUpdateVerified'] = True
    result.update(phase='complete', passed=True, stockAdoptionMode=mode, stockTargetVerified=True,
                  stockAppPreserved=True, stockCliContinuityVerified=True, stockOutcome='orbis-installed', target=target[0],
                  targetCommit=target[1], targetDigest=target[2], runtipi=target[3])


def sealed_report(result, environment):
    case = environment['DRAFT_UPGRADE_CASE']
    arch = environment['DRAFT_ARCHITECTURE']
    target = environment['DRAFT_TARGET_TAG']
    commit = environment.get('DRAFT_RELEASE_COMMIT') or environment['GITHUB_SHA']
    publisher = int(environment['DRAFT_TARGET_RUN'])
    assets = result['draftAssetDigests'][target]
    digest = result['targetDigest']
    required = ('stockSourceVerified', 'stockAppPreserved', 'stockCliContinuityVerified')
    expected = 'original-restored' if case == ROLLBACK else 'orbis-installed'
    if case == ROLLBACK:
        if re.fullmatch(r'[a-f0-9]{64}', result.get('stockRollbackIntentSha256', '')) is None:
            raise ValueError('installed-stock-rollback-proof-incomplete')
    else:
        required += ('stockTargetVerified',)
    if MODES.get(case) == 'fresh':
        required += ('stockSharedLayoutVerified',)
    if environment.get('DRAFT_VERIFY_CATALOGUE_UPDATE') == 'true':
        if case == ROLLBACK or result.get('draftStagedTarget') is not True:
            raise ValueError('installed-stock-catalogue-proof-scope-refused')
        required += ('stockCatalogueUpdateVerified',)
    names = {'install-orbis.py', 'orbis-installer.tar.gz', 'orbis-installer-manifest.json', 'qualified-release-manifest.json'}
    if (case not in MODES or arch not in SOURCES or type(publisher) is not int or publisher < 1
            or result.get('schema') != 'orbis.official-upgrade-runtime.v1'
            or result.get('phase') != 'complete' or result.get('passed') is not True
            or (result.get('draftRehearsal'), result.get('rehearsalArchitecture')) != (case, arch)
            or result.get('stockAdoptionMode') != MODES[case] or result.get('stockOutcome') != expected
            or any(result.get(key) is not True for key in required)
            or (result.get('stockRelease'), result.get('stockImageIndex'), result.get('stockCliArchiveSha256'))
            != (TAG, INDEX, SOURCES[arch][1])
            or (result.get('target'), result.get('targetCommit'), result.get('draftTargetDigest'), result.get('runtipi'))
            != (target, commit, digest, '4.12.0')
            or re.fullmatch(r'[a-f0-9]{40}', commit) is None
            or re.fullmatch(r'v[0-9]{1,5}\.[0-9]{1,5}\.[0-9]{1,5}(?:-(?:beta|rc)\.[0-9]{1,8})?', target) is None
            or result.get('draftPublisherRuns', [None, None])[-1] != publisher
            or assets.keys() != names
            or any(re.fullmatch(r'sha256:[a-f0-9]{64}', value) is None for value in [digest, *assets.values()])):
        raise ValueError('installed-stock-adoption-proof-incomplete')
    return {'schema': 'orbis.stock-adoption-rehearsal.v1', 'mode': MODES[case], 'architecture': arch,
            'layout': 'shared-enrolled' if MODES[case] == 'fresh' else 'stock-private', 'outcome': expected,
            **({'interruptedIntentSha256': result['stockRollbackIntentSha256']} if case == ROLLBACK else {}),
            'upstream': {'tag': TAG, 'imageIndex': INDEX, 'cliSha256': SOURCES[arch][1]},
            'target': {'tag': target, 'commit': commit, 'publisher': publisher, 'digest': digest, 'assets': assets}}


def main():
    if len(sys.argv) != 4 or sys.argv[1] != 'seal':
        return 1
    try:
        report, receipt = map(Path, sys.argv[2:])
        body = report.read_bytes()
        if len(body) > 64 * 1024:
            raise ValueError('stock-adoption-proof-size-refused')
        sealed = sealed_report(json.loads(body), os.environ)
        write_file(receipt, (json.dumps(sealed, sort_keys=True) + '\n').encode())
    except (OSError, KeyError, IndexError, TypeError, ValueError):
        print('Installed stock adoption evidence was refused.', file=sys.stderr)
        return 1
    return 0


if __name__ == '__main__':
    sys.exit(main())
