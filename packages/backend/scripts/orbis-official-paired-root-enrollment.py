"""Drive the staged-only, disposable Root review and listener setup mechanisms."""

import fcntl
import json
import os
import pty
from pathlib import Path
import re
import select
import selectors
import stat
import subprocess
from tempfile import TemporaryDirectory
import termios
import time
from types import SimpleNamespace

CASE = 'local-recovery-paired-install'
SENTINEL_ROOT = Path('/opt/orbis-sentinel')
SENTINEL = ('/usr/bin/python3', '-I', '-B', '/opt/orbis-sentinel/current/bin/orbis-sentinel')
HOST = ('/usr/bin/python3', '-I', '-B', '/opt/orbis/host-service/orbis-host-recovery-admission.py')
STATE = Path('/var/lib/orbis-sentinel')
WORK = Path('/opt/orbis-official-upgrade-fixture')
TRUST = STATE / 'core-publisher-trust'
VERIFIER_CACHE = Path('/var/lib/orbis/installer/sentinel-verifiers')
ORIGIN = 'https://localhost:9443'
ASSETS = {'core': 'qualified-release-manifest.json', 'launcher': 'install-orbis.py',
          'manifest': 'orbis-installer-manifest.json', 'archive': 'orbis-installer.tar.gz'}
# Paths and size bounds are those of the exact installed Sentinel's source reader.
SELECTION = {'core': ('release-manifest.json', 16384), 'launcher': ('installer-source-launcher.py', 1024 * 1024),
             'manifest': ('orbis-installer-manifest.json', 65536), 'archive': ('orbis-installer.tar.gz', 8 * 1024 * 1024)}
# Sentinel's completed publisher receipt retains the installer manifest and both installed inventories.
PUBLISHER_RECEIPT_MAX = 1024 * 1024
_REVIEW_ERRORS = {
    b'error: Invalid staged Host source review arguments.': 'arguments-refused',
    b'Host source review plan did not complete; retain its private operation.': 'installed-review-refused',
}
_ORIGIN_SITE_PREFIX = b'paired-origin-stage-site '
_ORIGIN_SITE_KINDS = {
    'pin-refused', 'missing', 'permission', 'os', 'timeout', 'subprocess',
    'value', 'type', 'key', 'runtime', 'other',
}
_ORIGIN_SITE_FUNCTIONS = {
    '_origin_main', '_origin_retained_source', 'run', 'verify', '_stage', '_stopped', '_host_stopped',
    '_predecessor', '_origin_stopped', '_origin_never_started', '_origin_same_definition',
    '_origin_creation', '_origin_candidate', '_origin_networks', '_origin_environment',
    '_held_edge', 'registered_edge', '_held_runtime', '_journal', '_approval', '_origin_request',
    'snapshot', '_snapshot', '_main', '_runtime', '_private_identity',
    'review_unlocked', 'local_daemon', 'has_responder', 'create', 'rename',
    '_read', '_required', '_save',
}
# Run the already signed stage once with its original argv, source path, and exit
# status. Trace only the product boundary that converts refusals into one message.
_ORIGIN_STAGE_TRACE = """
import hashlib
import os
import stat
import sys
import types

path, expected, functions, *arguments = sys.argv[1:]
functions = set(functions.split(','))
prefix = 'paired-origin-stage-site '
limit = 2 * 1024 * 1024
try:
    flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC
    with os.fdopen(os.open(path, flags), 'rb') as source:
        before = os.fstat(source.fileno())
        if (not stat.S_ISREG(before.st_mode) or before.st_uid != os.geteuid()
                or before.st_nlink != 1 or stat.S_IMODE(before.st_mode) != 0o600
                or not 0 < before.st_size <= limit):
            raise ValueError()

        def seal(info):
            return (info.st_dev, info.st_ino, info.st_mode, info.st_uid, info.st_nlink,
                    info.st_size, info.st_mtime_ns, info.st_ctime_ns)

        body = source.read(limit + 1)
        if (len(body) != before.st_size or hashlib.sha256(body).hexdigest() != expected
                or seal(before) != seal(os.fstat(source.fileno()))
                or seal(before) != seal(os.stat(path, follow_symlinks=False))):
            raise ValueError()
except (OSError, ValueError):
    sys.stderr.write(prefix + 'pin-refused\\n')
    raise SystemExit(1) from None

failure = None
kinds = {'FileNotFoundError': 'missing', 'PermissionError': 'permission', 'OSError': 'os',
         'TimeoutExpired': 'timeout', 'TimeoutError': 'timeout', 'CalledProcessError': 'subprocess',
         'ValueError': 'value', 'TypeError': 'type', 'KeyError': 'key', 'RuntimeError': 'runtime'}


def origin_trace(frame, event, payload):
    global failure
    if event == 'exception':
        kind, _, traceback = payload
        sites = []
        while traceback:
            code = traceback.tb_frame.f_code
            if code.co_filename == path and code.co_name in functions:
                sites.append(f'{code.co_name}:{traceback.tb_lineno}')
            traceback = traceback.tb_next
        failure = (kinds.get(kind.__name__, 'other'), sites[-3:])
    return origin_trace


def trace(frame, event, payload):
    if event == 'call' and frame.f_code.co_filename == path and frame.f_code.co_name == '_origin_main':
        frame.f_trace_lines = False
        return origin_trace
    return None


code = compile(body, path, 'exec', dont_inherit=True)
module = types.ModuleType('__main__')
module.__file__ = path
sys.modules['__main__'] = module
sys.argv[:] = [path, *arguments]
sys.settrace(trace)
try:
    exec(code, vars(module))
finally:
    sys.settrace(None)
    if failure and failure[1]:
        sys.stderr.write(prefix + ' '.join((failure[0], *failure[1])) + '\\n')
"""

_WORKER_TRACE_PREFIX = b'paired-worker-review-site '
_WORKER_ENTRY_SHA = '442dd67c0f8ffb551c06cde35dc170d816b33d81a95f68c24479110a13489719'
_WORKER_MODULES = {
    'bootstrap_source', 'bootstrap_supervisor', 'collector_execution', 'credential_floor',
    'credential_storage', 'host_source_publication', 'orbis-host-credential-service',
    'orbis-host-recovery-admission', 'orbis-host-service', 'recovery_worker',
    'recovery_worker_provision', 'runtime', 'staged_host_source', 'writer_journal',
}
_WORKER_TRACE = r"""
import hashlib
import os
from pathlib import Path
import errno
import resource
import stat
import sys
import types

path, expected, handler_module, handler, csv_modules, *arguments = sys.argv[1:]
approved = set(csv_modules.split(','))
prefix = 'paired-worker-review-site '
try:
    selected = Path(path).resolve(strict=True)
    if selected.parent.name != 'bin' or selected.parent.parent.parent != Path('/opt/orbis-sentinel/releases'):
        raise ValueError()
    with os.fdopen(os.open(selected, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC), 'rb') as stream:
        before = os.fstat(stream.fileno())
        body = stream.read(4097)
        after = os.fstat(stream.fileno())
    if (not stat.S_ISREG(before.st_mode) or before.st_uid != os.geteuid() or before.st_nlink != 1
            or before.st_mode & 0o022 or not 0 < before.st_size == len(body) <= 4096
            or (before.st_dev, before.st_ino, before.st_mtime_ns) != (after.st_dev, after.st_ino, after.st_mtime_ns)
            or hashlib.sha256(body).hexdigest() != expected or selected != Path(path).resolve(strict=True)):
        raise ValueError()
except (OSError, ValueError):
    sys.stderr.write(prefix + 'entry-refused\n')
    raise SystemExit(1) from None

failure = None
kinds = {'FileNotFoundError': 'missing', 'PermissionError': 'permission', 'OSError': 'os',
         'TimeoutExpired': 'timeout', 'ValueError': 'value', 'TypeError': 'type',
         'KeyError': 'key', 'RuntimeError': 'runtime', 'CalledProcessError': 'subprocess'}

def observe(frame, event, value):
    global failure
    if event == 'exception':
        kind, error, tb = value
        limit = resource.getrlimit(resource.RLIMIT_NOFILE)[0]
        resource_status = []
        if isinstance(error, OSError) and error.errno in (errno.EMFILE, errno.ENFILE) and 1 <= limit <= 10000000:
            resource_status = [f'{errno.errorcode[error.errno]}:{limit}']
        sites = []
        while tb:
            stem = Path(tb.tb_frame.f_code.co_filename).stem
            if stem in approved and 0 < tb.tb_lineno <= 9999:
                sites.append(f'{stem}:{tb.tb_lineno}')
            tb = tb.tb_next
        failure = (kinds.get(kind.__name__, 'other'), sites[:1] + sites[-3:] if len(sites) > 3 else sites, resource_status)
    return observe

def trace(frame, event, value):
    if (event == 'call' and frame.f_globals.get('__name__') == handler_module
            and frame.f_code.co_name == handler):
        frame.f_trace_lines = False
        return observe
    return None

module = types.ModuleType('__main__')
module.__file__ = str(selected)
sys.modules['__main__'] = module
sys.argv[:] = [path, *arguments]
sys.settrace(trace)
try:
    exec(compile(body, str(selected), 'exec', dont_inherit=True), vars(module))
finally:
    sys.settrace(None)
    if failure and failure[1]:
        sys.stderr.write(prefix + ' '.join((failure[0], *failure[2], *failure[1])) + '\n')
"""
_CACHE_READER_MODULES = {
    'core_staged_publisher.py': 'c8747b7474020d7de9238ff530da5b633766cb34c05fdbb39ffa2ed84faa648e',
    'core_trust_bootstrap.py': 'a3758b8f9337db8bda04cf59a1098500c9ed36addfc16877acd98383641ed08b',
}
_CACHE_READER_INITIALIZERS = {
    '0.1.0-dev.62': '957496d644c8a525c9728e98391f7bc57b890602071a4fbac4b10e4d5869549c',
    '0.1.0-dev.58': '834cb3da397c8e0365779a4a51f33a37051c4cefa862122e19c9f37ee97cfb0d',
    '0.1.0-dev.57': '44feecc81c46c400a2b258a3c60632e7be29bbd9034db3b563c115e491ea775a',
    '0.1.0-dev.56': '8db66dfc7056ecbbf9fcf113152a3854a108589e4f182a3d9061a7845d7771a2',
    '0.1.0-dev.51': '2b2096186b1ccc64433ad9fa012261f23ec332c8ff1714e64e8b9e0e1beb13aa',
    '0.1.0-dev.50': '1a3c1181d2dd3b8c1873a155f8a59560f30ff95ca79ab794e80bfb1a27c322ef',
    '0.1.0-dev.48': '03c4448fea921c0c4d6aca93d5b486b30125fdcf21c6a9f25c405122017e7cd1',
    '0.1.0-dev.45': '2f741f9a2f740576d804e6dbae7f2cb075f56bc39a22aefd51b6eb38ad388075',
    '0.1.0-dev.43': '39dc6f4bcc9ef210e090049bb3bd9c55fb4b4afceb9ae877a863c825e42307b4',
    '0.1.0-dev.40': '3de8b5911d2a2aad1d347d09333989cad49a17edf16347022c1fbcef986fd1c3',
    '0.1.0-dev.39': '987298062dd4fca666446b07689f622e7e87ddec588a19a1f6a559f2e0358df9',
    '0.1.0-dev.38': '48ad03c53862e5f923930ab397a5f91e92ccaa88930822d0db00edc82617e0df',
    '0.1.0-dev.37': 'a6a11ee4d51568cce2ba341aa2b5981828b8723aa93821c15f4fb634b5738275',
    '0.1.0-dev.36': '7706dca0013e9e38ceb1169e06820f1df75f77472482f44ad63b19ef389b3346',
    '0.1.0-dev.34': '5d2c1a022e37ddc6a9746da787211388a668e03683d08c1c1a6c4ad2d8417aa4',
    '0.1.0-dev.35': '3f22b3fbaac70b6bdb8390a1253ef25283f0bddba769ace9a77dbcf511addc9c',
}
_CACHE_READER = """
import sys
sys.path.insert(0, sys.argv[1])
from orbis_sentinel import core_trust_bootstrap as trust
try:
    architecture = trust._platform()
except (OSError, ValueError, KeyError):
    raise SystemExit(10)
try:
    _, binary, _ = trust._cache_verifier(architecture)
except (OSError, ValueError, KeyError):
    raise SystemExit(11)
"""
_TUF_ACQUISITION = """
import json
from pathlib import Path
from types import SimpleNamespace

trust.STORE = Path(sys.argv[2])
vendor = trust.subprocess
validate_roots = trust._validate_roots

def observe_vendor(*args, **kwargs):
    try:
        return vendor.run(*args, **kwargs)
    except vendor.TimeoutExpired:
        raise SystemExit(21) from None
    except vendor.CalledProcessError:
        raise SystemExit(22) from None
    except OSError:
        raise SystemExit(20) from None

def observe_roots(body):
    if not 0 < len(body) <= trust.ROOT_LIMIT:
        raise SystemExit(23)
    lines = [line for line in body.splitlines() if line.strip()]
    try:
        if not 1 <= len(lines) <= 4 or any(type(json.loads(line)) is not dict for line in lines):
            raise SystemExit(23)
    except (ValueError, RecursionError):
        raise SystemExit(23) from None
    try:
        validate_roots(body)
    except (ValueError, KeyError, TypeError, RecursionError):
        raise SystemExit(24) from None

trust.subprocess = SimpleNamespace(run=observe_vendor, DEVNULL=vendor.DEVNULL)
trust._validate_roots = observe_roots
try:
    trust._acquire_roots(binary)
except (OSError, ValueError):
    raise SystemExit(25) from None
"""
_CACHE_READBACK_STAGES = {10: 'trust-platform-refused', 11: 'installed-cache-refused'}
_TUF_STAGES = {
    **_CACHE_READBACK_STAGES,
    0: 'tuf-roots-validated',
    20: 'tuf-spawn-refused',
    21: 'tuf-timed-out',
    22: 'tuf-process-refused',
    23: 'tuf-stdout-shape-refused',
    24: 'tuf-root-validation-refused',
    25: 'tuf-scratch-refused',
}

ID = re.compile(r'[1-9][0-9]{0,17}')
HASH = re.compile(r'[a-f0-9]{64}')


def _encode(value):
    return json.dumps(value, sort_keys=True, separators=(',', ':'), allow_nan=False).encode()


def _hex(value):
    return type(value) is str and HASH.fullmatch(value) is not None


def _phase(runtime, response, phase, fields):
    runtime.require(type(response) is dict and response.keys() == {'phase', *fields}
                    and response['phase'] == phase, 'paired-root-product-response-refused')
    return response


def _call(runtime, command, code, *, timeout=60):
    parsed = json.loads(runtime.run(list(command), timeout=timeout, code=code))
    runtime.require(type(parsed) is dict, code)
    return parsed


def _directory(runtime, path, *, create=False, mode=0o700):
    runtime.require(path.is_absolute() and path.resolve() == path,
                    'paired-root-directory-refused')
    flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC
    fd = os.open('/', flags)
    try:
        base = os.fstat(fd)
        runtime.require(base.st_uid == 0 and not base.st_mode & 0o022, 'paired-root-directory-refused')
        for index, part in enumerate(path.parts[1:], 2):
            if create and index == len(path.parts):
                try:
                    os.mkdir(part, 0o700, dir_fd=fd)
                    os.fsync(fd)
                except FileExistsError:
                    pass
            child = os.open(part, flags, dir_fd=fd)
            os.close(fd)
            fd = child
            info = os.fstat(fd)
            runtime.require(info.st_uid == 0 and not info.st_mode & 0o022, 'paired-root-directory-refused')
        runtime.require(stat.S_IMODE(os.fstat(fd).st_mode) == mode, 'paired-root-directory-refused')
        result, fd = fd, None
        return result
    finally:
        if fd is not None:
            os.close(fd)


def _seal(info):
    return (info.st_dev, info.st_ino, info.st_mode, info.st_uid, info.st_nlink,
            info.st_size, info.st_mtime_ns, info.st_ctime_ns)


def _read(runtime, path, maximum):
    parent = _directory(runtime, path.parent)
    try:
        flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC
        with os.fdopen(os.open(path.name, flags, dir_fd=parent), 'rb') as source:
            before = os.fstat(source.fileno())
            runtime.require(stat.S_ISREG(before.st_mode) and before.st_uid == 0 and before.st_nlink == 1
                            and stat.S_IMODE(before.st_mode) == 0o600 and 0 < before.st_size <= maximum,
                            'paired-root-record-refused')
            body = source.read(maximum + 1)
            runtime.require(len(body) == before.st_size and _seal(os.fstat(source.fileno())) == _seal(before)
                            and _seal(os.stat(path.name, dir_fd=parent, follow_symlinks=False)) == _seal(before),
                            'paired-root-record-refused')
            return body
    finally:
        os.close(parent)


def _review(runtime, path, expected, *, maximum=65536):
    runtime.require(_hex(expected), 'paired-root-review-refused')
    body = _read(runtime, path, maximum)
    runtime.require(runtime.sha(body) == expected, 'paired-root-review-refused')
    return json.loads(body)


def _approve(runtime, path, fields, *, create_parent=False):
    """Act as the authorized Root reviewer only in the disposable staged case."""
    body = _encode({**fields, 'approvalId': runtime.sha(_encode(['orbis-disposable-paired-fixture', fields]))})
    parent = _directory(runtime, path.parent, create=create_parent)
    try:
        flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC
        try:
            descriptor = os.open(path.name, flags, 0o600, dir_fd=parent)
        except FileExistsError:
            pass
        else:
            with os.fdopen(descriptor, 'wb') as output:
                os.fchmod(output.fileno(), 0o600)
                output.write(body)
                output.flush()
                os.fsync(output.fileno())
            os.fsync(parent)
        runtime.require(_read(runtime, path, 4096) == body, 'paired-root-approval-conflict')
        return runtime.sha(body)
    finally:
        os.close(parent)


def _selected_sentinel(runtime):
    publisher = runtime.load('orbis-official-paired-publisher', Path(__file__).parent)
    return publisher.SENTINEL_PACKAGES.get(os.environ.get('DRAFT_SENTINEL_PACKAGE_RUN'))


def _scope(runtime, target, attempt, bundle, result):
    runs = result.get('draftPublisherRuns')
    assets = result.get('draftAssetDigests', {}).get(target[0], {})
    sentinel = _selected_sentinel(runtime)
    runtime.require(os.geteuid() == 0 and os.environ.get('GITHUB_ACTIONS') == 'true'
                    and os.environ.get('RUNNER_ENVIRONMENT') == 'github-hosted'
                    and os.environ.get('GITHUB_REPOSITORY') == runtime.REPO
                    and os.environ.get('DRAFT_UPGRADE_CASE') == CASE
                    and os.environ.get('DRAFT_STAGED_TARGET') == 'true'
                    and sentinel is not None
                    and runtime.WORK == WORK and runtime.ROOT == WORK / 'server'
                    and result.get('draftRehearsal') == CASE and result.get('draftStagedTarget') is True
                    and result.get('draftTargetDigest') == target[2]
                    and type(target[4]) is int and ID.fullmatch(str(target[4]))
                    and type(runs) is list and runs[-1:] == [target[4]]
                    and type(attempt) is str and ID.fullmatch(attempt)
                    and type(assets) is dict and assets.keys() == set(ASSETS.values())
                    and all(type(value) is str and re.fullmatch(r'sha256:[a-f0-9]{64}', value)
                            for value in assets.values())
                    and bundle.is_relative_to(WORK) and not bundle.is_relative_to(runtime.ROOT)
                    and bundle.name == 'attestations.jsonl', 'paired-root-disposable-scope-refused')
    identity = runtime.sentinel_pin(target)
    runtime.require(identity == sentinel, 'paired-root-core-sentinel-pin-refused')
    return assets


def _prepare_verifier_cache(runtime, source):
    # The guided installer uses the retained selection's transaction cache.
    # Staged Root review deliberately trusts only the fixed host cache. Initialize
    # that cache through the byte-verified signed installer before entering review.
    try:
        os.close(_directory(runtime, VERIFIER_CACHE.parent, create=True))
        os.close(_directory(runtime, VERIFIER_CACHE, create=True))
        installer = runtime.load('orbis-sentinel-install', source)
        with TemporaryDirectory(prefix='paired-verifier-', dir=runtime.WORK) as scratch:
            work = Path(scratch)
            for name in ('toolkit', 'inputs', 'tmp', 'cache', 'config', 'state', 'data'):
                (work / name).mkdir(mode=0o700)
            _, files = installer._prepare_verifier(work, VERIFIER_CACHE)
            installer._check_files(files)
    except (OSError, ValueError, RuntimeError, TypeError, KeyError, subprocess.SubprocessError):
        raise runtime.Refused('paired-root-verifier-cache-provision-refused') from None


class _ReviewOutput:
    # Stderr is only matched against fixed product messages. Do not retain
    # actual lines, and skip the rest of any line over the small matching limit.
    def __init__(self, observe_stderr=None):
        self.stdout = bytearray()
        self.reason = None
        self.prefix = b''
        self.observe_stderr = observe_stderr

    def stderr(self, chunk):
        for part in chunk.splitlines(keepends=True):
            if self.prefix is not None:
                self.prefix += part[:160]
                if len(self.prefix) > 158:
                    self.prefix = None
            if part.endswith(b'\n'):
                if self.prefix is not None:
                    line = self.prefix.removesuffix(b'\n').removesuffix(b'\r')
                    if line.startswith(b'orbis-sentinel: '):
                        line = line.removeprefix(b'orbis-sentinel: ')
                    self.reason = _REVIEW_ERRORS.get(line, self.reason)
                    if self.observe_stderr is not None:
                        self.observe_stderr(line)
                self.prefix = b''


def _review_process(runtime, command, *, timeout=180, observe_stderr=None):
    output = _ReviewOutput(observe_stderr)
    deadline = time.monotonic() + timeout
    with subprocess.Popen(command, env=runtime.ENV, cwd=runtime.WORK, stdin=subprocess.DEVNULL,
                          stdout=subprocess.PIPE, stderr=subprocess.PIPE) as child:
        try:
            with selectors.DefaultSelector() as selector:
                selector.register(child.stdout, selectors.EVENT_READ, 'stdout')
                selector.register(child.stderr, selectors.EVENT_READ, 'stderr')
                streamed = 0
                while selector.get_map():
                    wait = deadline - time.monotonic()
                    events = selector.select(wait) if wait > 0 else ()
                    if not events:
                        return None, 'timed-out'
                    for key, _ in events:
                        chunk = os.read(key.fd, 4096)
                        if not chunk:
                            selector.unregister(key.fileobj)
                            continue
                        streamed += len(chunk)
                        if streamed > 65536:
                            return None, 'output-bounds-refused'
                        if key.data == 'stderr':
                            output.stderr(chunk)
                        else:
                            output.stdout.extend(chunk)
                            if len(output.stdout) > 4096:
                                return None, 'output-bounds-refused'
            if child.wait(timeout=max(0.01, deadline - time.monotonic())):
                return None, output.reason or 'unclassified-exit'
            try:
                value = json.loads(output.stdout)
            except (ValueError, RecursionError):
                return None, 'invalid-response'
            return (value, 'accepted') if type(value) is dict else (None, 'invalid-response')
        except subprocess.TimeoutExpired:
            return None, 'timed-out'
        finally:
            if child.poll() is None:
                child.kill()
                child.wait(timeout=5)


def _review_footprint(runtime, directory):
    # Read only fixed protected names. Never report filenames or digests.
    try:
        trust_fd = _directory(runtime, TRUST)
        try:
            with os.scandir(trust_fd) as entries:
                roots = any(re.fullmatch(r'[a-f0-9]{64}\.json', entry.name)
                            and entry.is_file(follow_symlinks=False) for entry in entries)
        finally:
            os.close(trust_fd)
        if not os.path.lexists(directory):
            return 'before-operation'
        operation_fd = _directory(runtime, directory)
        try:
            def exists(name):
                try:
                    return stat.S_ISREG(os.stat(name, dir_fd=operation_fd, follow_symlinks=False).st_mode)
                except FileNotFoundError:
                    return False
            if exists('plan.json'):
                return 'plan-written'
            if any(exists(name) for name in ('copy-custody.json', 'staged-attestations.jsonl', 'proof-core.bin')):
                return 'protected-inputs-being-written'
            return 'trust-retained' if roots else 'operation-created-without-trust'
        finally:
            os.close(operation_fd)
    except (OSError, ValueError):
        return 'state-unreadable'


def _installed_cache_readback(runtime, *, tuf_scratch=None):
    # Trust only this exact signed runtime. The diagnostic never calls its publisher.
    try:
        sentinel = _selected_sentinel(runtime)
        if sentinel is None:
            return 'installed-package-pin-refused'
        installed = json.loads(_read(runtime, STATE / 'installed.json', 1024 * 1024))
        if any(installed.get(name) != value for name, value in sentinel.items()):
            return 'installed-package-pin-refused'
        pointer = SENTINEL_ROOT / 'current'
        info = pointer.lstat()
        if (not stat.S_ISLNK(info.st_mode) or info.st_uid != os.geteuid() or info.st_nlink != 1
                or os.readlink(pointer) != 'releases/' + sentinel['version']):
            return 'installed-package-selector-refused'
        source_root = SENTINEL_ROOT / 'releases' / sentinel['version'] / 'src'
        descriptor = _directory(runtime, source_root / 'orbis_sentinel', mode=0o755)
        try:
            if os.path.lexists(source_root / 'orbis_sentinel' / '__pycache__'):
                return 'installed-cache-reader-unverified'
            modules = {'__init__.py': _CACHE_READER_INITIALIZERS[sentinel['version']], **_CACHE_READER_MODULES}
            for name, expected in modules.items():
                flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC
                with os.fdopen(os.open(name, flags, dir_fd=descriptor), 'rb') as module:
                    before = os.fstat(module.fileno())
                    if (not stat.S_ISREG(before.st_mode) or before.st_uid != os.geteuid() or before.st_nlink != 1
                            or stat.S_IMODE(before.st_mode) != 0o644 or not 0 < before.st_size <= 65536):
                        return 'installed-cache-reader-unverified'
                    body = module.read(before.st_size + 1)
                    if (len(body) != before.st_size or runtime.sha(body) != expected
                            or _seal(os.stat(name, dir_fd=descriptor, follow_symlinks=False)) != _seal(before)
                            or _seal(os.fstat(module.fileno())) != _seal(before)):
                        return 'installed-cache-reader-unverified'
        finally:
            os.close(descriptor)
    except (AttributeError, OSError, ValueError, RecursionError):
        return 'installed-cache-reader-unverified'
    probe = tuf_scratch is not None
    unavailable = 'tuf-diagnostic-unavailable' if probe else 'installed-cache-reader-unavailable'
    command = [*SENTINEL[:3], '-S', '-c', _CACHE_READER + (_TUF_ACQUISITION if probe else ''), str(source_root)]
    if probe:
        command.append(str(tuf_scratch))
    try:
        child = subprocess.run(command,
                               cwd=runtime.WORK, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                               stderr=subprocess.DEVNULL, env={'PATH': os.defpath, 'LC_ALL': 'C'},
                               timeout=85 if probe else 15, check=False)
    except (OSError, subprocess.SubprocessError):
        return unavailable
    stages = _TUF_STAGES if probe else {**_CACHE_READBACK_STAGES, 0: 'cache-verified-trust-unretained'}
    return stages.get(child.returncode, unavailable)


def _installed_tuf_readback(runtime):
    try:
        os.close(_directory(runtime, runtime.WORK))
        with TemporaryDirectory(prefix='paired-tuf-readback-', dir=runtime.WORK) as scratch:
            work = Path(scratch)
            descriptor = _directory(runtime, work)
            try:
                if os.fstatvfs(descriptor).f_flag & getattr(os, 'ST_NOEXEC', 0):
                    return 'tuf-diagnostic-scratch-noexec'
                return _installed_cache_readback(runtime, tuf_scratch=work)
            finally:
                os.close(descriptor)
    except (OSError, ValueError):
        return 'tuf-diagnostic-scratch-refused'


def _trust_footprint(runtime):
    try:
        store = _directory(runtime, TRUST)
    except (OSError, ValueError):
        return 'trust-store-refused'
    try:
        flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC
        try:
            lock = os.open('trust.lock', flags, dir_fd=store)
        except FileNotFoundError:
            return 'trust-lock-missing'
        except OSError:
            return 'trust-lock-refused'
        try:
            info = os.fstat(lock)
            if (not stat.S_ISREG(info.st_mode) or info.st_uid != os.geteuid() or info.st_nlink != 1
                    or info.st_size != 0 or stat.S_IMODE(info.st_mode) != 0o600):
                return 'trust-lock-refused'
            try:
                fcntl.flock(lock, fcntl.LOCK_SH | fcntl.LOCK_NB)
            except BlockingIOError:
                return 'trust-lock-busy'
            if _seal(os.stat('trust.lock', dir_fd=store, follow_symlinks=False)) != _seal(info):
                return 'trust-lock-refused'
            with os.scandir(store) as entries:
                for count, entry in enumerate(entries):
                    if count >= 12:
                        return 'trust-store-inventory-refused'
                    if entry.name == 'trust.lock':
                        continue
                    if entry.name == '.generation.pending':
                        return 'trust-publication-pending'
                    if re.fullmatch(r'[a-f0-9]{64}\.json', entry.name):
                        return 'trust-generation-visible'
                    if entry.name.startswith('tuf-') and entry.is_dir(follow_symlinks=False):
                        return 'trust-scratch-remains'
                    return 'trust-store-inventory-refused'
            if os.fstatvfs(store).f_flag & getattr(os, 'ST_NOEXEC', 0):
                return 'trust-scratch-noexec'
            return _installed_cache_readback(runtime)
        finally:
            os.close(lock)
    except (OSError, ValueError):
        return 'trust-state-unreadable'
    finally:
        os.close(store)


def _source(runtime, target, attempt, bundle, selection, copy_sha, assets, result):
    os.close(_directory(runtime, TRUST, create=True))
    bundle_sha = runtime.sha(_read(runtime, bundle, 4 * 1024 * 1024))
    operation = runtime.sha(_encode([CASE, target[1], target[2], target[4], attempt, copy_sha, bundle_sha]))
    directory = STATE / 'source-publication' / operation
    result['localRecoveryPublisherInputCheck'] = 'checking'
    for key, (filename, maximum) in SELECTION.items():
        body = _read(runtime, selection / filename, maximum)
        runtime.require('sha256:' + runtime.sha(body) == assets[ASSETS[key]],
                        'paired-root-publisher-selected-input-refused')
    result['localRecoveryPublisherInputCheck'] = 'verified'
    command = (*SENTINEL, '--review-staged-host-source', operation, '--installer-selection', str(selection),
               '--host-copy-sha256', copy_sha, '--staged-publisher-bundle', str(bundle),
               '--staged-publisher-run', str(target[4]), '--staged-publisher-attempt', attempt)
    try:
        response, reason = _review_process(runtime, command)
    except OSError:
        response, reason = None, 'process-unavailable'
    result['localRecoveryPublisherReviewCommand'] = reason
    if response is None:
        footprint = _review_footprint(runtime, directory)
        result['localRecoveryPublisherReviewFootprint'] = footprint
        if footprint == 'operation-created-without-trust':
            trust = _trust_footprint(runtime)
            result['localRecoveryPublisherTrustCheck'] = trust
            if trust == 'cache-verified-trust-unretained':
                result['localRecoveryPublisherTufCheck'] = _installed_tuf_readback(runtime)
        raise runtime.Refused('paired-root-publisher-review-command-refused')
    response = _phase(runtime, response, 'review-required', {'schema', 'operationId', 'planSha256'})
    plan = _review(runtime, directory / 'plan.json', response['planSha256'])
    schema = 'orbis.host-source-staged-plan.v1'
    staged, core = plan['staged'], plan['core']
    runtime.require(response['schema'] == plan['schema'] == schema
                    and response['operationId'] == plan['operationId'] == operation and plan['mode'] == 'release'
                    and plan['root'] == str(runtime.ROOT) and plan['context'] == 'default'
                    and plan['copyCustodySha256'] == copy_sha and (core['tag'], core['commit'], core['digest']) == target[:3]
                    and (staged['run'], staged['attempt']) == (str(target[4]), attempt)
                    and staged['attestations']['sha256'] == bundle_sha and _hex(staged['trustGeneration'])
                    and staged['assets'].keys() == ASSETS.keys()
                    and all('sha256:' + staged['assets'][key]['sha256'] == assets[name]
                            for key, name in ASSETS.items()), 'paired-root-publisher-review-binding-refused')
    _approve(runtime, directory / 'approval.json', {'schema': 'orbis.host-source-staged-approval.v1',
             'operationId': operation, 'planSha256': response['planSha256']})
    verified = _phase(runtime, _call(runtime, (*SENTINEL, '--verify-host-source', operation),
                      'paired-root-publisher-verify-refused', timeout=180),
                      'publisher-evidence-complete', {'schema', 'operationId', 'receiptSha256'})
    receipt = _review(runtime, directory / 'receipt.json', verified['receiptSha256'], maximum=PUBLISHER_RECEIPT_MAX)
    runtime.require(verified['schema'] == receipt['schema'] == 'orbis.host-source-staged-receipt.v1'
                    and verified['operationId'] == receipt['operationId'] == operation
                    and receipt['policy'] == 'orbis.attested-staged-installer.v1'
                    and receipt['planSha256'] == response['planSha256']
                    and receipt['staged'] == staged and receipt['associatedCore'] == core,
                    'paired-root-publisher-verify-refused')
    return {'operationId': operation, 'receiptSha256': verified['receiptSha256']}


def _fixture_console(runtime, main, extra):
    # Older releases have no independent console. Only the read-only listener
    # from the reviewed dashboard image may remain alongside the database and queue.
    if not extra:
        return
    code = 'paired-root-workloads-refused'
    runtime.require(len(extra) == 1 and _hex(next(iter(extra))), code)
    identifier, = extra
    image = runtime.run(runtime.DOCKER + ['inspect', '--format', '{{.Image}}', main], code=code)
    runtime.require(re.fullmatch(r'sha256:[0-9a-f]{64}', image), code)
    listener = json.loads(runtime.run(runtime.DOCKER + ['inspect', '--format', '{{json .}}', identifier], code=code))
    config, host, mounts = listener['Config'], listener['HostConfig'], listener['Mounts']
    labels = config['Labels'] or {}
    runtime.require(listener['Id'] == identifier and listener['Name'] == '/orbis-sentinel-console'
                    and listener['Image'] == image and listener['State']['Running'] is True
                    and config['Entrypoint'] == ['/usr/local/bin/orbis-wake'] and config['User'] == '65534:65534'
                    and 'ORBIS_CONSOLE=1' in config['Env'] and labels.get('io.orbis.role') == 'controller'
                    and _hex(labels.get('io.orbis.sentinel.console')) and host['ReadonlyRootfs'] is True
                    and host['Privileged'] is False and host['CapDrop'] == ['ALL'] and not host['CapAdd']
                    and not host['PortBindings'] and len(mounts) == 1 and mounts[0]['Type'] == 'bind'
                    and mounts[0]['Destination'] == '/sentinel.html' and mounts[0]['RW'] is False, code)


def _quiesce(runtime, origin_review):
    names = ('runtipi', 'runtipi-db', 'runtipi-queue', 'runtipi-reverse-proxy')
    format_string = '{{.Id}} {{.State.Running}} {{index .Config.Labels "com.docker.compose.project.working_dir"}}'
    try:
        observed = runtime.run(runtime.DOCKER + ['inspect', '--format', format_string, *names]).splitlines()
    except runtime.Refused:
        names = ('runtipi', 'runtipi-db', 'runtipi-reverse-proxy')
        observed = runtime.run(runtime.DOCKER + ['inspect', '--format', format_string, *names]).splitlines()
    runtime.require(len(observed) == len(names), 'paired-root-workloads-refused')
    ids = []
    for line in observed:
        fields = line.split()
        runtime.require(len(fields) == 3 and _hex(fields[0]) and fields[1:] == ['true', str(runtime.ROOT)],
                        'paired-root-workloads-refused')
        ids.append(fields[0])
    running = set(runtime.run(runtime.DOCKER + ['ps', '--no-trunc', '--format', '{{.ID}}']).splitlines())
    runtime.require(len(set(ids)) == len(names) and origin_review['priorMain']['id'] == ids[0] and set(ids) <= running,
                    'paired-root-workloads-refused')
    main, proxy, peers = ids[0], ids[-1], ids[1:-1]
    console = running - set(ids)
    _fixture_console(runtime, main, console)
    previous_policy = origin_review['priorMain']['restartPolicy']
    stopped_policies = ({'Name': 'no', 'MaximumRetryCount': 0}, {'Name': '', 'MaximumRetryCount': 0})
    automatic_policy = {'Name': 'unless-stopped', 'MaximumRetryCount': 0}
    runtime.require(previous_policy in (*stopped_policies, automatic_policy), 'paired-root-main-restart-policy-refused')

    def main_state(running, policies, code):
        format_state = '{{.Id}} {{.State.Running}} {{json .HostConfig.RestartPolicy}}'
        observed = runtime.run(runtime.DOCKER + ['inspect', '--format', format_state, main], code=code).split(maxsplit=2)
        runtime.require(len(observed) == 3 and observed[:2] == [main, running], code)
        try:
            policy = json.loads(observed[2])
        except ValueError:
            raise runtime.Refused(code) from None
        runtime.require(policy in policies, code)

    main_state('true', (previous_policy,), 'paired-root-main-restart-policy-refused')
    runtime.run(['/usr/bin/systemctl', 'stop', 'orbis-host.service'], timeout=90, code='paired-root-host-stop-refused')
    if previous_policy == automatic_policy:
        # Docker stop preserves the configured policy. The signed origin
        # transition requires restart to be disabled on the prior Main.
        runtime.run(runtime.DOCKER + ['update', '--restart', 'no', main], timeout=90,
                    code='paired-root-main-restart-disable-refused')
    runtime.run(runtime.DOCKER + ['stop', main, proxy], timeout=90, code='paired-root-workload-stop-refused')
    main_state('false', stopped_policies, 'paired-root-main-quiescence-refused')
    runtime.require(set(runtime.run(runtime.DOCKER + ['ps', '--no-trunc', '--format', '{{.ID}}']).splitlines())
                    == set(peers) | console, 'paired-root-workloads-refused')


class _OriginTimeline:
    """Compare fixed categories in memory under the paired fixture's existing custody."""

    CONFIG_FIELDS = {
        'ArgsEscaped': 'argsEscaped', 'AttachStderr': 'attachStderr', 'AttachStdin': 'attachStdin',
        'AttachStdout': 'attachStdout', 'Cmd': 'command', 'Domainname': 'domainName', 'Entrypoint': 'entrypoint',
        'Env': 'environment', 'ExposedPorts': 'exposedPorts', 'Healthcheck': 'healthcheck',
        'Hostname': 'hostname', 'Image': 'imageReference', 'Labels': 'labels', 'MacAddress': 'macAddress',
        'NetworkDisabled': 'networkDisabled', 'OnBuild': 'onBuild', 'OpenStdin': 'openStdin', 'Shell': 'shell',
        'StdinOnce': 'stdinOnce', 'StopSignal': 'stopSignal', 'StopTimeout': 'stopTimeout', 'Tty': 'tty',
        'User': 'user', 'Volumes': 'configuredVolumes', 'WorkingDir': 'workingDirectory',
    }
    HOST_FIELDS = {
        'Binds': 'binds', 'CapAdd': 'capabilitiesAdded', 'CapDrop': 'capabilitiesDropped',
        'CgroupnsMode': 'cgroupNamespace', 'DeviceRequests': 'deviceRequests', 'Dns': 'dns',
        'DnsOptions': 'dnsOptions', 'DnsSearch': 'dnsSearch', 'ExtraHosts': 'extraHosts', 'GroupAdd': 'groups',
        'Init': 'init', 'Isolation': 'isolation', 'LogConfig': 'logging', 'MaskedPaths': 'maskedPaths',
        'Mounts': 'configuredMounts', 'NetworkMode': 'networkMode', 'OomKillDisable': 'oomKillDisable',
        'PidsLimit': 'pidsLimit', 'PortBindings': 'portBindings', 'Privileged': 'privileged',
        'ReadonlyPaths': 'readonlyPaths', 'RestartPolicy': 'restartPolicy', 'Runtime': 'runtime',
        'SecurityOpt': 'securityOptions', 'Ulimits': 'ulimits',
    }

    def __init__(self, runtime, product, observed, daemon, review, operation, evidence):
        self.runtime, self.product, self.observed, self.daemon = runtime, product, observed, daemon
        self.reviewed = review['priorMain']
        self.operation, self.evidence = operation, evidence
        self.prior_name = '/runtipi-origin-prior-' + operation[:32]
        self.image = None
        self.active = None
        self.previous = {}
        self.previous_phase = None
        self.initial_creation = None
        self.record('beforeReview')

    def _select(self, identifier, name):
        raw = self.observed.inspect(identifier)
        labels = raw['Config']['Labels']
        if (raw['Id'] != identifier or raw['Name'] != name
                or not re.fullmatch(r'sha256:[a-f0-9]{64}', raw['Image'])
                or self.image is not None and raw['Image'] != self.image
                or labels.get('com.docker.compose.project') != 'runtipi'
                or labels.get('com.docker.compose.service') != 'runtipi'
                or labels.get('com.docker.compose.project.working_dir') != str(self.runtime.ROOT)):
            raise ValueError()
        return raw

    @staticmethod
    def _field_bucket(present, value):
        if not present:
            return 'absent'
        if value is None:
            return 'null'
        if type(value) is bool:
            return 'boolean'
        if not value:
            return {list: 'empty-array', dict: 'empty-object', str: 'empty-string'}.get(type(value), 'other')
        return 'other'

    def _measure(self, raw, networks):
        host, config = raw['HostConfig'], raw['Config']
        fields = {label: (key in data, data.get(key)) for data, known in
                  ((host, self.HOST_FIELDS), (config, self.CONFIG_FIELDS)) for key, label in known.items()}
        fields.update(otherHostConfig=(True, {key: value for key, value in host.items() if key not in self.HOST_FIELDS}),
                      otherConfig=(True, {key: value for key, value in config.items() if key not in self.CONFIG_FIELDS}),
                      mounts=(True, self.product.CONTAINER_DEFINITION.mounts(raw['Mounts'])),
                      executable=(True, raw['Path']), arguments=(True, raw['Args']), networks=(True, networks))
        return {key: (self.product.digest([present, value]), self._field_bucket(present, value))
                for key, (present, value) in fields.items()}

    def _observation(self, prior, active=None):
        network = self.observed.network
        prior_networks = self.product._origin_networks(prior, network)
        normalized = {**prior, 'HostConfig': {**prior['HostConfig'], 'RestartPolicy': self.reviewed['restartPolicy']}}
        creation = self.product.digest(self.product._origin_creation(prior, None, ORIGIN, network))
        evidence = {
            'priorDefinitionMatchesReview': self.product._origin_definition(normalized) == self.reviewed['definitionSha256'],
            'priorNetworksMatchReview': self.product.digest(prior_networks) == self.reviewed['networksSha256'],
            'priorCreationMatchesBeforeReview': self.initial_creation is None or creation == self.initial_creation,
        }
        measures = {'prior': self._measure(prior, prior_networks)}
        if active is not None:
            active_networks = self.product._origin_networks(active, network)
            evidence.update(activeDefinitionMatchesCommit=self.product._origin_definition(active) == self.active['definitionSha256'],
                            activeNetworksMatchReview=self.product.digest(active_networks) == self.reviewed['networksSha256'])
            measures['active'] = self._measure(active, active_networks)
        if self.previous_phase is not None:
            evidence['comparedWith'] = self.previous_phase
        for role, current in measures.items():
            if role in self.previous:
                previous = self.previous[role]
                changed = [key for key in current if current[key][0] != previous[key][0]]
                evidence[role + 'MatchesPrevious'] = not changed
                evidence[role + 'ChangedFields'] = changed
                buckets = {key: {'before': previous[key][1], 'after': current[key][1]}
                           for key in changed if current[key][1] != previous[key][1]}
                if buckets:
                    evidence[role + 'ChangedFieldBuckets'] = buckets
        return creation, measures, evidence

    def record(self, phase, terminal=None):
        try:
            if self.observed.local_daemon() != self.daemon or not _hex(self.reviewed['id']) or not _hex(self.operation):
                raise ValueError()
            if phase == 'beforeReview':
                prior = self._select(self.reviewed['id'], '/runtipi')
                if prior['State']['Running'] is not True or self.product._origin_prior_runtime(prior) != self.reviewed:
                    raise ValueError()
                active = None
            else:
                if terminal is not None:
                    if (terminal['operationId'] != self.operation or not _hex(terminal['main']['id'])
                            or terminal['main']['id'] == self.reviewed['id'] or not _hex(terminal['main']['definitionSha256'])):
                        raise ValueError()
                    self.active = terminal['main']
                if self.image is None or self.initial_creation is None or self.active is None:
                    raise ValueError()
                prior = self._select(self.reviewed['id'], self.prior_name)
                active = self._select(self.active['id'], '/runtipi')
                self.product._origin_stopped(prior)
                if phase == 'afterCommit':
                    self.product._origin_never_started(active)
                elif active['State']['Running'] is not True or active['State']['Status'] != 'running' or active['State']['Pid'] <= 0:
                    raise ValueError()
            creation, measures, result = self._observation(prior, active)
            if self.observed.local_daemon() != self.daemon:
                raise ValueError()
            if phase == 'beforeReview':
                self.image = prior['Image']
                self.initial_creation = creation
            self.previous = measures
            self.evidence[phase] = result
            self.previous_phase = phase
        except (OSError, ValueError, KeyError, TypeError, RuntimeError, AttributeError, subprocess.SubprocessError):
            self.evidence[phase] = 'unavailable'


def _origin_stage_site(line):
    if not line.startswith(_ORIGIN_SITE_PREFIX):
        return None
    try:
        kind, *sites = line[len(_ORIGIN_SITE_PREFIX):].decode('ascii').split(' ')
    except UnicodeDecodeError:
        return None
    if kind not in _ORIGIN_SITE_KINDS or (kind == 'pin-refused' and sites) or (
            kind != 'pin-refused' and not 1 <= len(sites) <= 3):
        return None
    for site in sites:
        function, _, number = site.partition(':')
        if function not in _ORIGIN_SITE_FUNCTIONS or not re.fullmatch(r'[1-9][0-9]{0,3}', number):
            return None
    return {'kind': kind, 'sites': sites}


def _stage_origin(runtime, command, source_sha, result):
    code = 'paired-root-origin-stage-refused'
    runtime.require(command[:6] == (*HOST, 'origin', 'stage') and _hex(source_sha), code)
    path = command[3]
    functions = ','.join(sorted(_ORIGIN_SITE_FUNCTIONS))
    diagnostic = (*command[:3], '-c', _ORIGIN_STAGE_TRACE, path, source_sha, functions, *command[4:])
    observed = []

    def observe(line):
        if len(observed) < 2 and (site := _origin_stage_site(line)) is not None:
            observed.append(site)

    try:
        response, outcome = _review_process(runtime, diagnostic, timeout=60, observe_stderr=observe)
    except OSError:
        response, outcome = None, 'process-unavailable'
    if response is None:
        result['localRecoveryOriginStageWitness'] = {'outcome': outcome}
        if len(observed) == 1:
            result['localRecoveryOriginStageWitness'].update(observed[0])
        raise runtime.Refused(code)
    return response


def _origin(runtime, product, namespace, operation, selection_sha, copy_sha, review, review_sha, approval_sha,
            *, selection, source_sha, result, timeline=None):
    options = ('--root', str(runtime.ROOT), '--confirm-root', str(runtime.ROOT), '--docker-context', 'default',
               '--snapshots', '/var/lib/orbis/snapshots', '--installer-selection', str(selection),
               '--selection-sha256', selection_sha,
               '--host-copy-sha256', copy_sha, '--review-sha256', review_sha, '--approval-sha256', approval_sha)
    staged = _phase(runtime, _stage_origin(runtime, (*HOST, 'origin', 'stage', operation, *options), source_sha, result),
                    'awaits-v1-approval', {'planSha256'})
    draft = namespace / product.ORIGIN_LOCAL_REVIEWS / operation
    plan = _review(runtime, draft / 'v1-plan.json', staged['planSha256'])
    request, dependencies = plan['request'], plan['dependencies']
    runtime.require(plan['root'] == str(runtime.ROOT) and plan['context'] == 'default'
                    and dependencies['namespace'] == str(namespace)
                    and dependencies['installationId'] == review['installationId']
                    and request['mode'] == 'unmanaged' and request['origin'] == ORIGIN,
                    'paired-root-origin-authorization-refused')
    authorization = _approve(runtime, namespace / 'recovery-admission-approvals' / (operation + '.json'), {
        'schema': 'orbis.recovery-admission-authorization.v1', 'planSha256': staged['planSha256'],
        'installationId': review['installationId'], 'root': str(runtime.ROOT), 'context': 'default',
        'mode': 'unmanaged'}, create_parent=True)
    committed = _phase(runtime, _call(runtime, (*HOST, 'origin', 'commit', operation, *options,
                        '--phase-sha256', authorization), 'paired-root-origin-commit-refused'), 'complete', {'receiptSha256'})
    terminal = _review(runtime, namespace / product.ORIGIN_OPERATIONS / operation / 'complete.json',
                       committed['receiptSha256'])
    runtime.require(terminal['schema'] == product.ORIGIN_COMPLETE and terminal['origin'] == ORIGIN
                    and terminal['operationId'] == operation and terminal['installationId'] == review['installationId']
                    and terminal['planSha256'] == staged['planSha256']
                    and terminal['v1AuthorizationSha256'] == authorization, 'paired-root-origin-commit-refused')
    prior_id = review['priorMain']['id']
    runtime.require(_hex(terminal['main']['id']) and _hex(prior_id), 'paired-root-origin-commit-refused')
    if timeline is not None:
        timeline.record('afterCommit', terminal)
    return {'operationId': operation, 'receiptSha256': committed['receiptSha256'],
            'mainId': terminal['main']['id'], 'priorId': prior_id}


def _component_review(runtime, command, result, *, handler, modules, state_key, failure,
                      handler_module='orbis_sentinel.runtime', timeout=120):
    if result is None:
        return _call(runtime, command, failure, timeout=timeout)
    diagnostic = (*command[:3], '-c', _WORKER_TRACE, command[3], _WORKER_ENTRY_SHA, handler_module, handler,
                  ','.join(sorted(modules)), *command[4:])
    observations = []

    def observe(line):
        if len(observations) >= 2 or not line.startswith(_WORKER_TRACE_PREFIX):
            return
        try:
            kind, *sites = line[len(_WORKER_TRACE_PREFIX):].decode('ascii').split()
        except (UnicodeDecodeError, ValueError):
            return
        resource_failure = {}
        if sites and re.fullmatch(r'(EMFILE|ENFILE):[1-9][0-9]{0,7}', sites[0]):
            error_name, _, soft_limit = sites.pop(0).partition(':')
            resource_failure = {'resourceError': error_name, 'descriptorSoftLimit': int(soft_limit)}
        if kind == 'entry-refused' and not sites and not resource_failure:
            observations.append({'kind': kind})
        elif kind in _ORIGIN_SITE_KINDS and 1 <= len(sites) <= 4 and all(
                site.partition(':')[0] in modules
                and re.fullmatch(r'[1-9][0-9]{0,3}', site.partition(':')[2]) for site in sites):
            observations.append({'kind': kind, 'sites': sites, **resource_failure})

    reply, outcome = _review_process(runtime, diagnostic, timeout=timeout, observe_stderr=observe)
    result[state_key] = {'outcome': outcome}
    if reply is None and len(observations) == 1:
        result[state_key].update(observations[0])
    runtime.require(reply is not None, failure)
    return reply


def _worker_review(runtime, publication, result):
    return _component_review(runtime, (*SENTINEL, '--review-recovery-worker', *publication), result,
        handler='_run_worker_provision', modules=_WORKER_MODULES, state_key='localRecoveryWorkerReview',
        failure='paired-root-worker-review-refused')


def _worker_listener(runtime, namespace, installation, publisher, origin, *, result=None):
    publication = (publisher['operationId'], '--publisher-receipt-sha256', publisher['receiptSha256'])
    worker_review = _phase(runtime, _worker_review(runtime, publication, result),
                          'worker-awaits-approval', {'publisherOperationId', 'reviewSha256'})
    directory = namespace / 'retained-recovery-worker-operations' / publisher['operationId']
    worker = _review(runtime, directory / 'review.json', worker_review['reviewSha256'])
    scope = worker['scope']
    runtime.require(worker_review['publisherOperationId'] == publisher['operationId']
                    and worker['schema'] == 'orbis.sentinel-retained-worker-review.v1'
                    and worker['publication'] == publisher and scope['installationId'] == installation
                    and scope['root'] == str(runtime.ROOT) and scope['context'] == 'default' and scope['origin'] == ORIGIN,
                    'paired-root-worker-review-refused')
    approved = _approve(runtime, directory / 'approval.json', {'schema': 'orbis.sentinel-retained-worker-approval.v1',
                        'publisherOperationId': publisher['operationId'], 'installationId': installation,
                        'reviewSha256': worker_review['reviewSha256']})
    applied = _phase(runtime, _call(runtime, (*SENTINEL, '--apply-recovery-worker', *publication,
                     '--worker-review-sha256', worker_review['reviewSha256'], '--worker-approval-sha256', approved),
                     'paired-root-worker-apply-refused', timeout=180),
                     'retained-worker-verified', {'operationId', 'receiptSha256', 'imageId'})
    runtime.require(applied['imageId'] == worker['imageId'] and _hex(applied['receiptSha256'])
                    and applied['operationId'] == runtime.sha(_encode(
                        ['orbis.sentinel-retained-worker.v1', publisher['operationId'], worker_review['reviewSha256']]))
                    and re.fullmatch(r'sha256:[a-f0-9]{64}', applied['imageId']), 'paired-root-worker-apply-refused')
    worker_receipt = _review(runtime, namespace / 'retained-recovery-workers' / (applied['imageId'][7:] + '.json'),
                             applied['receiptSha256'])
    runtime.require(worker_receipt['schema'] == 'orbis.sentinel-retained-worker-receipt.v1'
                    and worker_receipt['publication'] == publisher and worker_receipt['scope'] == scope
                    and worker_receipt['imageId'] == applied['imageId'], 'paired-root-worker-apply-refused')

    args = (*publication, '--listener-worker-receipt-sha256', applied['receiptSha256'],
            '--listener-loopback-port', '9444', '--listener-origin-operation', origin['operationId'],
            '--listener-origin-receipt-sha256', origin['receiptSha256'])
    listener_modules = _WORKER_MODULES | {'recovery_listener_install', 'recovery_backend_tls',
        'recovery_https_install', 'recovery_backend', 'recovery_privilege', 'recovery_admission'}
    listener_review = _phase(runtime, _component_review(runtime,
        (*SENTINEL, '--review-recovery-listener', *args), result, handler='_run_listener_install',
        modules=listener_modules, state_key='localRecoveryListenerReview',
        failure='paired-root-listener-review-refused'), 'listener-awaits-approval', {'operationId', 'reviewSha256'})
    operation = listener_review['operationId']
    runtime.require(_hex(operation), 'paired-root-listener-review-refused')
    directory = namespace / 'recovery-listener-install-operations' / operation
    plan = _review(runtime, directory / 'review.json', listener_review['reviewSha256'])
    retained_origin = plan['transport']['origin']
    review_checks = {
        'schema': plan['schema'] == 'orbis.sentinel-recovery-listener-review.v2',
        'operation': plan['operationId'] == operation,
        'origin': {key: retained_origin[key] for key in origin} == origin,
        'scope': plan['scope'] == scope,
        'port': plan['listenPort'] == 9444,
        'publisher': plan['publication'] == publisher,
        'workerReceipt': plan['workerReceiptSha256'] == applied['receiptSha256'],
    }
    if result is not None:
        result['localRecoveryListenerReview']['checks'] = review_checks
    runtime.require(all(review_checks.values()), 'paired-root-listener-review-refused')
    approved = _approve(runtime, directory / 'approval.json', {'schema': 'orbis.sentinel-recovery-listener-approval.v1',
                        'operationId': operation, 'installationId': installation,
                        'reviewSha256': listener_review['reviewSha256']})
    args = (*args, '--listener-review-sha256', listener_review['reviewSha256'], '--listener-approval-sha256', approved)
    backend = _phase(runtime, _call(runtime, (*SENTINEL, '--prepare-recovery-listener-backend', *args),
                     'paired-root-listener-backend-refused', timeout=180),
                     'backend-prepared', {'operationId', 'pairSha256'})
    runtime.require(backend['operationId'] == operation and _hex(backend['pairSha256']), 'paired-root-listener-backend-refused')
    listener = _phase(runtime, _call(runtime, (*SENTINEL, '--apply-builtin-recovery-listener', *args),
                      'paired-root-listener-apply-refused', timeout=180),
                      'listener-verified', {'operationId', 'receiptSha256'})
    installed = _review(runtime, STATE / 'recovery' / 'listener-setup-receipt.json', listener['receiptSha256'])
    runtime.require(listener['operationId'] == installed['operationId'] == operation
                    and installed['schema'] == 'orbis.sentinel-recovery-listener-receipt.v2'
                    and installed['scope'] == scope and installed['publication'] == publisher
                    and installed['reviewSha256'] == listener_review['reviewSha256']
                    and installed['approvalSha256'] == approved
                    and installed['workerReceiptSha256'] == applied['receiptSha256'],
                    'paired-root-listener-apply-refused')
    runtime.require(_hex(plan['proxyContainerId']), 'paired-root-listener-apply-refused')
    return {'operationId': operation, 'receiptSha256': listener['receiptSha256'], 'proxyId': plan['proxyContainerId']}


def _prepared_access(runtime, session, expected):
    # The protected socket may be busy just after the first registration.
    for attempt in range(6):
        access, _ = runtime.http('GET', '/api/system/sentinel/recovery-access', cookie=session)
        if access == expected:
            return
        runtime.require(attempt < 5 and access == {'state': 'unavailable', 'portalUrl': None, 'unitState': None},
                        'paired-root-baseline-refused')
        time.sleep(1)


def prepare(runtime, local_recovery, release, target, *, attempt, bundle, operator_session, result):
    """Prepare a real installed listener. Leave credential/bootstrap activation to its own gate."""
    try:
        assets = _scope(runtime, target, attempt, bundle, result)
        runtime.build(operator_session, target)
        runtime.require(runtime.check_host(target)['job'] is None, 'paired-root-baseline-refused')
        result['localRecoveryInstallerPhases'] = local_recovery.installer_recovery_status(WORK / 'source' / 'installer.log')
        channel = 'nightly' if '-' in target[0] else 'stable'
        selection, selection_sha = runtime.executed_launcher(release, 'source', target, channel=channel)
        source = selection / 'scripts'
        launcher = runtime.load('orbis-host-upgrade-launcher')
        for name, (size, digest) in release[2].items():
            body = launcher.read_file(selection / name, max(1, size))
            runtime.require((len(body), runtime.sha(body)) == (size, digest), 'paired-root-signed-member-refused')
        product = runtime.load('orbis-host-recovery-admission', source)
        host = runtime.load('orbis-host', source)
        namespace = host.AUTHORITY.LAYOUT.namespace(runtime.ROOT)
        scope = SimpleNamespace(root=runtime.ROOT, context='default', HOST=host)
        directory, records = local_recovery.read_registration(runtime, product, selection, selection_sha,
                                                              runtime.ROOT, namespace, result)
        runtime.require(result['localRecoveryInstallerPhases'].get('recoveryWorker') == 'ingress-registered',
                        'paired-root-installer-registration-refused')
        _prepared_access(runtime, operator_session, local_recovery.PREPARED_ACCESS)
        request_body, review_body, approval_body, ingress_body = records
        request, review, _, ingress = map(json.loads, records)
        review_sha, approval_sha = runtime.sha(review_body), runtime.sha(approval_body)
        operation = directory.name
        observed = product.OriginObservations(scope)
        daemon = observed.local_daemon()
        runtime.require(host.AUTHORITY.LAYOUT.read(runtime.ROOT, daemon, 'default') is not None,
                        'paired-root-installed-origin-refused')
        product._origin_request(request, operation, runtime.ROOT, 'default', daemon)
        binding = {'operationId': operation, 'installationId': request['installationId'], 'reviewSha256': review_sha}
        runtime.require(request['schema'] == product.ORIGIN_LOCAL_REQUEST and request['origin'] == ORIGIN
                        and review['schema'] == product.ORIGIN_REVIEW and review['operationId'] == operation
                        and review['requestSha256'] == runtime.sha(request_body)
                        and review['installationId'] == request['installationId']
                        and review['origin'] == ORIGIN
                        and request['address'] == product.LOCAL_RECOVERY_BIND
                        and review['priorOriginFields'] == {'dotenv': False, 'container': False}
                        and all(review[key] is None for key in ('oldOrigin', 'oldHistorySha256', 'oldAdmissionSha256', 'priorJournal'))
                        and approval_body == product.OriginTransition._default_local_approval(request, review_body)
                        and ingress == {'schema': product.ORIGIN_INGRESS, **binding, 'approvalSha256': approval_sha,
                                       'guardSha256': None, 'ingress': product.LOCAL_ORIGIN_INGRESS,
                                       'evidence': product.LOCAL_ORIGIN_EVIDENCE, 'edge': review['edge']},
                        'paired-root-installed-origin-refused')
        copy_sha = review['custody']['hostCopySha256']
        with product._origin_retained_source(scope, selection_sha, copy_sha) as (custody, check):
            runtime.require(custody == review['custody'] and observed.registered_edge(request, live=True) == review['edge'],
                            'paired-root-installed-origin-refused')
            main = observed.named('runtipi')
            runtime.require(main['State']['Running'] is True and product._origin_prior_runtime(main) == review['priorMain'],
                            'paired-root-installed-origin-refused')
            check()

        _prepare_verifier_cache(runtime, source)
        result['localRecoveryRootReadback'] = 'verifier-cache-ready'
        publisher = _source(runtime, target, attempt, bundle, selection, copy_sha, assets, result)
        result['localRecoveryRootReadback'] = 'publisher-verified'
        timeline = None
        if os.environ.get('DRAFT_VERIFY_CATALOGUE_UPDATE') == 'true':
            evidence = result.setdefault('pairedOriginDefinitionReadback', {})
            timeline = _OriginTimeline(runtime, product, observed, daemon, review, operation, evidence)
        _quiesce(runtime, review)
        result['localRecoveryRootReadback'] = 'workloads-quiesced'
        origin = _origin(runtime, product, namespace, operation, selection_sha, copy_sha, review, review_sha, approval_sha,
                         selection=selection, source_sha=release[2]['scripts/orbis-host-recovery-admission.py'][1],
                         result=result, timeline=timeline)
        result['localRecoveryRootReadback'] = 'origin-committed'
        listener = _worker_listener(runtime, namespace, review['installationId'], publisher,
                                    {key: origin[key] for key in ('operationId', 'receiptSha256')}, result=result)
        result['localRecoveryRootReadback'] = 'listener-verified'
        return {'publisher': publisher, 'origin': origin, 'listener': listener, 'edgeGeneration': request['edge']['generation'],
                'installationId': review['installationId'], 'originTimeline': timeline,
                'collectorSourceSha256': release[2]['scripts/orbis-host-recovery-source.py'][1],
                'hostServiceSha256': release[2]['scripts/orbis-host-service.py'][1]}
    except runtime.Refused:
        raise
    except (OSError, ValueError, KeyError, TypeError, RuntimeError):
        raise runtime.Refused('paired-root-enrollment-refused') from None

# This child inherits an isolated slave terminal on stdin. The fixed wrapper
# acquires that controlling terminal so Sentinel's native /dev/tty getpass is
# the only recipient of the already-saved copy.
_TTY_EXEC = (
    'import fcntl,os,sys,termios;'
    'fcntl.ioctl(0,termios.TIOCSCTTY,0);'
    'os.execv(sys.argv[1],sys.argv[1:])'
)
_PROMPT = b'Enter the recovery key from your saved copy: '


def _acknowledge(runtime, command, key_file, *, key_is_valid):
    key = _read(runtime, key_file, 128)
    runtime.require(key.endswith(b'\n') and key_is_valid(key[:-1].decode('ascii')),
                    'paired-root-saved-key-refused')
    master, slave = pty.openpty()
    try:
        settings = termios.tcgetattr(slave)
        settings[3] &= ~(termios.ECHO | termios.ECHONL)
        termios.tcsetattr(slave, termios.TCSANOW, settings)
        environment = {'PATH': '/usr/sbin:/usr/bin:/sbin:/bin', 'LC_ALL': 'C.UTF-8',
                       'TERM': 'dumb', 'TMPDIR': str(runtime.WORK / 'tmp')}
        with subprocess.Popen(['/usr/bin/python3', '-I', '-B', '-c', _TTY_EXEC, *command],
                              cwd=runtime.WORK, env=environment, stdin=slave, stdout=subprocess.PIPE,
                              stderr=subprocess.DEVNULL, start_new_session=True) as child:
            try:
                deadline = time.monotonic() + 20
                prompt = bytearray()
                while _PROMPT not in prompt:
                    remaining = deadline - time.monotonic()
                    runtime.require(remaining > 0 and child.poll() is None and len(prompt) < 512
                                    and select.select([master], [], [], remaining)[0],
                                    'paired-root-hidden-prompt-refused')
                    data = os.read(master, 512 - len(prompt))
                    runtime.require(data, 'paired-root-hidden-prompt-refused')
                    prompt.extend(data)
                runtime.require(not termios.tcgetattr(slave)[3] & (termios.ECHO | termios.ECHONL),
                                'paired-root-hidden-prompt-refused')
                runtime.require(os.write(master, key) == len(key), 'paired-root-key-delivery-refused')
                output, _ = child.communicate(timeout=max(1, deadline - time.monotonic()))
                runtime.require(child.returncode == 0 and 0 < len(output) <= 4096 and key[:-1] not in output,
                                'paired-root-key-ack-refused')
                return json.loads(output)
            finally:
                if child.poll() is None:
                    child.kill()
                    child.wait(timeout=5)
    except runtime.Refused:
        raise
    except (OSError, ValueError, UnicodeError, subprocess.SubprocessError, termios.error):
        raise runtime.Refused('paired-root-key-ack-refused') from None
    finally:
        os.close(slave)
        os.close(master)


_BOOTSTRAP_OBSERVE = r"""
from hashlib import sha256
import importlib.util
import json
import os
from pathlib import Path
import stat
import sys

root, origin, collector_hash, service_hash = sys.argv[1:]
base = Path('/opt/orbis/host-service')
allowed = {'orbis-host-recovery-source.py', 'orbis-host-recovery-admission.py', 'orbis-host-service.py',
           'orbis-host.py', 'orbis-host-layout.py', 'orbis-host-credential-fence.py', 'orbis-host-credential-service.py',
           'orbis-host-core-pg-profiles.py', 'orbis-host-retained-authority.py', 'orbis-host-identity.py'}


def load(name, sha):
    file = base / name
    if file.resolve(strict=True) != file:
        raise ValueError()
    with os.fdopen(os.open(file, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC), 'rb') as selected:
        before = os.fstat(selected.fileno())
        body = selected.read(2 * 1024 * 1024 + 1)
        after = os.fstat(selected.fileno())
    if (not stat.S_ISREG(before.st_mode) or before.st_uid != 0 or before.st_nlink != 1
            or before.st_mode & 0o022 or not 0 < len(body) == before.st_size <= 2 * 1024 * 1024
            or (before.st_ino, before.st_dev, before.st_mtime_ns) != (after.st_ino, after.st_dev, after.st_mtime_ns)
            or sha256(body).hexdigest() != sha):
        raise ValueError()
    spec = importlib.util.spec_from_file_location('_readback_' + file.stem, file)
    module = importlib.util.module_from_spec(spec)
    exec(compile(body, str(file), 'exec', dont_inherit=True), vars(module))
    return module


stage = 'source-read'
try:
    if root != '/opt/orbis-official-upgrade-fixture/server' or os.getuid() != os.geteuid() or os.geteuid() != 0:
        raise ValueError()
    module = load('orbis-host-service.py', service_hash)
    collector = load('orbis-host-recovery-source.py', collector_hash)
    stage = 'service-construction'
    service = module.HostService(Path(root), 'default', Path('/var/lib/orbis/snapshots'), Path('/var/lib/orbis/state'),
                                 recover_interrupted_job=False)
    stage = 'existing-fence'
    with service.HOST.credential_fence_lock(service.root, service.context) as guard:
        hold = guard.read()
        stage = 'host-idleness'
        service.require_credential_idle(guard)
        stage = 'source-observation'
        collector.Collector(service)._observe(origin)
    print(json.dumps({'stage': 'observed', 'retainedHold': hold is not None}))
except (OSError, ValueError, TypeError, KeyError, RuntimeError, AttributeError) as error:
    sites = []
    network_evidence = None
    trace = error.__traceback__
    while trace:
        frame = trace.tb_frame
        code = Path(frame.f_code.co_filename)
        if code.parent == base and code.name in allowed and 0 < trace.tb_lineno <= 9999:
            sites.append(f'{code.stem}:{trace.tb_lineno}')
        if stage == 'source-observation' and frame.f_code is collector.Collector._observe.__code__:
            values = frame.f_locals
            try:
                network, endpoint = values['network'], values['endpoint']
                main, database, name = (values[key] for key in ('main', 'database', 'network_name'))
                controller = main['NetworkSettings']['Networks'][name]
                members = network.get('Containers') or {}
                network_evidence = {
                    'databaseNetworkIdMatches': network.get('Id') == endpoint['NetworkID'],
                    'networkNameMatches': network.get('Name') == name,
                    'bridgeDriver': network.get('Driver') == 'bridge',
                    'localScope': network.get('Scope') == 'local',
                    'scopeEmpty': network.get('Scope') in (None, ''),
                    'notIngress': network.get('Ingress') in (None, False),
                    'controllerNetworkIdMatches': controller.get('NetworkID') == network['Id'],
                    'controllerNetworkIdEmpty': controller.get('NetworkID') in (None, ''),
                    'controllerEndpointEmpty': controller.get('EndpointID') in (None, ''),
                    'controllerAbsentFromNetwork': main['Id'] not in members,
                    'databaseAttached': database['Id'] in members,
                }
            except (TypeError, KeyError, AttributeError):
                pass
        trace = trace.tb_next
    result = {'stage': stage, 'sites': sites[-4:]}
    if network_evidence is not None:
        result['network'] = network_evidence
    print(json.dumps(result))
"""


_BOOTSTRAP_NETWORK_FIELDS = {
    'databaseNetworkIdMatches', 'networkNameMatches', 'bridgeDriver', 'localScope', 'scopeEmpty', 'notIngress',
    'controllerNetworkIdMatches', 'controllerNetworkIdEmpty', 'controllerEndpointEmpty', 'controllerAbsentFromNetwork',
    'databaseAttached',
}


def _bootstrap_observe_readback(runtime, source_hash, service_hash, plan):
    if (not _hex(source_hash) or not _hex(service_hash)
            or source_hash != plan.get('collector', {}).get('programSha256')):
        return {'stage': 'unavailable'}
    command = ('/usr/bin/python3', '-I', '-B', '-c', _BOOTSTRAP_OBSERVE, str(runtime.ROOT), ORIGIN,
               source_hash, service_hash)
    record, _ = _review_process(runtime, command, timeout=45)
    if not isinstance(record, dict):
        return {'stage': 'unavailable'}
    stage = record.get('stage')
    if stage == 'observed' and type(record.get('retainedHold')) is bool:
        return {'stage': stage, 'retainedHold': record['retainedHold']}
    sites = record.get('sites')
    if (stage in {'source-read', 'service-construction', 'existing-fence', 'host-idleness', 'source-observation'}
            and type(sites) is list and len(sites) <= 4 and all(type(site) is str and re.fullmatch(
                r'orbis-host(?:-[a-z-]+)?:[1-9][0-9]{0,3}', site) is not None for site in sites)):
        result = {'stage': stage, 'sites': sites}
        network = record.get('network')
        if (stage == 'source-observation' and type(network) is dict and set(network) == _BOOTSTRAP_NETWORK_FIELDS
                and all(type(value) is bool for value in network.values())):
            result['network'] = network
        return result
    return {'stage': 'unavailable'}


def _bootstrap_source_readback(runtime, directory, plan):
    """Read existing custody only. Never return a token, path or private content."""
    evidence = {'reviewIntent': False, 'captureDirectory': False}
    try:
        capture_root = Path(plan['captureRoot'])
        if (not capture_root.is_relative_to(Path('/var/lib/orbis')) or '..' in capture_root.parts
                or capture_root.name != 'bootstrap-sources' or not _hex(plan['operationId'])):
            return evidence
        intent = json.loads(_read(runtime, directory / 'held-review-intent.json', 4096))
        nonce = intent['collectionNonce']
        if type(nonce) is not str or re.fullmatch(r'[A-Za-z0-9_-]{43}', nonce) is None:
            return evidence
        evidence['reviewIntent'] = True
        source = capture_root / plan['operationId'] / ('proposal-' + runtime.sha(nonce.encode('ascii')))
        os.close(_directory(runtime, source))
        evidence['captureDirectory'] = True
        for name, label, phases in (
                ('worker.json', 'worker', {'intent', 'created', 'awaiting-root-ack', 'complete'}),
                ('worker-capability.json', 'capability', {'intent', 'created', 'complete'})):
            try:
                record = json.loads(_read(runtime, source / name, 8192))
                phase = record['phase']
                evidence[label] = phase if isinstance(phase, str) and phase in phases else 'unverified'
            except FileNotFoundError:
                evidence[label] = 'absent'
        for name, label, maximum in (('source.json', 'sourceRecord', 65536),
                                     ('witness.json', 'witnessRecord', 32768)):
            try:
                evidence[label] = bool(_read(runtime, source / name, maximum))
            except FileNotFoundError:
                evidence[label] = False
    except (OSError, ValueError, TypeError, KeyError, runtime.Refused):
        pass
    return evidence


def _bootstrap(runtime, prepared, paired, *, result=None):
    publisher, origin, listener = (prepared[name] for name in ('publisher', 'origin', 'listener'))
    installation = prepared['installationId']
    operation = runtime.sha(_encode([CASE, 'bootstrap', installation, publisher, listener]))
    directory = STATE / 'recovery' / 'bootstrap' / operation
    review = _phase(runtime, _call(runtime, (*HOST, 'review-bootstrap', '--root', str(runtime.ROOT),
        '--docker-context', 'default', '--state-dir', '/var/lib/orbis/state', '--snapshots', '/var/lib/orbis/snapshots',
        '--origin', ORIGIN, '--bootstrap-operation', operation, '--publisher-operation', publisher['operationId'],
        '--publication-sha256', publisher['receiptSha256']), 'paired-root-bootstrap-review-refused', timeout=120),
        'v1-bootstrap-review', {'plan', 'planSha256'})
    review_sha = review['planSha256']
    plan = _review(runtime, directory / 'review-plan.json', review_sha)
    runtime.require(plan == review['plan'] and plan['schema'] == 'orbis.sentinel-bootstrap-review.v2'
                    and plan['operationId'] == operation and plan['installationId'] == installation
                    and plan['origin'] == ORIGIN and plan['root'] == str(runtime.ROOT) and plan['context'] == 'default'
                    and plan['publisher'] == publisher and plan['main']['id'] == origin['mainId'],
                    'paired-root-bootstrap-review-refused')
    _approve(runtime, directory / 'review-approval.json', {'schema': 'orbis.sentinel-bootstrap-review-approval.v2',
             'operationId': operation, 'installationId': installation, 'reviewSha256': review_sha})
    base = ('--bootstrap-operation', operation, '--review-sha256', review_sha)
    try:
        receipt = _component_review(runtime, (*SENTINEL, '--bootstrap', 'prepare-plan', *base), result,
                                    handler_module='orbis_sentinel.bootstrap_supervisor', handler='run_published_bootstrap',
                                    modules=_WORKER_MODULES | {'bootstrap_client', 'recovery_listener_install'},
                                    state_key='localRecoveryBootstrapPlan', failure='paired-root-bootstrap-plan-refused', timeout=180)
    except runtime.Refused:
        if result is not None:
            source = _bootstrap_source_readback(runtime, directory, plan)
            result['localRecoveryBootstrapSource'] = source
            if source['reviewIntent'] and not source['captureDirectory']:
                result['localRecoveryBootstrapObservation'] = _bootstrap_observe_readback(
                    runtime, prepared['collectorSourceSha256'], prepared['hostServiceSha256'], plan)
        raise
    plan_result = _phase(runtime, receipt, 'plan-awaits-approval', {'operationId', 'planSha256'})
    plan_sha = plan_result['planSha256']
    proposal = _review(runtime, directory / 'plan.json', plan_sha)
    runtime.require(plan_result['operationId'] == proposal['operationId'] == operation
                    and proposal['schema'] == 'orbis.sentinel-bootstrap-plan.v2'
                    and proposal['installationId'] == installation and proposal['origin'] == ORIGIN
                    and proposal['reviewSha256'] == review_sha and _hex(proposal['sourceSha256']),
                    'paired-root-bootstrap-plan-refused')
    _approve(runtime, directory / 'approval.json', {'schema': 'orbis.sentinel-bootstrap-approval.v2',
             'operationId': operation, 'installationId': installation, 'planSha256': plan_sha})

    bound = (*base, '--plan-sha256', plan_sha)
    request = runtime.sha(_encode([CASE, operation, plan_sha, 'stage']))
    staged = _call(runtime, (*SENTINEL, '--bootstrap', 'stage', *bound, '--request-id', request),
                   'paired-root-bootstrap-stage-refused', timeout=180)
    runtime.require(staged.get('phase') == 'held-stage-complete' and staged.get('operationId') == operation
                    and staged.get('planSha256') == plan_sha and staged.get('requestId') == request
                    and _hex(staged.get('terminalReceiptSha256')), 'paired-root-bootstrap-stage-refused')
    _review(runtime, directory / 'held-stage-terminal.json', staged['terminalReceiptSha256'])

    delivery = _call(runtime, (*SENTINEL, '--bootstrap', 'prepare-key', *bound),
                     'paired-root-prepare-key-refused')
    revision = delivery.get('keyRevision')
    runtime.require(delivery.get('phase') == 'key-prepared' and delivery.get('operationId') == operation
                    and delivery.get('planSha256') == plan_sha and _hex(revision)
                    and delivery.get('terminalReceiptSha256') == staged['terminalReceiptSha256'],
                    'paired-root-prepare-key-refused')
    private_key = WORK / 'paired-saved-key' / 'emergency-key.txt'
    os.close(_directory(runtime, private_key.parent, create=True))
    runtime.require(not os.path.lexists(private_key), 'paired-root-saved-key-already-exists')
    saved = _phase(runtime, _call(runtime, (*SENTINEL, '--bootstrap', 'save-key', *bound,
                   '--save-key-to', str(private_key)), 'paired-root-save-key-refused'),
                   'key-saved', {'operationId', 'keyRevision'})
    runtime.require(saved['operationId'] == operation and saved['keyRevision'] == revision,
                    'paired-root-save-key-refused')
    saved_identity = _key_identity(runtime, private_key)
    acknowledged = _acknowledge(runtime, (*SENTINEL, '--bootstrap', 'acknowledge-key', *bound),
                                private_key, key_is_valid=paired._key)
    runtime.require(type(acknowledged) is dict and acknowledged.keys() == {'ackReceiptId', 'keyRevision'}
                    and acknowledged['keyRevision'] == revision and _hex(acknowledged['ackReceiptId']),
                    'paired-root-key-ack-refused')

    activation_request = runtime.sha(_encode([CASE, operation, plan_sha, 'activate']))
    projected = _phase(runtime, _call(runtime, (*SENTINEL, '--bootstrap', 'prepare-activation', *bound,
                        '--request-id', activation_request), 'paired-root-activation-plan-refused', timeout=120),
                        'activation-awaits-approval', {'operationId', 'requestId', 'packetSha256'})
    packet_sha = projected['packetSha256']
    packet = _review(runtime, directory / 'activation-packet.json', packet_sha)
    runtime.require(projected['operationId'] == packet['operationId'] == operation
                    and projected['requestId'] == packet['activationRequestId'] == activation_request
                    and packet['schema'] == 'orbis.sentinel-bootstrap-activation-packet.v1'
                    and packet['installationId'] == installation and packet['publication'] == publisher
                    and packet['origin'] == ORIGIN and packet['planSha256'] == plan_sha
                    and packet['reviewSha256'] == review_sha and packet['key'] == {
                        'revision': revision, 'ackReceiptId': acknowledged['ackReceiptId']}
                    and packet['stage']['terminalReceiptSha256'] == staged['terminalReceiptSha256'],
                    'paired-root-activation-plan-refused')
    approval = _approve(runtime, directory / 'activation-approval.json', {
        'schema': 'orbis.sentinel-bootstrap-activation-approval.v1', 'operationId': operation,
        'installationId': installation, 'packetSha256': packet_sha, 'activationRequestId': activation_request})
    activation = (*bound, '--activation-packet-sha256', packet_sha, '--activation-approval-sha256', approval)
    armed = _phase(runtime, _call(runtime, (*SENTINEL, '--bootstrap', 'arm-activation', *activation),
                  'paired-root-activation-arm-refused'), 'activation-armed', {'operationId', 'packetSha256', 'intentSha256'})
    runtime.require(armed['operationId'] == operation and armed['packetSha256'] == packet_sha
                    and _hex(armed['intentSha256']), 'paired-root-activation-arm-refused')
    collected = _call(runtime, (*SENTINEL, '--bootstrap', 'collect-activation', *activation),
                      'paired-root-activation-collection-refused', timeout=180)
    runtime.require(collected.get('phase') == 'activation-committed' and collected.get('operationId') == operation
                    and collected.get('planSha256') == plan_sha and collected.get('packetSha256') == packet_sha
                    and collected.get('commitSha256') == packet['candidate']['projectedCommitSha256']
                    and _hex(collected.get('terminalReceiptSha256')), 'paired-root-activation-collection-refused')
    _review(runtime, directory / 'held-activation-terminal.json', collected['terminalReceiptSha256'])
    committed = _call(runtime, (*SENTINEL, '--bootstrap', 'commit-activation', *activation),
                      'paired-root-activation-commit-refused', timeout=180)
    runtime.require(committed.get('phase') == 'host-config-committed-held' and committed.get('operationId') == operation
                    and committed.get('packetSha256') == packet_sha and _hex(committed.get('completionSha256')),
                    'paired-root-activation-commit-refused')
    released = _phase(runtime, _call(runtime, (*SENTINEL, '--bootstrap', 'release-activation', *activation),
                      'paired-root-activation-release-refused', timeout=180), 'paired-published',
                      {'operationId', 'publicationSha256'})
    runtime.require(released['operationId'] == operation and _hex(released['publicationSha256']),
                    'paired-root-activation-release-refused')
    return private_key, saved_identity, released


def _key_identity(runtime, path, *, remove=None):
    runtime.require(path == WORK / 'paired-saved-key' / 'emergency-key.txt', 'paired-root-saved-key-refused')
    parent = _directory(runtime, path.parent)
    try:
        flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC
        descriptor = os.open(path.name, flags, dir_fd=parent)
        try:
            info = os.fstat(descriptor)
            identity = (_seal(os.fstat(parent)), _seal(info))
            runtime.require(stat.S_ISREG(info.st_mode) and info.st_uid == 0 and info.st_nlink == 1
                            and stat.S_IMODE(info.st_mode) == 0o600 and 0 < info.st_size <= 128
                            and _seal(os.stat(path.name, dir_fd=parent, follow_symlinks=False)) == identity[1],
                            'paired-root-saved-key-refused')
            if remove is not None:
                runtime.require(identity == remove, 'paired-root-saved-key-changed')
                os.unlink(path.name, dir_fd=parent)
                os.fsync(parent)
            return identity
        finally:
            os.close(descriptor)
    finally:
        os.close(parent)


def _remove_key(runtime, key_file, saved_identity):
    try:
        _key_identity(runtime, key_file, remove=saved_identity)
    except (OSError, ValueError):
        return False
    return True


def run(runtime, local_recovery, release, target, *, attempt, bundle, operator_session, result):
    """Run the complete opt-in paired case after the caller's ordinary fresh install."""
    try:
        prepared = prepare(runtime, local_recovery, release, target, attempt=attempt, bundle=bundle,
                           operator_session=operator_session, result=result)
        paired = runtime.load('orbis-official-paired-local-recovery', Path(__file__).parent)
        key_file, saved_identity, activation = _bootstrap(runtime, prepared, paired, result=result)
        result['localRecoveryRootReadback'] = 'paired-published'
        # Resume exactly the published fresh fixture's stopped controller and
        # original proxy after the protected release has removed its hold.
        for name, expected in (('runtipi', prepared['origin']['mainId']),
                               ('runtipi-reverse-proxy', prepared['listener']['proxyId'])):
            state = runtime.run(runtime.DOCKER + ['inspect', '--format', '{{.Id}} {{.State.Running}}', name])
            runtime.require(state == expected + ' false', 'paired-root-dashboard-return-refused')
        runtime.run(['/usr/bin/systemctl', 'start', 'orbis-host.service'], timeout=90,
                    code='paired-root-dashboard-return-refused')
        runtime.run(runtime.DOCKER + ['start', prepared['origin']['mainId'], prepared['listener']['proxyId']],
                    timeout=90, code='paired-root-dashboard-return-refused')
        local_recovery.wait_for_restored_controller(runtime, result)
        runtime.require(not result.get('localRecoveryIndependentTransportVerified'), 'paired-root-outage-result-reused')
        timeline = prepared.get('originTimeline')
        if timeline is not None:
            timeline.record('beforeOutage')
        try:
            paired.verify_outage(runtime, local_recovery, target, prepared['edgeGeneration'], key_file=key_file,
                                 operator_session=operator_session, paired_release=activation, result=result)
        finally:
            if result.get('localRecoveryIndependentTransportVerified') is True:
                result['localRecoveryFixtureKeyRemoved'] = _remove_key(runtime, key_file, saved_identity)
        if timeline is not None and result.get('localRecoveryIndependentTransportVerified') is True:
            timeline.record('afterOutage')
        return prepared['origin']
    except runtime.Refused:
        raise
    except (OSError, ValueError, KeyError, TypeError, RuntimeError, subprocess.SubprocessError):
        raise runtime.Refused('paired-root-bootstrap-refused') from None
