#!/usr/bin/env python3
"""Operate an already adopted Orbis CLI-v4 installation through pinned Compose.

Enrollment records a healthy, manually rehearsed Orbis installation. This is
not a first-install or update command: it cannot switch a stock Runtipi core to
Orbis, migrate a database, or take a backup.
"""

import argparse
import fcntl
import hashlib
import importlib.util
import json
import os
import re
import subprocess
import sys
import tempfile
import time
from contextlib import ExitStack, contextmanager
from contextvars import ContextVar
from pathlib import Path
from types import SimpleNamespace


def load_script(name: str, module_name: str):
    spec = importlib.util.spec_from_file_location(module_name, Path(__file__).with_name(name))
    assert spec and spec.loader
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


STAGE = load_script("orbis-stage-release.py", "orbis_stage_release")
AUTHORITY = load_script("orbis-host-retained-authority.py", "orbis_authority_for_host")
PLAN = STAGE.PLAN
IDENTITY = AUTHORITY.IDENTITY
CREDENTIAL_FENCE = load_script("orbis-host-credential-fence.py", "orbis_credential_fence_for_host")
STATE_NAME = ".orbis-host-state.json"
LOCK_DESCRIPTOR = ContextVar("orbis_host_lock_descriptor", default=None)
RESTORE_TRANSACTION = ContextVar("orbis_host_retained_restore_transaction", default=None)
CORE_LIVE_TRANSACTION = ContextVar("orbis_host_core_live_restore_transaction", default=None)
CAPTURE_READ_DEADLINE = ContextVar("orbis_host_capture_read_deadline", default=None)
CONTROLLER_HANDOFF_OWNER = ContextVar("orbis_controller_handoff_owner", default=None)
CORE_CAPTURE_OWNER = ContextVar("orbis_core_capture_owner", default=None)
CORE_SERVICES = ("runtipi-db", "runtipi-queue", "runtipi", "runtipi-reverse-proxy")
CONTAINER_ID = re.compile(r"[a-f0-9]{64}\Z")
# Outlasts the longest background Docker repair, which can hold the lock for 115 seconds.
UPDATE_LOCK_WAIT = 120


def capture_fence_path(root: Path) -> Path:
    return AUTHORITY.LAYOUT.selected_path(root, 'capture-fence')


def host_lock_path(root: Path) -> Path:
    return AUTHORITY.LAYOUT.selected_path(root, 'host-lock')


def restore_selector_path(root: Path) -> Path:
    return AUTHORITY.LAYOUT.selected_path(root, 'restore-selector')


def core_capture_owner(root: Path):
    proof = CORE_CAPTURE_OWNER.get()
    if proof is None:
        return None
    if not isinstance(proof, tuple) or len(proof) != 3 or not isinstance(proof[0], bytes):
        raise ValueError('Protected core capture ownership could not be verified')
    path = capture_fence_path(root)
    with AUTHORITY.protected_directory(path.parent, private=False) as directory:
        parent = os.fstat(directory)
        parent_identity = tuple(getattr(parent, key) for key in ('st_dev', 'st_ino', 'st_uid', 'st_gid', 'st_mode'))
        with AUTHORITY.protected_file(directory, path.name, 8192) as body:
            info = os.stat(path.name, dir_fd=directory, follow_symlinks=False)
            value = IDENTITY.PUBLICATION.metadata(body, byte_limit=8192)
            if (body != proof[0] or AUTHORITY.seal(info) != proof[1] or parent_identity != proof[2]
                    or not isinstance(value, dict)
                    or set(value) != {'schema', 'id', 'root', 'context', 'nonce', 'sourceSha256'}
                    or value.get('schema') != 'orbis.core-capture-lease.v1' or value.get('root') != str(root)
                    or not isinstance(value.get('id'), str)
                    or not re.fullmatch(r'[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}', value['id'])
                    or not isinstance(value.get('context'), str) or not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9_.-]*', value['context'])
                    or any(not isinstance(value.get(key), str) or not re.fullmatch(r'[a-f0-9]{64}', value[key])
                           for key in ('nonce', 'sourceSha256'))):
                raise ValueError('Protected core capture ownership could not be verified')
    return value


def controller_handoff_path(root: Path) -> Path:
    return AUTHORITY.LAYOUT.namespace(root) / "controller-recovery-handoff"


@contextmanager
def controller_handoff_owner(root: Path, identifier: str):
    if (not isinstance(identifier, str)
            or not re.fullmatch(r"[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}", identifier)):
        raise ValueError("Controller recovery handoff identity is invalid")
    token = CONTROLLER_HANDOFF_OWNER.set((root, identifier))
    try:
        yield
    finally:
        CONTROLLER_HANDOFF_OWNER.reset(token)


def require_controller_handoff_clear(root: Path) -> None:
    path = controller_handoff_path(root)
    try:
        path.lstat()
    except FileNotFoundError:
        return
    owner = CONTROLLER_HANDOFF_OWNER.get()
    if owner is not None and owner[0] == root:
        with CREDENTIAL_FENCE._directory(path.parent, protected=True) as directory:
            with AUTHORITY.protected_file(directory.fd, path.name, 64) as body:
                if body == (owner[1] + "\n").encode("ascii"):
                    return
    raise ValueError("A controller recovery handoff requires completion or Host review")


def _require_no_capture_restore_fence(root: Path) -> None:
    require_controller_handoff_clear(root)
    restore = restore_selector_path(root)
    if restore.exists() or restore.is_symlink():
        with AUTHORITY.protected_directory(restore.parent, private=False) as directory:
            with AUTHORITY.protected_file(directory, restore.name, 4096) as body:
                value = IDENTITY.PUBLICATION.metadata(body, byte_limit=4096)
        if (set(value) != {"schema", "id", "root", "context"}
                or not isinstance(value.get("id"), str) or not re.fullmatch(r"[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}", value["id"])
                or not isinstance(value.get("context"), str) or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.-]*", value["context"])
                or value.get("root") != str(root)
                or not ((value.get("schema") == "orbis.retained-restore-transaction.v1" and RESTORE_TRANSACTION.get() == value.get("id"))
                        or (value.get("schema") == "orbis.core-live-restoration-job.v1" and CORE_LIVE_TRANSACTION.get() == value.get("id")))):
            raise ValueError("a protected retained restore requires completion or recovery")
    path = capture_fence_path(root)
    if path.exists() or path.is_symlink():
        if core_capture_owner(root) is None:
            raise ValueError("a protected controller capture requires completion or explicit reconciliation")
    elif CORE_CAPTURE_OWNER.get() is not None:
        raise ValueError('Protected core capture ownership could not be verified')


def require_no_capture_fence(root: Path) -> None:
    _require_no_capture_restore_fence(root)
    CREDENTIAL_FENCE.require_clear(_host_module(), root)


def _host_module():
    # Script loaders intentionally do not all register modules in sys.modules.
    from types import SimpleNamespace
    return SimpleNamespace(**globals())


def credential_fence_lock(root: Path, context: str):
    """Root broker only; ordinary lifecycle code always uses host_lock."""
    return CREDENTIAL_FENCE.locked(_host_module(), root, context)


@contextmanager
def _host_locks(root: Path, inherited):
    require_no_capture_fence(root)
    try:
        descriptors = (AUTHORITY.LAYOUT.open_locks(root) if inherited is None else
                       AUTHORITY.LAYOUT.borrow_locks(root, inherited))
    except BlockingIOError as error:
        raise ValueError("another Orbis host operation is in progress") from error
    descriptor = descriptors[0]
    try:
        require_no_capture_fence(root)
        token = LOCK_DESCRIPTOR.set(descriptor)
        try:
            yield tuple(descriptors)
            AUTHORITY.LAYOUT.verify_locks(root, tuple(descriptors))
        finally:
            LOCK_DESCRIPTOR.reset(token)
    finally:
        for item in reversed(descriptors):
            os.close(item)


@contextmanager
def host_lock(root: Path, *, inherited=None):
    with _host_locks(root, inherited) as descriptors:
        yield descriptors[0]


@contextmanager
def host_lock_lease(root: Path):
    """Retain both legacy and selected locks across component replacements.

    An accepted update waits for routine background checks instead of failing.
    """
    deadline = time.monotonic() + UPDATE_LOCK_WAIT
    with ExitStack() as resources:
        while True:
            try:
                descriptors = resources.enter_context(_host_locks(root, None))
                break
            except ValueError as error:
                if not isinstance(error.__cause__, BlockingIOError) or time.monotonic() >= deadline:
                    raise
            time.sleep(0.05)
        yield descriptors


def run(command: list[str], cwd: Path) -> subprocess.CompletedProcess[str]:
    descriptor = LOCK_DESCRIPTOR.get()
    options = {"pass_fds": (descriptor,)} if descriptor is not None else {}
    deadline = CAPTURE_READ_DEADLINE.get()
    if deadline is not None:
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise ValueError("controller configuration capture timed out")
        options["timeout"] = remaining
    return subprocess.run(command, cwd=cwd, text=True, capture_output=True, check=False, **options)


def docker(context: str, arguments: list[str], cwd: Path) -> subprocess.CompletedProcess[str]:
    return run(["docker", "--context", context, *arguments], cwd)


def compose_args(root: Path) -> list[str]:
    files = [root / "docker-compose.yml", root / "user-config" / "tipi-compose.yml", root / "orbis-host-compose.yml", root / "orbis-compose.yml"]
    arguments = ["compose", "--project-name", "runtipi", "--env-file", str(root / ".env")]
    for file in files:
        if file.is_file():
            arguments.extend(("-f", str(file)))
    return arguments


def file_digest(path: Path) -> str | None:
    if path.is_symlink():
        raise ValueError(f"{path.name} must be a regular file")
    if not path.exists():
        return None
    if not path.is_file():
        raise ValueError(f"{path.name} must be a regular file")
    return hashlib.sha256(path.read_bytes()).hexdigest()


def enrollment_bytes(root: Path) -> bytes:
    path = root / STATE_NAME
    if path.is_symlink() or not path.is_file() or path.stat().st_size > 16384:
        raise ValueError("Orbis host state is unavailable")
    return path.read_bytes()


def retained_state(root: Path) -> bool:
    state = saved_state(root)
    return bool(state and state.get("schema") == IDENTITY.RETAINED_SCHEMA)


def retained_observation(root: Path, context: str, descriptor: dict) -> dict:
    creation = descriptor["creationReference"]
    core = current_core(root, context)
    if core.get("image") != creation:
        raise ValueError("retained container creation identity changed")
    container_image = docker(context, ["inspect", "--format", "{{json .Image}}", "runtipi"], root)
    if (container_image.returncode or len(container_image.stdout) > 1024
            or json.loads(container_image.stdout) != creation):
        raise ValueError("retained container uses another image identity")
    result = docker(context, ["image", "inspect", "--format", "{{json .}}", creation], root)
    if result.returncode or len(result.stdout) > IDENTITY.PUBLICATION.METADATA_BYTES:
        raise ValueError("retained image observation is unavailable")
    local = IDENTITY.PUBLICATION.metadata(result.stdout.encode())
    platform = {"os": local.get("Os"), "architecture": local.get("Architecture")}
    if local.get("Variant"):
        platform["variant"] = local["Variant"]
    if local.get("Id") != creation:
        raise ValueError("retained image creation identity changed")
    # An exact content-addressed manifest (OCI) or config (Docker) identity
    # binds its proof's config; Docker's transformed Config JSON is not hashed.
    return {"creationReference": core["image"], "imageId": local["Id"], "configDigest": descriptor["configDigest"],
            "platform": platform, "rootfsDiffIds": (local.get("RootFS") or {}).get("Layers")}


def retained_descriptor(root: Path, context: str, manifest=None):
    body = enrollment_bytes(root)
    with AUTHORITY.current(root, context, body) as (descriptor, authority, proof):
        if manifest is not None and descriptor["publication"] != IDENTITY.PUBLICATION.release_identity(manifest):
            raise ValueError("retained publication changed")
        with AUTHORITY.installation_files(root, descriptor["files"]) as hashes:
            if hashes != descriptor["files"]:
                raise ValueError("retained installation configuration changed")
    if enrollment_bytes(root) != body:
        raise ValueError("retained enrollment changed")
    return descriptor


def resolve_current_identity(root: Path, context: str, manifest=None):
    body = enrollment_bytes(root)
    saved = IDENTITY.PUBLICATION.metadata(body)
    if saved.get("schema") != IDENTITY.RETAINED_SCHEMA:
        raise ValueError("retained identity requires protected authority")
    with AUTHORITY.current(root, context, body) as (descriptor, authority, proof):
        publication = descriptor["publication"]
        if manifest is not None and publication != IDENTITY.PUBLICATION.release_identity(manifest):
            raise ValueError("retained publication changed")
        with AUTHORITY.installation_files(root, descriptor["files"]) as current_files:
            resolved = IDENTITY.resolve_host_identity(body, root=str(root), context=context, current_files=current_files,
                                                      expected_release=publication, observation=retained_observation(root, context, descriptor),
                                                      retained_authority=authority, proof=proof)
    if enrollment_bytes(root) != body:
        raise ValueError("retained enrollment changed")
    return resolved


def controller_reference(root: Path, manifest: dict, context: str) -> str:
    if retained_state(root):
        return retained_descriptor(root, context, manifest)["creationReference"]
    return f"{PLAN.IMAGE}@{manifest['digest']}"


def installation_fingerprint(root: Path, manifest: dict[str, str], context: str) -> dict[str, object]:
    if retained_state(root):
        return retained_descriptor(root, context, manifest)
    return published_installation_fingerprint(root, manifest, context)


def published_installation_fingerprint(root: Path, manifest: dict[str, str], context: str) -> dict[str, object]:
    override = root / "orbis-compose.yml"
    if override.is_symlink() or not override.is_file() or override.read_text(encoding="utf-8") != STAGE.staged_content(manifest):
        raise ValueError("the generated Orbis override does not match the reviewed manifest")
    PLAN.plan(root, manifest)
    paths = ["docker-compose.yml", ".env", "user-config/tipi-compose.yml", "orbis-compose.yml"]
    if (root / "orbis-host-compose.yml").exists() or (root / "orbis-host-compose.yml").is_symlink():
        paths.append("orbis-host-compose.yml")
    return {
        "schema": "orbis.host.v1",
        "root": str(root),
        "dockerContext": context,
        "tag": manifest["tag"],
        "digest": manifest["digest"],
        "files": {name: file_digest(root / name) for name in paths},
    }


def current_core(root: Path, context: str) -> dict[str, object]:
    # One observation keeps identity, health and image on the same container.
    # Avoid fetching Config.Env (credentials) or the health check output.
    template = '[{{json .Config.Image}},{{json .Config.Labels}},{{json .State.Status}},{{if .State.Health}}{{json .State.Health.Status}}{{else}}"none"{{end}}]'
    probe = docker(context, ["inspect", "--format", template, "runtipi"], root)
    if probe.returncode:
        return {"state": "absent"}
    try:
        fields = json.loads(probe.stdout)
        if not isinstance(fields, list) or len(fields) != 4:
            raise ValueError
        image, labels, state, health = fields
        if not isinstance(labels, dict) or not all(isinstance(item, str) for item in (image, state, health)):
            raise ValueError
    except ValueError as error:
        raise RuntimeError("Docker returned invalid container metadata") from error
    if labels.get("com.docker.compose.project") != "runtipi":
        raise ValueError("the runtipi container belongs to another Compose project")
    working_dir = labels.get("com.docker.compose.project.working_dir")
    if not working_dir or Path(working_dir).resolve(strict=False) != root:
        raise ValueError("the runtipi container belongs to another installation root")
    return {"state": state, "health": health, "image": image}


def saved_state(root: Path) -> dict[str, object] | None:
    path = root / STATE_NAME
    if path.is_symlink():
        raise ValueError("Orbis host state is a symlink")
    if not path.exists():
        return None
    if not path.is_file():
        raise ValueError("Orbis host state is not a regular file")
    try:
        state = json.loads(path.read_text(encoding="utf-8"))
    except json.JSONDecodeError as error:
        raise ValueError("Orbis host state is invalid JSON") from error
    if not isinstance(state, dict) or state.get("schema") not in {"orbis.host.v1", IDENTITY.RETAINED_SCHEMA}:
        raise ValueError("Orbis host state has an unsupported schema")
    return state


def write_state(root: Path, state: dict[str, object]) -> None:
    descriptor, name = tempfile.mkstemp(prefix=".orbis-host-", dir=root)
    temporary = Path(name)
    try:
        os.fchmod(descriptor, 0o600)
        with os.fdopen(descriptor, "w", encoding="utf-8") as stream:
            json.dump(state, stream, indent=2)
            stream.write("\n")
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temporary, root / STATE_NAME)
        directory = os.open(root, os.O_RDONLY)
        try:
            os.fsync(directory)
        finally:
            os.close(directory)
    finally:
        temporary.unlink(missing_ok=True)


def require_current_state(root: Path, expected: dict[str, object]) -> None:
    previous = saved_state(root)
    if previous is None:
        raise ValueError("this installation is not enrolled; verify a healthy manual Orbis cutover first")
    if previous != expected:
        raise ValueError("release, Docker context, or installation files changed since enrollment")


def require_confirmation(root: Path, supplied: str | None) -> None:
    if supplied != str(root):
        raise ValueError(f"mutating commands require --confirm-root {root}")


def _lifecycle_read(root, context, arguments):
    result = docker(context, arguments, root)
    if result.returncode or type(result.stdout) is not str or len(result.stdout) > 2 * 1024 * 1024:
        raise ValueError("could not verify Orbis service membership")
    return result.stdout


def _core_service_members(root, context):
    identifiers = _lifecycle_read(root, context, ['container', 'ls', '--all', '--no-trunc', '--format', '{{.ID}}',
        '--filter', 'label=com.docker.compose.project=runtipi']).splitlines()
    if len(identifiers) > 64 or len(set(identifiers)) != len(identifiers) or any(not CONTAINER_ID.fullmatch(item) for item in identifiers):
        raise ValueError("could not verify Orbis service membership")
    members = {name: [] for name in CORE_SERVICES}
    if not identifiers:
        return members
    rows = [json.loads(line) for line in _lifecycle_read(root, context,
            ['container', 'inspect', '--format', '{{json .}}', *identifiers]).splitlines()]
    if [row.get('Id') for row in rows] != identifiers:
        raise ValueError("Orbis service membership changed")
    for row in rows:
        labels = row['Config']['Labels']
        name = labels.get('com.docker.compose.service')
        if name not in members or str(labels.get('com.docker.compose.oneoff')).lower() == 'true':
            continue
        if (labels.get('com.docker.compose.project') != 'runtipi' or not labels.get('com.docker.compose.config-hash')
                or not isinstance(row.get('Name'), str) or not row['Name'].startswith('/')):
            raise ValueError("could not verify Orbis service membership")
        members[name].append(row)
    return members


def _ambiguous_core_compose(members, services=CORE_SERVICES):
    return any(len(members[name]) > 1 or any(raw['Name'] != '/' + name for raw in members[name]) for name in services)


def require_unambiguous_core_compose(root, context, services=CORE_SERVICES):
    """Refuse generic Compose convergence before it can select retained identities."""
    if _ambiguous_core_compose(_core_service_members(root, context), services):
        raise ValueError("Orbis Compose service membership is ambiguous; existing containers were preserved")


def _protected_lifecycle(root, manifest, context, image, action, members):
    """Start or stop the existing canonical containers without Compose reconciliation."""
    def refuse():
        raise ValueError("could not verify exact Orbis service lifecycle; retained containers were preserved")

    if LOCK_DESCRIPTOR.get() is None:
        refuse()
    origin = load_script('orbis-host-recovery-admission.py', 'orbis_origin_for_host_lifecycle')
    service = SimpleNamespace(root=root, context=context, HOST=_host_module())
    settings = json.loads(_lifecycle_read(root, context, compose_args(root) + ['config', '--format', 'json']))['services']
    db, queue, main, proxy = CORE_SERVICES
    active_services = (db, queue, main, proxy) if (queue in settings or members.get(queue)) else (db, main, proxy)
    supported = {db: set(), main: {db, queue} if queue in active_services else {db}, proxy: {main}}
    if queue in active_services:
        supported[queue] = set()
    healthy_services = {main}
    for name, allowed in supported.items():
        config = settings.get(name, {})
        dependencies = config.get('depends_on', {})
        if (config.get('container_name') != name or not isinstance(config.get('image'), str)
                or any(config.get(field) for field in ('provider', 'pre_stop', 'post_start'))
                or not isinstance(dependencies, dict) or not set(dependencies) <= allowed
                or any(item.get('condition') not in ('service_started', 'service_healthy')
                       or item.get('required', True) is not True or item.get('restart', False) is not False
                       for item in dependencies.values())):
            refuse()
        healthy_services.update(dependency for dependency, item in dependencies.items() if item['condition'] == 'service_healthy')
    if settings[main]['image'] != image:
        refuse()

    def select(rows):
        canonical, prior = {}, []
        for name in active_services:
            containers = rows.get(name, [])
            matching = [row for row in containers if row['Name'] == '/' + name]
            if len(matching) != 1 or name != main and len(containers) != 1:
                refuse()
            raw = matching[0]
            if (raw['Config']['Image'] != settings[name]['image']
                    or raw['Config']['Labels'].get('com.docker.compose.project.working_dir') != str(root)
                    or not re.fullmatch(r'sha256:[a-f0-9]{64}', raw['Image'])):
                refuse()
            state = raw['State']
            running = state['Status'] == 'running'
            if (state['Status'] not in ('running', 'exited', 'created') or state['Running'] is not running
                    or type(state['Pid']) is not int or not (state['Pid'] > 0 if running else state['Pid'] == 0)
                    or any(state.get(key) is not False for key in ('Paused', 'Restarting', 'Dead'))):
                refuse()
            canonical[name] = raw
            if name == main:
                prior = sorted(row['Id'] for row in containers if row['Id'] != raw['Id'])
        return canonical, prior

    canonical, prior = select(members)
    for name, raw in canonical.items():
        image_id = json.loads(_lifecycle_read(root, context, ['image', 'inspect', '--format', '{{json .Id}}', settings[name]['image']]))
        if image_id != raw['Image']:
            refuse()
    daemon = json.loads(_lifecycle_read(root, context, ['info', '--format', '{{json .ID}}']))
    if not prior or not isinstance(daemon, str) or not re.fullmatch(r'[!-~]{1,256}', daemon):
        refuse()
    reader = origin.OriginAppStorageRetention(service, {'raw': canonical[main], 'controller': {'id': canonical[main]['Id']},
                                                       'daemonSha256': hashlib.sha256(daemon.encode()).hexdigest()})
    retained = reader.snapshot()
    if [row['id'] for row in retained] != prior:
        refuse()
    identities = {name: (raw['Id'], raw['Image'], origin._origin_definition(raw)) for name, raw in canonical.items()}

    def current(name):
        rows, old = select(_core_service_members(root, context))
        if (old != prior or reader.snapshot() != retained
                or {service_name: (raw['Id'], raw['Image'], origin._origin_definition(raw))
                    for service_name, raw in rows.items()} != identities):
            refuse()
        require_current_state(root, installation_fingerprint(root, manifest, context))
        return rows[name]['State']

    def wait_running(name, *, healthy):
        deadline = time.monotonic() + 210
        while time.monotonic() < deadline:
            # Poll only the exact ID during startup, then requalify the global witness.
            state = json.loads(_lifecycle_read(root, context, ['container', 'inspect', '--format', '{{json .State}}', identities[name][0]]))
            health = (state.get('Health') or {}).get('Status')
            if state.get('Status') == 'running' and (health == 'healthy' or health is None and not healthy):
                settled = current(name)
                settled_health = (settled.get('Health') or {}).get('Status')
                if settled.get('Status') == 'running' and (settled_health == 'healthy' or settled_health is None and not healthy):
                    return
            if state.get('Status') in ('dead', 'exited', 'removing') or health == 'unhealthy':
                break
            time.sleep(1)
        raise RuntimeError(f"Orbis service {name} did not reach its expected state")

    if action == 'start':
        for name in CORE_SERVICES:
            if current(name)['Status'] != 'running' and docker(context, ['start', identities[name][0]], root).returncode:
                raise RuntimeError(f"could not start the reviewed Orbis service {name}")
            wait_running(name, healthy=name in healthy_services)
    else:
        for name in (proxy, main):
            if current(name)['Status'] == 'running' and docker(context, ['stop', identities[name][0]], root).returncode:
                raise RuntimeError(f"could not stop the reviewed Orbis service {name}")
            if current(name)['Status'] not in ('created', 'exited'):
                refuse()


def execute(root: Path, manifest: dict[str, str], context: str, action: str, confirmation: str | None) -> dict[str, object]:
    if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.-]*", context):
        raise ValueError("Docker context name is invalid")
    expected = installation_fingerprint(root, manifest, context)
    if docker(context, ["info", "--format", "{{.ID}}"], root).returncode:
        raise RuntimeError("the selected Docker context is unavailable")
    core = current_core(root, context)
    image = controller_reference(root, manifest, context)
    if action == "status":
        if retained_state(root):
            resolve_current_identity(root, context, manifest)
        return {
            "root": str(root),
            "dockerContext": context,
            "releaseTag": manifest["tag"],
            "enrolled": saved_state(root) == expected,
            "core": core,
            "expectedImage": image,
            "imageMatches": core.get("image") == image,
        }

    require_confirmation(root, confirmation)
    if action == "enroll":
        if retained_state(root):
            raise ValueError("retained enrollment requires the independent root review transaction")
        if core.get("image") != image or core.get("state") != "running" or core.get("health") != "healthy":
            raise ValueError("enrollment requires the reviewed Orbis image to be running and healthy")
        write_state(root, expected)
        return {"result": "enrolled", "root": str(root), "releaseTag": manifest["tag"]}

    require_current_state(root, expected)
    members = _core_service_members(root, context) if action in ('start', 'stop') else None
    protected = members is not None and _ambiguous_core_compose(members)
    if action == "stop":
        if retained_state(root):
            resolve_current_identity(root, context, manifest)
        if core.get("image") != image:
            raise ValueError("refusing to stop a core container with an unexpected image")
        if protected:
            _protected_lifecycle(root, manifest, context, image, action, members)
        else:
            command = compose_args(root) + ["stop", "runtipi-reverse-proxy", "runtipi"]
            if docker(context, command, root).returncode:
                raise RuntimeError("Docker Compose could not stop the Orbis core; inspect it locally")
        controller_reference(root, manifest, context)
        after = current_core(root, context)
        if after.get("state") not in {"exited", "created"}:
            raise RuntimeError("Orbis core did not stop; inspect it locally")
        return {"result": "stopped", "root": str(root)}
    if action == "start":
        if protected:
            _protected_lifecycle(root, manifest, context, image, action, members)
        else:
            command = compose_args(root) + ["up", "--detach", "--no-build", "--wait", "--pull", "never", "runtipi", "runtipi-reverse-proxy"]
            if docker(context, command, root).returncode:
                raise RuntimeError("Docker Compose could not start the Orbis core; inspect it locally")
        controller_reference(root, manifest, context)
        after = current_core(root, context)
        if retained_state(root):
            resolve_current_identity(root, context, manifest)
        if after.get("image") != image or after.get("state") != "running" or after.get("health") != "healthy":
            raise RuntimeError("Orbis did not reach the reviewed image and healthy state")
        return {"result": "healthy", "root": str(root), "releaseTag": manifest["tag"], "image": image}
    raise ValueError("unsupported host action")


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=("status", "enroll", "start", "stop"))
    parser.add_argument("root", type=Path, help="Runtipi CLI v4.10.1 installation root")
    parser.add_argument("manifest", type=Path, help="reviewed release-manifest.json")
    parser.add_argument("--docker-context", required=True, help="explicit Docker context name")
    parser.add_argument("--confirm-root", help="exact resolved installation root for a mutating action")
    args = parser.parse_args()
    try:
        root = args.root.expanduser().resolve(strict=True)
        if not root.is_dir():
            raise ValueError("installation root must be a directory")
        manifest = PLAN.validate_manifest(json.loads(args.manifest.read_text(encoding="utf-8")))
        if args.action == "status":
            result = execute(root, manifest, args.docker_context, args.action, args.confirm_root)
        else:
            with host_lock(root):
                result = execute(root, manifest, args.docker_context, args.action, args.confirm_root)
        print(json.dumps(result, indent=2))
        return 0
    except (OSError, ValueError, RuntimeError, json.JSONDecodeError) as error:
        print(f"Orbis host command failed: {error}", file=sys.stderr)
        return 2
    except (AttributeError, KeyError, TypeError):
        print("Orbis host command failed: service metadata could not be verified", file=sys.stderr)
        return 2


if __name__ == "__main__":
    sys.exit(main())
