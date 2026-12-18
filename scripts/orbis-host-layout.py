#!/usr/bin/env python3
"""Root-reviewed legacy installation layout, separate from config authority."""
import argparse
import hashlib
import fcntl
import importlib.util
import json
import os
import re
import secrets
import stat
import subprocess
import sys
from pathlib import Path
from contextlib import contextmanager
from contextvars import ContextVar
from types import SimpleNamespace

_spec = importlib.util.spec_from_file_location('orbis_layout_reset_authority', Path(__file__).with_name('orbis-reset-authority.py'))
R = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(R)

STATE_ROOT = Path('/var/lib/orbis/state')
PLAN_SCHEMA = 'orbis.installation-layout-review.v1'
SCHEMA = 'orbis.installation-layout.v1'
PURPOSES = {'retained-authority': 'retained-authority', 'capture-fence': 'capture-fence.json',
            'restore-selector': 'restore-selector.json', 'host-lock': 'host.lock',
            'credential-fence': 'credential-fence.json',
            'proxy-config': 'proxy-config', 'proxy-identity': 'proxy-identity'}
FILES = frozenset({'docker-compose.yml', 'orbis-compose.yml', 'orbis-host-compose.yml', '.env',
                   'user-config/tipi-compose.yml', 'VERSION'})
LIMIT = 1024 * 1024
RECEIPT_LIMIT = 65536
FRESH_LAYOUT = 'orbis.fresh-installation-layout.v1'
LayoutError = R.ResetAuthorityError
ENROLLMENT_DESCRIPTOR = ContextVar('orbis_layout_enrollment_descriptor', default=None)


def legacy_path(root, purpose):
    root = Path(root)
    suffixes = {'retained-authority': 'retained-authority', 'capture-fence': 'capture-fence.json',
                'restore-selector': 'retained-restore.json', 'host-lock': 'host.lock',
                'credential-fence': 'credential-fence.json'}
    if purpose not in suffixes:
        raise LayoutError('Unsupported legacy authority purpose')
    return root.parent / ('.' + root.name + '.orbis-' + suffixes[purpose])


def _no_legacy_authority(root):
    for purpose in ('retained-authority', 'capture-fence', 'restore-selector', 'credential-fence'):
        path = legacy_path(root, purpose)
        try:
            path.lstat()
        except FileNotFoundError:
            continue
        raise LayoutError('Legacy installation authority requires explicit reconciliation before layout adoption')


def selected_path(root, purpose):
    """Select storage only; this does not authorize Docker or Compose execution."""
    fallback = legacy_path(root, purpose)
    if not STATE_ROOT.exists() and not STATE_ROOT.is_symlink():
        return fallback
    receipt = read(root)
    if receipt is None:
        return fallback
    _no_legacy_authority(root)
    return namespace(root) / PURPOSES[purpose]


def lock_paths(root):
    legacy = legacy_path(root, 'host-lock')
    selected = selected_path(root, 'host-lock')
    return [legacy] if selected == legacy else [legacy, selected]


def _lock_identity(info):
    if (not stat.S_ISREG(info.st_mode) or info.st_uid != os.geteuid() or info.st_nlink != 1
            or stat.S_IMODE(info.st_mode) != 0o600):
        raise LayoutError('Installation lock is not protected')
    return {'device': info.st_dev, 'inode': info.st_ino, 'uid': info.st_uid,
            'gid': info.st_gid, 'mode': stat.S_IMODE(info.st_mode)}


def open_locks(root, *, create=True):
    """Hold the legacy lock first so previously loaded helpers remain serialized."""
    paths = lock_paths(root)
    descriptors = []
    try:
        for path in paths:
            descriptor = os.open(path, os.O_RDWR | os.O_NOFOLLOW | (os.O_CREAT if create else 0), 0o600)
            descriptors.append(descriptor)
            before = _lock_identity(os.fstat(descriptor))
            fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
            if before != _lock_identity(path.lstat()) or before != _lock_identity(os.fstat(descriptor)):
                raise LayoutError('Installation lock changed')
        if paths != lock_paths(root):
            raise LayoutError('Installation authority changed while acquiring its locks')
        return descriptors
    except BaseException:
        for descriptor in reversed(descriptors):
            os.close(descriptor)
        raise


def borrow_locks(root, inherited):
    """Continue the exact named lock descriptions held by a Root coordinator.

    This neither creates locks nor grants installation/recovery authority.
    Close returned duplicates without LOCK_UN; their parent owns the lease.
    """
    paths = lock_paths(root)
    if (type(inherited) is not tuple or len(inherited) != len(paths)
            or any(type(descriptor) is not int or descriptor < 3 for descriptor in inherited)):
        raise LayoutError('The complete installation lock lease is required')
    descriptors = []
    try:
        for path, parent in zip(paths, inherited):
            descriptor = os.dup(parent)
            descriptors.append(descriptor)
            if fcntl.fcntl(descriptor, fcntl.F_GETFL) & os.O_ACCMODE != os.O_RDWR:
                raise LayoutError('The inherited installation lock is not writable')
            before = _lock_identity(os.fstat(descriptor))
            if before != _lock_identity(path.lstat()):
                raise LayoutError('The inherited installation lock differs from its named file')
            fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
            if before != _lock_identity(path.lstat()) or before != _lock_identity(os.fstat(descriptor)):
                raise LayoutError('The inherited installation lock changed')
        if paths != lock_paths(root):
            raise LayoutError('Installation authority changed while continuing its locks')
        return descriptors
    except BaseException:
        for descriptor in reversed(descriptors):
            os.close(descriptor)
        raise


def verify_locks(root, descriptors):
    paths = lock_paths(root)
    if type(descriptors) is not tuple or len(descriptors) != len(paths):
        raise LayoutError('The complete installation lock lease changed')
    for path, descriptor in zip(paths, descriptors):
        if (type(descriptor) is not int or descriptor < 3
                or fcntl.fcntl(descriptor, fcntl.F_GETFL) & os.O_ACCMODE != os.O_RDWR
                or _lock_identity(os.fstat(descriptor)) != _lock_identity(path.lstat())):
            raise LayoutError('The installation lock lease changed')
    if paths != lock_paths(root):
        raise LayoutError('Installation authority changed during its lock lease')


def _operator():
    if os.geteuid() != 0:
        raise LayoutError('Installation layout review requires a root operator')


def namespace(root):
    root = Path(root)
    if not root.is_absolute() or str(root) != os.path.realpath(root):
        raise LayoutError('Installation path must be canonical')
    path = STATE_ROOT / 'installations' / hashlib.sha256(os.fsencode(str(root))).hexdigest()
    if path.is_relative_to(root) or root.is_relative_to(path):
        raise LayoutError('Installation authority must be outside installation storage')
    return path


def _filesystem(path, mountinfo):
    view = R.filesystem(path, mountinfo)
    if view['fsType'] == 'nsfs':
        raise LayoutError('Installation authority requires a persistent filesystem')
    return R._durable_filesystem(view)


def _plan(root, daemon, context, ancestry, mountinfo):
    if not isinstance(daemon, str) or not daemon or not isinstance(context, str) or not context:
        raise LayoutError('Docker daemon and context are required')
    authority_view = R.filesystem(STATE_ROOT, mountinfo)
    if authority_view != R.filesystem(namespace(root), mountinfo) or authority_view != R.filesystem(STATE_ROOT / 'installations', mountinfo):
        raise LayoutError('Installation authority cannot use an aliased mount')
    return {'schema': PLAN_SCHEMA, 'root': str(root), 'ancestry': ancestry, 'daemon': daemon,
            'context': context, 'namespace': str(namespace(root)),
            'installationFilesystem': _filesystem(root, mountinfo),
            'authorityFilesystem': _filesystem(STATE_ROOT, mountinfo)}


def plan_sha256(plan):
    return hashlib.sha256(json.dumps(plan, sort_keys=True, separators=(',', ':')).encode()).hexdigest()


def _same_plan(recorded, current):
    if not isinstance(recorded, dict) or not isinstance(current, dict) or set(recorded) != set(current):
        return False
    fs_keys = ('installationFilesystem', 'authorityFilesystem')
    return (all(recorded[key] == current[key] for key in recorded if key not in fs_keys)
            and all(R.same_durable_filesystem(recorded[key], current[key]) for key in fs_keys))


def _ownership_bootstrap():
    spec = importlib.util.spec_from_file_location('orbis_layout_ownership_bootstrap', Path(__file__).with_name('orbis-host-ownership-bootstrap.py'))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def review(root, daemon, context, mountinfo=None):
    """Return a read-only plan. Its digest must be approved separately by root."""
    _operator()
    root = Path(root)
    with R._reviewed_ancestry(root) as (ancestry, seal):
        plan = _plan(root, daemon, context, ancestry, mountinfo)
        seal()
        return plan


def _fresh_record(name, approved, legacy_lock):
    return (json.dumps({'schema': FRESH_LAYOUT, 'namespace': name, 'approvedPlanSha256': approved,
                        'legacyLock': legacy_lock}, sort_keys=True, separators=(',', ':')) + '\n').encode()


def _read_fresh_claim(state, name):
    try:
        fd = os.open('.fresh-layout-' + name + '.json', os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=state)
    except FileNotFoundError:
        return None
    try:
        info = os.fstat(fd)
        _lock_identity(info)
        if not 0 < info.st_size <= 4096:
            raise LayoutError('Fresh installation layout claim is invalid')
        body = os.read(fd, 4097)
        if len(body) != info.st_size:
            raise LayoutError('Fresh installation layout claim changed')
        return body
    finally:
        os.close(fd)


def _exclusive_record(directory, name, body):
    fd = os.open(name, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=directory)
    with os.fdopen(fd, 'wb') as stream:
        os.fchmod(stream.fileno(), 0o600)
        stream.write(body)
        stream.flush()
        os.fsync(stream.fileno())


def _record_fresh_claim(state, name, approved, legacy_lock):
    # The namespace itself is reserved for the layout and its later custody.
    # A separate claim lets the installer resume before the layout becomes visible.
    body = _fresh_record(name, approved, legacy_lock)
    existing = _read_fresh_claim(state, name)
    if existing is None:
        pending = '.fresh-layout-stage-' + secrets.token_hex(12)
        try:
            _exclusive_record(state, pending, body)
            os.rename(pending, '.fresh-layout-' + name + '.json', src_dir_fd=state, dst_dir_fd=state)
        finally:
            try:
                os.unlink(pending, dir_fd=state)
            except FileNotFoundError:
                pass
        os.fsync(state)
        existing = _read_fresh_claim(state, name)
    if existing != body:
        raise LayoutError('Fresh installation layout claim differs from the verified installation')


def fresh_installation_layout(root, daemon, context, mountinfo=None):
    """Recognize installer-created storage only while its original root is empty."""
    receipt = read(root, daemon, context, mountinfo)
    if receipt is None:
        return False
    name = namespace(root).name
    with R._root_descriptor(root) as directory, R._control_descriptor(STATE_ROOT) as state:
        R._require_private(os.fstat(state))
        return not os.listdir(directory) and _read_fresh_claim(state, name) == _fresh_record(
            name, receipt['approvedPlanSha256'], receipt['legacyLock'])


def prepare_fresh_installation(root, daemon, context, mountinfo=None):
    """Select protected storage before the root-owned installer creates any installation files."""
    _operator()
    with R._control_descriptor(STATE_ROOT, create=True) as state:
        R._require_private(os.fstat(state))
        proposed = review(root, daemon, context, mountinfo)
        if fresh_installation_layout(root, daemon, context, mountinfo):
            return
        prepare(root, daemon, context, plan_sha256(proposed), mountinfo, fresh_installation=True)


def prepare(root, daemon, context, approved_plan_sha256, mountinfo=None, *, fresh_installation=False):
    """Publish the exact layout selected by the operator or a verified fresh installer."""
    _operator()
    root = Path(root)
    with R._reviewed_ancestry(root) as (ancestry, seal):
        proposed = _plan(root, daemon, context, ancestry, mountinfo)
        if not isinstance(approved_plan_sha256, str) or approved_plan_sha256 != plan_sha256(proposed):
            raise LayoutError('Exact root-operator plan approval is required')
        seal()
    with enrollment_lock(root) as legacy_lock, R._reviewed_ancestry(root) as (ancestry, seal):
        plan = _plan(root, daemon, context, ancestry, mountinfo)
        if not isinstance(approved_plan_sha256, str) or approved_plan_sha256 != plan_sha256(plan):
            raise LayoutError('Exact root-operator plan approval is required')
        def check():
            seal()
            _no_legacy_authority(root)
            if _plan(root, daemon, context, ancestry, mountinfo) != plan:
                raise LayoutError('Installation layout changed during enrollment')
            if fresh_installation:
                with R._root_descriptor(root) as directory:
                    if os.listdir(directory):
                        raise LayoutError('Fresh installation layout requires an empty root')
        check()
        # A new namespace supersedes a fresh-install birth proof. Retire that
        # proof under this live lock before allocating the namespace, so losing
        # the later admission mount can never resurrect initial authority.
        birth = root.parent / ('.' + root.name + '.orbis-main-ownership-bootstrap.json')
        if any(os.path.lexists(birth.with_name(birth.name + suffix)) for suffix in ('', '.pending', '.retired')):
            if fresh_installation:
                raise LayoutError('Existing installation ownership must be reviewed before changing layout')
            _ownership_bootstrap().retire_for_layout(root, SimpleNamespace(
                ENROLLMENT_DESCRIPTOR=ENROLLMENT_DESCRIPTOR, _lock_identity=_lock_identity,
                legacy_path=legacy_path, _no_legacy_authority=_no_legacy_authority), legacy_lock)
        # STATE_ROOT is existing protected service state, never created here.
        with R._control_descriptor(STATE_ROOT) as state:
            R._require_private(os.fstat(state))
            try:
                os.mkdir('installations', 0o700, dir_fd=state)
                os.fsync(state)
            except FileExistsError:
                pass
            with R._control_descriptor(STATE_ROOT / 'installations') as base:
                R._require_private(os.fstat(base))
                check()
                name = namespace(root).name
                if os.path.lexists(namespace(root)):
                    raise LayoutError('Installation enrollment exists or is interrupted; preserve for review')
                if fresh_installation:
                    _record_fresh_claim(state, name, approved_plan_sha256, legacy_lock)
                elif _read_fresh_claim(state, name) is not None:
                    raise LayoutError('Resume the pending fresh installer layout through the guided installer')
                stage = '.layout-stage-' + secrets.token_hex(12)
                os.mkdir(stage, 0o700, dir_fd=base)
                fd = os.open(stage, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=base)
                published = False
                try:
                    R._require_private(os.fstat(fd))
                    receipt = {'schema': SCHEMA, 'plan': plan, 'approvedPlanSha256': approved_plan_sha256,
                               'legacyLock': legacy_lock}
                    body = (json.dumps(receipt, sort_keys=True, separators=(',', ':')) + '\n').encode()
                    if len(body) > RECEIPT_LIMIT:
                        raise LayoutError('Installation enrollment is too large')
                    check()
                    _exclusive_record(fd, 'layout.json', body)
                    os.fsync(fd)
                    R._assert_entry_named(base, fd, stage)
                    check()
                    os.rename(stage, name, src_dir_fd=base, dst_dir_fd=base)
                    published = True
                    os.fsync(base)
                    R._assert_entry_named(base, fd, name)
                    check()
                    return receipt
                finally:
                    try:
                        if not published:
                            R._assert_entry_named(base, fd, stage)
                            try:
                                os.unlink('layout.json', dir_fd=fd)
                            except FileNotFoundError:
                                pass
                            os.rmdir(stage, dir_fd=base)
                            os.fsync(base)
                    finally:
                        os.close(fd)


def read(root, daemon=None, context=None, mountinfo=None):
    """Return None only for an absent namespace; invalid enrollment fails closed."""
    _operator()
    root = Path(root)
    path = namespace(root)
    try:
        with R._control_descriptor(STATE_ROOT) as state:
            R._require_private(os.fstat(state))
            try:
                base = os.open('installations', os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=state)
            except FileNotFoundError:
                return None
            try:
                R._require_private(os.fstat(base))
                try:
                    fd = os.open(path.name, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=base)
                except FileNotFoundError:
                    return None
                try:
                    R._require_private(os.fstat(fd))
                    receipt_fd = os.open('layout.json', os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=fd)
                    try:
                        before = os.fstat(receipt_fd)
                        if (not stat.S_ISREG(before.st_mode) or before.st_nlink != 1 or before.st_uid != os.geteuid()
                                or stat.S_IMODE(before.st_mode) != 0o600):
                            raise LayoutError('Installation enrollment is not protected')
                        with os.fdopen(receipt_fd, 'rb', closefd=False) as source:
                            body = source.read(RECEIPT_LIMIT + 1)
                        after = os.stat('layout.json', dir_fd=fd, follow_symlinks=False)
                        if len(body) > RECEIPT_LIMIT:
                            raise LayoutError('Installation enrollment is invalid')
                        if (before.st_dev, before.st_ino, before.st_mode, before.st_uid, before.st_gid, before.st_nlink, before.st_size, before.st_mtime_ns, before.st_ctime_ns) != (after.st_dev, after.st_ino, after.st_mode, after.st_uid, after.st_gid, after.st_nlink, after.st_size, after.st_mtime_ns, after.st_ctime_ns):
                            raise LayoutError('Installation enrollment changed')
                        value = json.loads(body)
                    finally:
                        os.close(receipt_fd)
                    if (not isinstance(value, dict) or set(value) != {'schema', 'plan', 'approvedPlanSha256', 'legacyLock'}
                            or value['schema'] != SCHEMA
                            or body != (json.dumps(value, sort_keys=True, separators=(',', ':')) + '\n').encode()):
                        raise LayoutError('Installation enrollment is invalid')
                    with R._reviewed_ancestry(root) as (ancestry, seal):
                        recorded = value['plan']
                        if not isinstance(recorded, dict):
                            raise LayoutError('Installation enrollment is invalid')
                        plan = _plan(root, daemon if daemon is not None else recorded.get('daemon'),
                                     context if context is not None else recorded.get('context'), ancestry, mountinfo)
                        if value['approvedPlanSha256'] != plan_sha256(recorded) or not _same_plan(recorded, plan):
                            raise LayoutError('Installation enrollment identity changed')
                        if value['legacyLock'] != _lock_identity(legacy_path(root, 'host-lock').lstat()):
                            raise LayoutError('Legacy installation lock identity changed')
                        seal()
                    R._assert_entry_named(base, fd, path.name)
                    R._assert_entry_named(state, base, 'installations')
                    _no_legacy_authority(root)
                    return value
                finally:
                    os.close(fd)
            finally:
                os.close(base)
    except (OSError, ValueError, TypeError, KeyError) as error:
        raise LayoutError('Installation enrollment is unavailable or invalid; preserve it for review') from error


@contextmanager
def enrollment_lock(root):
    """Serialize adoption with the existing host lock; retain every legacy file."""
    _no_legacy_authority(root)
    path = legacy_path(root, 'host-lock')
    descriptor = os.open(path, os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
    token = None
    try:
        info = _lock_identity(os.fstat(descriptor))
        fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
        if _lock_identity(path.lstat()) != info:
            raise LayoutError('Legacy installation lock changed')
        _no_legacy_authority(root)
        token = ENROLLMENT_DESCRIPTOR.set(descriptor)
        yield info
        if _lock_identity(path.lstat()) != info or _lock_identity(os.fstat(descriptor)) != info:
            raise LayoutError('Legacy installation lock changed')
    finally:
        if token is not None:
            ENROLLMENT_DESCRIPTOR.reset(token)
        os.close(descriptor)


def purpose_path(root, daemon, context, purpose, mountinfo=None):
    if not isinstance(purpose, str) or purpose not in PURPOSES:
        raise LayoutError('Unsupported installation authority purpose')
    if read(root, daemon, context, mountinfo) is None:
        return None
    return namespace(root) / PURPOSES[purpose]


def observe_files(root, daemon, context, names, mountinfo=None):
    """Hash bounded root-owned files as observations, never as execution authority."""
    if (not isinstance(names, (list, tuple)) or any(not isinstance(name, str) for name in names)
            or len(names) != len(set(names)) or any(name not in FILES for name in names)):
        raise LayoutError('Unsupported installation observation')
    receipt = read(root, daemon, context, mountinfo)
    if receipt is None:
        raise LayoutError('Reviewed installation enrollment is required')
    root = Path(root)
    result = {}
    def seal_file(value):
        return tuple(getattr(value, key) for key in ('st_dev', 'st_ino', 'st_mode', 'st_uid', 'st_gid',
                                                    'st_nlink', 'st_size', 'st_mtime_ns', 'st_ctime_ns'))
    with R._reviewed_ancestry(root) as (ancestry, seal):
        live_plan = _plan(root, daemon, context, ancestry, mountinfo)
        if not _same_plan(receipt['plan'], live_plan):
            raise LayoutError('Installation enrollment identity changed')
        rootfd = os.open(str(root), os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        opened, files, directories, absent = [], [], [], []
        try:
            info = os.fstat(rootfd)
            if (info.st_dev, info.st_ino) != (ancestry[-1]['device'], ancestry[-1]['inode']):
                raise LayoutError('Installation root changed')
            for name in names:
                parts = name.split('/')
                parent = rootfd
                if len(parts) == 2:
                    try:
                        parent = os.open(parts[0], os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=rootfd)
                    except FileNotFoundError:
                        result[name] = None
                        absent.append((rootfd, parts[0]))
                        continue
                    opened.append(parent)
                    directories.append((rootfd, parts[0], parent, os.fstat(parent)))
                try:
                    filefd = os.open(parts[-1], os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=parent)
                except FileNotFoundError:
                    result[name] = None
                    absent.append((parent, parts[-1]))
                    continue
                opened.append(filefd)
                before = os.fstat(filefd)
                if (not stat.S_ISREG(before.st_mode) or before.st_nlink != 1 or before.st_uid != os.geteuid()
                        or not 0 <= before.st_size <= LIMIT):
                    raise LayoutError('Installation observation is not a root-owned bounded regular file')
                with os.fdopen(filefd, 'rb', closefd=False) as source:
                    body = source.read(LIMIT + 1)
                if len(body) > LIMIT or len(body) != before.st_size:
                    raise LayoutError('Installation observation changed')
                files.append((parent, parts[-1], filefd, seal_file(before)))
                result[name] = hashlib.sha256(body).hexdigest()
            for parent, name, descriptor, expected in files:
                if any(seal_file(info) != expected for info in
                       (os.fstat(descriptor), os.stat(name, dir_fd=parent, follow_symlinks=False))):
                    raise LayoutError('Installation observation changed')
            for parent, name in absent:
                try:
                    os.stat(name, dir_fd=parent, follow_symlinks=False)
                except FileNotFoundError:
                    continue
                raise LayoutError('Installation observation absence changed')
            for parent, name, descriptor, before in directories:
                keys = ('st_dev', 'st_ino', 'st_mode', 'st_uid', 'st_gid')
                if any(tuple(getattr(info, key) for key in keys) != tuple(getattr(before, key) for key in keys)
                       for info in (os.fstat(descriptor), os.stat(name, dir_fd=parent, follow_symlinks=False))):
                    raise LayoutError('Installation observation directory changed')
            seal()
            if _plan(root, daemon, context, ancestry, mountinfo) != live_plan:
                raise LayoutError('Installation enrollment identity changed')
            return result
        finally:
            for descriptor in reversed(opened):
                os.close(descriptor)
            os.close(rootfd)


def _cli_docker_output(context, arguments):
    result = subprocess.run(['docker', '--context', context, *arguments], cwd='/',
                            capture_output=True, text=True, check=False, timeout=15)
    if result.returncode or len(result.stdout.encode()) > 4096:
        raise LayoutError('The selected local Docker identity could not be inspected')
    return result.stdout.strip()


def _cli_daemon(context):
    endpoint = json.loads(_cli_docker_output(context, ['context', 'inspect', context,
                                                     '--format', '{{json .Endpoints.docker.Host}}']))
    if (type(endpoint) is not str or not endpoint.startswith('unix:///')
            or any(ord(char) < 32 or ord(char) == 127 for char in endpoint)
            or not Path(endpoint[7:]).is_socket()):
        raise LayoutError('Layout review requires the selected local Docker socket')
    daemon = _cli_docker_output(context, ['info', '--format', '{{.ID}}'])
    if not 1 <= len(daemon) <= 256 or any(ord(char) < 33 or ord(char) > 126 for char in daemon):
        raise LayoutError('The selected Docker daemon identity is invalid')
    return daemon


def main(argv=None):
    parser = argparse.ArgumentParser(description='Review or adopt protected installation storage without changing the controller.')
    parser.add_argument('action', choices=('review', 'adopt', 'review-reset'))
    parser.add_argument('root', type=Path)
    parser.add_argument('--docker-context', required=True)
    parser.add_argument('--confirm-root', help='exact installation root required for adoption')
    parser.add_argument('--approved-plan-sha256', help='separately reviewed layout plan digest required for adoption')
    args = parser.parse_args(argv)
    if args.action != 'adopt' and (args.confirm_root is not None or args.approved_plan_sha256 is not None):
        parser.error('Approval options require adopt')
    if args.action == 'adopt' and (args.confirm_root is None or args.approved_plan_sha256 is None):
        parser.error('Adoption requires --confirm-root and --approved-plan-sha256')
    try:
        _operator()
        if sys.platform != 'linux':
            raise LayoutError('Layout review must run on the Linux Docker host')
        root = args.root
        if (not root.is_absolute() or root.resolve(strict=True) != root or not root.is_dir()
                or len(os.fsencode(root)) > 4096
                or any(ord(char) < 32 or ord(char) == 127 for char in str(root))):
            raise LayoutError('Layout review requires the canonical installation directory')
        if not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9_.-]{0,127}', args.docker_context):
            raise LayoutError('Layout review requires the exact Docker context name')
        if args.action == 'adopt' and (args.confirm_root != str(root)
                or not re.fullmatch(r'[a-f0-9]{64}', args.approved_plan_sha256)):
            raise LayoutError('Adoption requires the exact root and reviewed plan digest')
        daemon = _cli_daemon(args.docker_context)
        if args.action == 'review-reset':
            if read(root, daemon, args.docker_context) is None:
                raise LayoutError('Reset review requires the separately adopted installation layout')
            plan = R.review_external_legacy(root, hashlib.sha256(daemon.encode()).hexdigest(), args.docker_context)
            print(json.dumps({'result': 'reset-review-required', 'planSha256': R.review_plan_sha256(plan), 'plan': plan}, indent=2))
            return 0
        proposed = review(root, daemon, args.docker_context)
        if args.action == 'review':
            result = {'result': 'review-required', 'planSha256': plan_sha256(proposed), 'plan': proposed}
        else:
            if _cli_daemon(args.docker_context) != daemon:
                raise LayoutError('The Docker daemon changed after layout review')
            receipt = read(root, daemon, args.docker_context)
            result_name = 'layout-already-adopted'
            if receipt is None:
                receipt = prepare(root, daemon, args.docker_context, args.approved_plan_sha256)
                result_name = 'layout-adopted'
            elif receipt['plan'] != proposed or receipt['approvedPlanSha256'] != args.approved_plan_sha256:
                raise LayoutError('The existing layout does not match the reviewed plan')
            if _cli_daemon(args.docker_context) != daemon:
                raise LayoutError('The Docker daemon changed; preserve the allocated layout for review')
            result = {'result': result_name, 'planSha256': receipt['approvedPlanSha256'],
                      'namespace': str(namespace(root))}
        print(json.dumps(result, indent=2))
        return 0
    except (OSError, ValueError, KeyError, TypeError, subprocess.TimeoutExpired):
        print('Installation layout operation refused; preserve existing state and review the selected root, daemon and approval.', file=sys.stderr)
        return 2


if __name__ == '__main__':
    sys.exit(main())
