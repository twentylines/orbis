#!/usr/bin/env python3
"""Review legacy deployment custody without issuing account ownership authority.

An independent Root decision may authorize the exact never-managed legacy plan.
This module cannot create that authorization, infer it from missing recovery
configuration, or authorize replacement/reset. Fresh still needs its separate
durable transaction permit and stopped-controller checks.
"""
import argparse
import copy
from contextlib import ExitStack, contextmanager
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import re
import stat
import subprocess
import threading
from types import SimpleNamespace


def _container_definition_module():
    import importlib.util
    from pathlib import Path
    spec = importlib.util.spec_from_file_location('orbis_container_definition', Path(__file__).with_name('orbis-container-definition.py'))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


CONTAINER_DEFINITION = _container_definition_module()


def load(name, key):
    spec = importlib.util.spec_from_file_location(key, Path(__file__).with_name(name))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


B = load('orbis-host-ownership-bootstrap.py', 'orbis_legacy_birth_reader')
E = load('orbis-host-existing-ownership.py', 'orbis_legacy_data_observer')
C, K = B.C, B.K
OWNER = 0
SCHEMA = 'orbis.legacy-ownership-review.v1'
AUTHORIZATION = 'orbis.legacy-ownership-authorization.v1'
POLICY = 'root-reviewed-never-managed-legacy.v1'
LIMIT = 16384
FILES = ('docker-compose.yml', '.env', 'VERSION', 'user-config/tipi-compose.yml', 'orbis-host-compose.yml')
OPTIONAL_FILES = frozenset({'user-config/tipi-compose.yml', 'orbis-host-compose.yml'})
_KEY = object()


STOCK_PERMISSION_SCHEMA = 'orbis.stock-412-permission-intent.v1'
STOCK_FILE_LIMIT = 1024 * 1024
# Exact weak modes produced by the official 4.12 CLI on the data paths used
# by the Fresh ownership witness. No application subtree is rewritten.
STOCK_MODES = {
    'state': ('directory', 0o777, 0o755, True),
    'user-config': ('directory', 0o777, 0o755, False),
    '.env': ('file', 0o664, 0o600, True),
    'VERSION': ('file', 0o664, 0o644, True),
    'docker-compose.yml': ('file', 0o664, 0o644, True),
    'state/settings.json': ('file', 0o666, 0o644, False),
    'user-config/tipi-compose.yml': ('file', 0o777, 0o644, False),
    'user-config/tipi.env': ('file', 0o777, 0o600, False),
}



def _stock_source_mode(name, mode):
    return name in STOCK_MODES and (mode == STOCK_MODES[name][1]
                                    or name == 'user-config/tipi-compose.yml' and mode == 0o664)


class StockPermissionError(ValueError):
    pass


def _stock_identity(info):
    return [info.st_dev, info.st_ino, info.st_uid, info.st_gid]


class StockData:
    """Pin exactly the recognized stock entries within the same data mount."""

    def __init__(self, root_fd, check_root, mount_id):
        self.root_fd, self.check_root, self.mount_id = root_fd, check_root, mount_id
        self.mount = mount_id(root_fd)
        self.identity = _stock_identity(os.fstat(root_fd))

    def _root(self):
        self.check_root()
        if _stock_identity(os.fstat(self.root_fd)) != self.identity or self.mount_id(self.root_fd) != self.mount:
            raise StockPermissionError('The reviewed stock data root changed')

    def _open(self, parent, name, kind, resources):
        flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC
        if kind == 'directory':
            flags |= os.O_DIRECTORY
        descriptor = os.open(name, flags, dir_fd=parent)
        resources.callback(os.close, descriptor)
        info = os.fstat(descriptor)
        expected_type = stat.S_ISDIR if kind == 'directory' else stat.S_ISREG
        if (info.st_uid != OWNER or not expected_type(info.st_mode) or self.mount_id(descriptor) != self.mount
                or kind == 'file' and (info.st_nlink != 1 or not 0 <= info.st_size <= STOCK_FILE_LIMIT)):
            raise StockPermissionError('A stock permission target needs separate custody review')
        return descriptor

    def _observe(self, descriptor, kind):
        before = os.fstat(descriptor)
        result = {'kind': kind, 'identity': _stock_identity(before), 'mode': stat.S_IMODE(before.st_mode)}
        if kind == 'file':
            body = os.pread(descriptor, STOCK_FILE_LIMIT + 1, 0)
            after = os.fstat(descriptor)
            if (len(body) != before.st_size or len(body) > STOCK_FILE_LIMIT
                    or _stock_identity(after) != _stock_identity(before)
                    or (after.st_mode, after.st_nlink, after.st_size, after.st_mtime_ns, after.st_ctime_ns)
                    != (before.st_mode, before.st_nlink, before.st_size, before.st_mtime_ns, before.st_ctime_ns)):
                raise StockPermissionError('A reviewed stock file changed during inspection')
            result['sha256'] = hashlib.sha256(body).hexdigest()
        return result

    def _targets(self, resources):
        self._root()
        entries = {}
        directories = {}
        for relative, (kind, _, _, required) in STOCK_MODES.items():
            path = Path(relative)
            parent = self.root_fd if len(path.parts) == 1 else directories.get(path.parts[0])
            if parent is None:
                entries[relative] = None
                continue
            try:
                descriptor = self._open(parent, path.name, kind, resources)
            except FileNotFoundError:
                if required:
                    raise StockPermissionError('A required stock permission target is missing') from None
                entries[relative] = None
                continue
            if kind == 'directory':
                directories[relative] = descriptor
            entries[relative] = (descriptor, self._observe(descriptor, kind))
        self._root()
        return entries

    def review(self):
        with ExitStack() as resources:
            entries = self._targets(resources)
            plan = {}
            for name, entry in entries.items():
                if entry is None:
                    plan[name] = None
                    continue
                observed = entry[1]
                _, _, prepared, _ = STOCK_MODES[name]
                mode = observed['mode']
                if _stock_source_mode(name, mode):
                    plan[name] = {**observed, 'preparedMode': prepared}
                elif not mode & 0o7022:
                    plan[name] = {**observed, 'preparedMode': mode}
                else:
                    raise StockPermissionError('The installation has an unrecognized stock permission mode')
            self._root()
            return {'schema': STOCK_PERMISSION_SCHEMA, 'rootIdentity': self.identity[:], 'entries': plan}

    def _check(self, plan, observed):
        if (set(plan) != {'schema', 'rootIdentity', 'entries'} or plan['schema'] != STOCK_PERMISSION_SCHEMA
                or plan['rootIdentity'] != self.identity or plan['entries'].keys() != STOCK_MODES.keys()):
            raise StockPermissionError('The stock permission intent has an unexpected source identity')
        for name, reviewed in plan['entries'].items():
            entry = observed[name]
            if reviewed is None:
                if entry is not None:
                    raise StockPermissionError('A stock permission target appeared after review')
                continue
            current = entry[1] if entry is not None else None
            _, _, prepared, _ = STOCK_MODES[name]
            old, new = reviewed['mode'], reviewed['preparedMode']
            allowed = new == prepared if _stock_source_mode(name, old) else new == old and not old & 0o7022
            if (not allowed or current is None or current['mode'] not in (old, new)
                    or {key: value for key, value in current.items() if key != 'mode'}
                    != {key: value for key, value in reviewed.items() if key not in {'mode', 'preparedMode'}}):
                raise StockPermissionError('Stock permission custody changed since the protected intent')

    def verify(self, plan, *, prepared=False):
        with ExitStack() as resources:
            current = self._targets(resources)
            self._check(plan, current)
            if prepared and any(current[name][1]['mode'] != item['preparedMode']
                                for name, item in plan['entries'].items() if item is not None):
                raise StockPermissionError('A prepared stock permission changed')

    def move(self, plan, *, prepare, verify_intent):
        if os.geteuid() != OWNER or type(prepare) is not bool:
            raise StockPermissionError('Stock permission changes need the existing Root transaction')
        verify_intent(plan)
        with ExitStack() as resources:
            observed = self._targets(resources)
            self._check(plan, observed)
            for name, reviewed in plan['entries'].items():
                if reviewed is None:
                    continue
                destination = reviewed['preparedMode' if prepare else 'mode']
                descriptor = observed[name][0]
                if stat.S_IMODE(os.fstat(descriptor).st_mode) == destination:
                    continue
                verify_intent(plan)
                with ExitStack() as readback:
                    current = self._targets(readback)
                    self._check(plan, current)
                    if _stock_identity(os.fstat(descriptor)) != current[name][1]['identity']:
                        raise StockPermissionError('A stock permission target was replaced')
                    os.fchmod(descriptor, destination)
                    os.fsync(descriptor)
            verify_intent(plan)
            with ExitStack() as readback:
                final = self._targets(readback)
                self._check(plan, final)
                field = 'preparedMode' if prepare else 'mode'
                if any(final[name][1]['mode'] != wanted[field] for name, wanted in plan['entries'].items() if wanted is not None):
                    raise StockPermissionError('The stock permission transition could not be verified')


def fail():
    raise ValueError('Legacy ownership requires an exact independent Root authorization; preserve deployment and recovery custody for review.') from None


def _adopted(host, root, reader=None):
    layout = host.AUTHORITY.LAYOUT
    if not os.path.lexists(layout.namespace(root)):
        return None
    read = getattr(layout, 'read', None)
    if not callable(read):
        fail()
    value = read(root, reader.daemon(), reader.context) if reader is not None else read(root)
    if type(value) is not dict:
        fail()
    return value


def authorization_path(root, host=None, reader=None):
    root = Path(root)
    if (not root.is_absolute() or str(root) != os.path.realpath(root)
            or len(os.fsencode('.' + root.name + '.orbis-legacy-ownership-authorization.json')) > 255):
        fail()
    if host is not None and _adopted(host, root, reader) is not None:
        return host.AUTHORITY.LAYOUT.namespace(root) / 'legacy-ownership-authorization.json'
    return root.parent / ('.' + root.name + '.orbis-legacy-ownership-authorization.json')


def require_lock(host, root, reader):
    if os.geteuid() != OWNER:
        fail()
    fd = host.LOCK_DESCRIPTOR.get()
    layout = host.AUTHORITY.LAYOUT
    if fd is None or getattr(reader, 'lock_fd', None) != fd:
        fail()
    paths = layout.lock_paths(root)
    expected = [layout.legacy_path(root, 'host-lock')]
    if _adopted(host, root, reader) is not None:
        expected.append(layout.namespace(root) / 'host.lock')
    if (paths != expected
            or layout._lock_identity(os.fstat(fd)) != layout._lock_identity(paths[0].lstat())):
        fail()
    host._require_no_capture_restore_fence(root)
    host.CREDENTIAL_FENCE.require_clear(host, root)


def transition_vetoes(host, root, *, fresh_records=()):
    # Absence is a veto check only. The separate positive Root decision is still
    # mandatory, even when this whole cohort is absent.
    layout = host.AUTHORITY.LAYOUT
    authority, pending = B.legacy_journal_paths(layout, root)
    namespace = layout.namespace(root)
    adopted = _adopted(host, root) is not None
    selected = namespace if adopted else root.parent
    if any(path.parent != selected or not re.fullmatch(
            r'\.orbis-fresh-ownership-[a-f0-9]{64}-[a-f0-9]{64}(?:\.[a-z-]+)?\.json', path.name)
            for path in fresh_records): fail()
    birth = (B.receipt_path(root, host), B.pending_path(root, host), B.retired_path(root, host)) if adopted else ()
    if adopted:
        with host.CREDENTIAL_FENCE._directory(namespace, protected=True) as directory:
            names = os.listdir(directory.fd)
            allowed = {path.name for path in (*fresh_records, *birth)}
            if fresh_records: allowed.add('credential-fence.json')
            if len(names) > 512 or any(name.lstrip('.').startswith(
                    ('credential-', 'recovery-', 'main-ownership-', 'controller-handoff',
                     'existing-ownership-', 'bootstrap-', 'storage-migration-',
                     'orbis-fresh-ownership-', 'orbis-main-ownership-')) and name not in allowed for name in names):
                fail()
    return (*(path for path in B.vetoes(host, root) if not (adopted and path == namespace)), *birth, B.receipt_path(root), authority, pending,
              authority.with_name(authority.name + '.completed.sqlite3'),
              authority.with_name(authority.name + '.completed.sqlite3-journal'),
              authority.with_name(authority.name + '.completed.sqlite3-wal'),
              authority.with_name(authority.name + '.completed.sqlite3-shm'),
              root / 'orbis-compose.yml', root / host.STATE_NAME)


def require_no_transition(host, root):
    if any(os.path.lexists(path) for path in transition_vetoes(host, root)):
        fail()
    host.require_no_capture_fence(root)
    if host.saved_state(root) is not None:
        fail()


def _controller(root, reader, *, protected=(), base='4.10.1'):
    if base not in ('4.10.1', '4.12.0'):
        fail()
    rows = reader.containers()
    if type(rows) is not list:
        fail()
    selected = [row for row in rows if type(row) is dict and row.get('name') == 'runtipi']
    if len(selected) != 1 or not K.valid_hash(selected[0].get('id')):
        fail()
    value = reader._object(['container', 'inspect', '--format', '{{json .}}', selected[0]['id']])
    if type(value) is not dict or any(type(value.get(key)) is not dict for key in ('Config', 'HostConfig', 'State')):
        fail()
    config, state = value['Config'], value['State']
    labels = config.get('Labels')
    if (value.get('Id') != selected[0]['id'] or value.get('Name') != '/runtipi'
            or not re.fullmatch(r'sha256:[a-f0-9]{64}', str(value.get('Image', '')))
            or config.get('Image') != f'ghcr.io/runtipi/runtipi:v{base}'
            or type(labels) is not dict or labels.get('com.docker.compose.project') != 'runtipi'
            or labels.get('com.docker.compose.service') != 'runtipi'
            or labels.get('com.docker.compose.project.working_dir') != str(root)
            or value['HostConfig'].get('ContainerIDFile')
            or state.get('Status') != 'running' or state.get('Running') is not True
            or state.get('Paused') is not False or state.get('Restarting') is not False or state.get('Dead') is not False
            or type(state.get('Pid')) is not int or state['Pid'] <= 0
            or type(state.get('Health')) is not dict or state['Health'].get('Status') != 'healthy'
            or type(state.get('StartedAt')) is not str or not 1 <= len(state['StartedAt']) <= 128
            or type(value.get('RestartCount')) is not int or value['RestartCount'] < 0):
        fail()
    mounts = value.get('Mounts')
    if type(mounts) is not list or any(type(row) is not dict for row in mounts):
        fail()
    if protected:
        for mount in mounts:
            source = mount.get('Source')
            if (type(source) is not str or not source.startswith('/')
                    or E.exposes(Path(os.path.realpath(source)), protected)):
                fail()
    for destination, relative in (('/data/.env', '.env'), ('/data/state', 'state'), ('/cache', 'cache')):
        matches = [row for row in mounts if row.get('Destination') == destination]
        if (len(matches) != 1 or matches[0].get('Type') != 'bind'
                or matches[0].get('Source') != str(root / relative) or matches[0].get('RW') is not True):
            fail()
    return {'id': value['Id'], 'imageId': value['Image'],
            'configurationSha256': K.digest(CONTAINER_DEFINITION.normalize({key: value[key] for key in ('Config', 'HostConfig', 'Mounts')})),
            'epochSha256': K.digest({'pid': state['Pid'], 'startedAt': state['StartedAt'], 'restartCount': value['RestartCount']})}


def stock_412(target):
    return target.get('runtipiCompatibility') == '4.12.0'


@contextmanager
def _stock_private_root(host, root):
    # Upstream gives these data files stock modes beneath an installation
    # directory. Only a pinned private ancestor on the same mount prevents
    # local traversal to the weaker entries. Control files still use PinnedFile.
    with host.CREDENTIAL_FENCE._directory(root, protected=True) as directory:
        mount = host.CREDENTIAL_FENCE._mount(directory.fd)
        protected = any(
            info.st_uid == OWNER and not info.st_mode & 0o077
            and host.CREDENTIAL_FENCE._mount(fd) == mount
            for fd in directory.descriptors for info in (os.fstat(fd),)
        )
        if not protected:
            fail()
        yield directory


class _StockDataFile(E.ObservedFile):
    def __init__(self, host, root, directory, path, *, limit):
        self.mount_id = host.CREDENTIAL_FENCE._mount
        self.mount = self.mount_id(directory.fd)
        self.relative = str(path.relative_to(root))
        super().__init__(root, directory.fd, directory.check, path, limit=limit)

    def _directory_mode(self, name, descriptor):
        info = os.fstat(descriptor)
        return info.st_uid == OWNER and (not info.st_mode & 0o022
                                         or name == 'user-config' and stat.S_IMODE(info.st_mode) == 0o777)

    def _file_mode(self, info):
        return info.st_uid == OWNER and (not info.st_mode & 0o022 or _stock_source_mode(self.relative, stat.S_IMODE(info.st_mode)))

    def verify(self):
        super().verify()
        directory_flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC
        file_flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC
        for parent, name, fd, _ in self.directories:
            if self.mount_id(fd) != self.mount:
                fail()
            if parent is not None:
                named = os.open(name, directory_flags, dir_fd=parent)
                try:
                    if self.mount_id(named) != self.mount:
                        fail()
                finally:
                    os.close(named)
        named = os.open(self.name, file_flags, dir_fd=self.directories[-1][2])
        try:
            if self.mount_id(self.file) != self.mount or self.mount_id(named) != self.mount:
                fail()
        finally:
            os.close(named)


def pin_data(host, root, path, resources, *, limit=1024 * 1024, data=None, stock=False):
    name = str(path.relative_to(root))
    compatibility_file = name in FILES and name != 'orbis-host-compose.yml'
    if stock and compatibility_file:
        weak_file = _stock_source_mode(name, stat.S_IMODE(path.lstat().st_mode))
        stock_directory = name == 'user-config/tipi-compose.yml' and stat.S_IMODE(path.parent.lstat().st_mode) == 0o777
        if weak_file or stock_directory:
            directory = (SimpleNamespace(fd=data[0], check=data[2]) if data
                         else resources.enter_context(_stock_private_root(host, root)))
            pin = _StockDataFile(host, root, directory, path, limit=limit)
            resources.callback(pin.close)
            return pin
    pin = E.ObservedFile(root, data[0], data[2], path, limit=limit) if data else C.PinnedFile(path, limit=limit)
    resources.callback(pin.close)
    return pin


def _storage(root, resources, *, data=None, host=None, stock=False):
    result = {}
    for name in ('state', 'cache'):
        path = root / name
        if str(path) != os.path.realpath(path):
            fail()
        stock_state = stock and name == 'state' and stat.S_IMODE(path.lstat().st_mode) == 0o777
        if stock_state and data is None:
            directory = resources.enter_context(_stock_private_root(host, root))
            parent = directory.fd
        else:
            parent = data[0] if data else None
        descriptor = resources.enter_context(_directory(path, parent_fd=parent))
        info = os.fstat(descriptor)
        if stock_state:
            mount = host.CREDENTIAL_FENCE._mount
            if info.st_uid != OWNER or stat.S_IMODE(info.st_mode) != 0o777 or mount(descriptor) != mount(parent):
                fail()
        elif info.st_mode & (0o002 if data else 0o022):
            fail()
        result[name] = list(C.seal(info)[:5])
    if data:
        data[2]()
    return result


@contextmanager
def _directory(path, *, parent_fd=None):
    # Data can belong to Main's service account. Adopted data is opened relative
    # to its observed root; private control custody is pinned separately.
    fd = os.open(path if parent_fd is None else path.name,
                 os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC, dir_fd=parent_fd)
    try:
        before = C.seal(os.fstat(fd))[:5]
        def named():
            return os.stat(path if parent_fd is None else path.name, dir_fd=parent_fd, follow_symlinks=False)
        if C.seal(named())[:5] != before:
            fail()
        yield fd
        if C.seal(os.fstat(fd))[:5] != before or C.seal(named())[:5] != before:
            fail()
    finally:
        os.close(fd)


def review(host, root, reader, manifest):
    """Read under the existing Root installer lock; never publish a policy."""
    root = Path(root)
    require_lock(host, root, reader)
    manifest = copy.deepcopy(host.PLAN.require_installation_protocol(manifest))
    base = manifest['runtipiCompatibility'].removeprefix('v')
    context = reader.context
    if type(context) is not str or not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9_.-]*', context):
        fail()
    identity = B.root_identity(root)
    daemon = reader.daemon()
    if (type(daemon) is not str or not 1 <= len(daemon) <= 256
            or any(ord(char) < 33 or ord(char) > 126 for char in daemon)):
        fail()
    require_no_transition(host, root)
    with ExitStack() as resources:
        adopted = _adopted(host, root, reader)
        data, custody, layout_pin, protected = None, None, None, ()
        if adopted is None:
            resources.enter_context(host.CREDENTIAL_FENCE._directory(root.parent, protected=True))
        else:
            namespace = host.AUTHORITY.LAYOUT.namespace(root)
            directory = resources.enter_context(host.CREDENTIAL_FENCE._directory(namespace, protected=True))
            layout_pin = C.PinnedFile(namespace / 'layout.json', limit=65536, private=True)
            resources.callback(layout_pin.close)
            if C.json_body(layout_pin.body) != adopted:
                fail()
            custody = {'kind': 'adopted', 'receipt': {'path': str(layout_pin.path),
                'sha256': hashlib.sha256(layout_pin.body).hexdigest(), 'identity': list(layout_pin.identity)},
                'namespaceIdentity': list(C.seal(os.fstat(directory.fd))[:5])}
            data = resources.enter_context(E.data_root(SimpleNamespace(HOST=host, root=root)))
            protected = (namespace,)
        controller = _controller(root, reader, protected=protected, base=base)
        stock = stock_412(manifest)
        storage = _storage(root, resources, data=data, host=host, stock=stock)
        modes = StockData(data[0], data[2], host.CREDENTIAL_FENCE._mount) if stock and data else None
        permission_plan = modes.review() if modes is not None else None
        pins, files, identities = [], {}, {}
        for name in FILES:
            path = root / name
            if name in OPTIONAL_FILES and not os.path.lexists(path):
                files[name] = None
                identities[name] = None
                continue
            pin = pin_data(host, root, path, resources, data=data, stock=stock)
            pins.append(pin)
            files[name] = hashlib.sha256(pin.body).hexdigest()
            identities[name] = list(pin.identity)
            if name == 'VERSION':
                observed = pin.body.strip()
                if base == '4.12.0':
                    observed = observed.removeprefix(b'v')
                if observed != base.encode():
                    fail()
        configured = host.PLAN.plan(root, manifest)
        if configured.get('configuredImage') != f'ghcr.io/runtipi/runtipi:v{base}':
            fail()
        value = {'schema': SCHEMA, 'policy': POLICY, 'root': str(root), 'context': context,
                 'rootIdentity': identity, 'daemonSha256': hashlib.sha256(daemon.encode()).hexdigest(),
                 'installationId': K.digest({'root': str(root), 'context': context, 'daemon': daemon, 'rootIdentity': identity}),
                 'controller': controller, 'files': files, 'fileIdentities': identities, 'storage': storage,
                 'target': {**{key: manifest[key] for key in ('tag', 'commit', 'digest')}, 'manifestSha256': K.digest(manifest)}}
        if custody is not None:
            value.update(custody=custody, dataAncestry=data[1])
        if permission_plan is not None and any(item and item['mode'] != item['preparedMode']
                                               for item in permission_plan['entries'].values()):
            value['stockPermissionPlan'] = permission_plan
        require_lock(host, root, reader)
        require_no_transition(host, root)
        if (reader.context != context or reader.daemon() != daemon or B.root_identity(root) != identity
                or _controller(root, reader, protected=protected, base=base) != controller
                or _adopted(host, root, reader) != adopted
                or modes is not None and modes.review() != permission_plan
                or any(files[name] is None and os.path.lexists(root / name) for name in FILES)):
            fail()
        for pin in pins:
            pin.verify()
        if layout_pin is not None:
            layout_pin.verify()
            data[2]()
        return value


class LegacyAuthorization:
    """Live Root decision witness, not a replacement or Main write grant."""
    def __init__(self, key, host, root, reader, manifest, plan, pin):
        if key is not _KEY:
            fail()
        self.host, self.root, self.reader = host, root, reader
        self._manifest, self._plan, self.pin = K.canonical(manifest), K.canonical(plan), pin
        self._lock = host.LOCK_DESCRIPTOR.get()
        self.pid, self.thread, self.live = os.getpid(), threading.get_ident(), True
        self._body = bytes(pin.body)

    @property
    def plan(self):
        return K.decoded(self._plan)

    def verify(self):
        if (not self.live or self.pid != os.getpid() or self.thread != threading.get_ident()
                or self.host.LOCK_DESCRIPTOR.get() != self._lock):
            fail()
        require_lock(self.host, self.root, self.reader)
        self.pin.verify()
        if (self.pin.body != self._body
                or K.canonical(review(self.host, self.root, self.reader, K.decoded(self._manifest))) != self._plan):
            fail()
        return {'schema': AUTHORIZATION, 'planSha256': hashlib.sha256(self._plan).hexdigest(),
                'authorizationSha256': hashlib.sha256(self._body).hexdigest(),
                'installationId': self.plan['installationId']}


@contextmanager
def authorized(host, root, reader, manifest):
    root, witness = Path(root), None
    plan = review(host, root, reader, manifest)
    pin = C.PinnedFile(authorization_path(root, host, reader), limit=LIMIT, private=True)
    try:
        value = C.json_body(pin.body)
        if (set(value) != {'schema', 'policy', 'planSha256', 'approvalId'}
                or value['schema'] != AUTHORIZATION or value['policy'] != POLICY
                or value['planSha256'] != K.digest(plan) or not K.valid_hash(value['approvalId'])
                or pin.body != K.canonical(value) + b'\n'):
            fail()
        witness = LegacyAuthorization(_KEY, host, root, reader, manifest, plan, pin)
        witness.verify()
        yield witness
        witness.verify()
    finally:
        if witness is not None:
            witness.live = False
        pin.close()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('action', choices=('review',))
    parser.add_argument('root', type=Path)
    parser.add_argument('--docker-context', required=True)
    parser.add_argument('--manifest', type=Path, required=True)
    args = parser.parse_args()
    try:
        if os.sys.platform != 'linux' or os.geteuid() != OWNER:
            fail()
        replacement = load('orbis-install-replace.py', 'orbis_legacy_review_replacement')
        root = args.root.expanduser().resolve(strict=True)
        manifest = json.loads(args.manifest.read_bytes())
        replacement.UPDATE.verify_release(replacement.HOST.PLAN.require_installation_protocol(manifest))
        reader = replacement.APPS.Docker(args.docker_context)
        with replacement.HOST.host_lock(root) as descriptor:
            reader.lock_fd = descriptor
            plan = review(replacement.HOST, root, reader, manifest)
        print(json.dumps({'plan': plan, 'planSha256': K.digest(plan)}, indent=2))
        return 0
    except (OSError, ValueError, RuntimeError, KeyError, TypeError, subprocess.TimeoutExpired):
        print('Legacy ownership review could not establish bound Root custody; existing data was preserved.', file=os.sys.stderr)
        return 1


if __name__ == '__main__':
    raise SystemExit(main())
