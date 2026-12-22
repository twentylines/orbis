#!/usr/bin/env python3
"""Expose bounded host readings, reviewed updates, and explicit restarts over a Unix socket.

Run this service outside the Orbis container. Socket file permissions are the
transport boundary; the web API must separately authenticate its user.
"""

import argparse
import base64
import ctypes
import gc
import hashlib
import http.client
import http.server
import importlib.util
import ipaddress
import json
import io
import secrets
import os
import re
import select
import socket
import socketserver
import stat
import struct
import subprocess
import sys
import tempfile
import threading
from types import SimpleNamespace
import time
import uuid
from contextlib import contextmanager, ExitStack
from pathlib import Path
from functools import cache
from typing import Callable
from urllib.parse import parse_qs, urlsplit


_SCRIPT_CACHE = {}
_SCRIPT_LOCK = threading.Lock()
try:
    _LIBC = ctypes.CDLL('libc.so.6')
    _MALLOC_TRIM = _LIBC.malloc_trim
    _MALLOC_TRIM.argtypes = [ctypes.c_size_t]
    _MALLOC_TRIM.restype = ctypes.c_int
except (OSError, AttributeError):
    _MALLOC_TRIM = None


def _trim_heap():
    gc.collect()
    if _MALLOC_TRIM is not None:
        try:
            _MALLOC_TRIM(0)
        except OSError:
            pass


def load_script(name: str, module_name: str):
    target = Path(__file__).with_name(name)
    key = (str(target), module_name)
    cached = _SCRIPT_CACHE.get(key)
    if cached is not None:
        return cached
    with _SCRIPT_LOCK:
        cached = _SCRIPT_CACHE.get(key)
        if cached is not None:
            return cached
        spec = importlib.util.spec_from_file_location(module_name, target)
        assert spec and spec.loader
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        _SCRIPT_CACHE[key] = module
        return module


@cache
def component_runner():
    return load_script('orbis-host-upgrade-runner.py', 'orbis_component_progress_for_service')


@cache
def component_launcher():
    return load_script('orbis-host-upgrade-launcher.py', 'orbis_component_progress_namespace')


UPDATE = load_script("orbis-host-update.py", "orbis_update_for_service")
PACKAGES = load_script("orbis-host-packages.py", "orbis_packages_for_service")
TELEMETRY = load_script("orbis-host-telemetry.py", "orbis_telemetry_for_service").HostTelemetry()
PROCESSES = load_script("orbis-host-processes.py", "orbis_processes_for_service").HostProcesses()
SENSORS = load_script("orbis-host-sensors.py", "orbis_sensors_for_service").HostSensors()
DRIVES = load_script("orbis-host-drives.py", "orbis_drives_for_service")
DISCOVERY = load_script("orbis-host-discovery.py", "orbis_discovery_for_service")
HOST = UPDATE.HOST
CONTROLLER_IDENTITY = HOST.IDENTITY.PUBLICATION
CAPTURE_AUTHORITY = load_script("orbis-host-capture-authority.py", "orbis_capture_authority_for_service")
CAPTURE_AUTHORITY.AUTHORITY = HOST.AUTHORITY
TIME_MACHINE_CAPABILITIES = load_script("orbis-host-time-machine-capabilities.py", "orbis_native_time_machine_capabilities")
CORE_CAPTURE_READER = load_script('orbis-host-core-capture-reader.py', 'orbis_native_core_capture_reader')
SENTINEL_OBSERVER_ACTIVATION = 'orbis-observer-v1'
PLAN = HOST.PLAN
CHECK = UPDATE.CHECK
POLICY = PLAN.POLICY
PLAN_TTL_SECONDS = 15 * 60
# Immutable Stable installer released before coordinated source custody.
LEGACY_STABLE_RELEASE = (
    "v0.9.1",
    "6b627e1939e11e91fbd5c6ed419e1e90a71cf281",
    "sha256:fcd6ddadf52d19aedc428cae04aea98f0baf4e36c12edab9a1239fa75c8248d2",
    "4.10.1",
)
BODY_LIMIT = 64 * 1024
CREDENTIAL_BODY_TIMEOUT = 5
PACKAGE_OUTPUT_BYTES = 8192
PACKAGE_JOB_FIELDS = ("id", "state", "createdAt", "startedAt", "finishedAt", "message", "exitCode", "operationCount")
RESTART_PLAN_TTL_SECONDS = 120
CAPTURE_FENCE_TTL = 120
CAPTURE_FENCE_MAX = 60 * 60
CONTROLLER_CONFIG_FILES = ("docker-compose.yml", ".env", "user-config/tipi-compose.yml", "orbis-host-compose.yml", "orbis-compose.yml")
CONTROLLER_CONFIG_FILE_LIMIT = 1024 * 1024
CONTROLLER_CONFIG_TOTAL_LIMIT = 4 * 1024 * 1024


def capture_stat(details):
    return (details.st_dev, details.st_ino, details.st_uid, details.st_gid, details.st_mode,
            details.st_nlink, details.st_size, details.st_mtime_ns, details.st_ctime_ns)


def read_capture_job(file: Path):
    if file.parent.resolve(strict=True) != file.parent:
        raise ValueError("host capture operation state is invalid")
    try:
        descriptor = os.open(file, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    except FileNotFoundError:
        return None
    try:
        before = os.fstat(descriptor)
        if (not stat.S_ISREG(before.st_mode) or before.st_nlink != 1 or before.st_uid != os.geteuid()
                or stat.S_IMODE(before.st_mode) & 0o077 or before.st_size > 65536):
            raise ValueError("host capture operation state is invalid")
        data = os.read(descriptor, 65537)
        if len(data) != before.st_size or capture_stat(before) != capture_stat(os.fstat(descriptor)) or capture_stat(before) != capture_stat(file.lstat()):
            raise ValueError("host capture operation state changed")
        value = json.loads(data)
        if not isinstance(value, dict):
            raise ValueError("host capture operation state is invalid")
        return value
    finally:
        os.close(descriptor)


@contextmanager
def controller_config_files(root: Path):
    descriptors = []
    def opened(name, flags, parent=None):
        descriptor = os.open(name, flags | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=parent)
        descriptors.append(descriptor)
        return descriptor
    try:
        if root.resolve(strict=True) != root:
            raise ValueError("controller configuration root is invalid")
        root_fd = opened(root, os.O_RDONLY | os.O_DIRECTORY)
        root_stat = os.fstat(root_fd)
        trusted_owners = {os.geteuid(), root_stat.st_uid}
        directories = [(root, None, root_fd, root_stat)]
        if stat.S_IMODE(root_stat.st_mode) & 0o022 or capture_stat(root_stat) != capture_stat(root.lstat()):
            raise ValueError("controller configuration root is not protected")
        try:
            user_fd = opened("user-config", os.O_RDONLY | os.O_DIRECTORY, root_fd)
        except FileNotFoundError:
            user_fd = None
        if user_fd is not None:
            user_stat = os.fstat(user_fd)
            if user_stat.st_uid not in trusted_owners or stat.S_IMODE(user_stat.st_mode) & 0o022:
                raise ValueError("controller configuration directory is not protected")
            directories.append(("user-config", root_fd, user_fd, user_stat))
        state_fd = opened(HOST.STATE_NAME, os.O_RDONLY, root_fd)
        state_stat = os.fstat(state_fd)
        if (not stat.S_ISREG(state_stat.st_mode) or state_stat.st_nlink != 1 or state_stat.st_uid not in trusted_owners
                or stat.S_IMODE(state_stat.st_mode) & 0o077 or state_stat.st_size > 16384):
            raise ValueError("controller enrollment is not protected")
        state_bytes = os.read(state_fd, 16385)
        if len(state_bytes) != state_stat.st_size:
            raise ValueError("controller enrollment changed")
        enrollment = json.loads(state_bytes)
        files = []
        seals = [(root_fd, HOST.STATE_NAME, state_fd, state_stat)]
        total = 0
        for relative in CONTROLLER_CONFIG_FILES:
            parent = user_fd if relative.startswith("user-config/") else root_fd
            name = relative.split("/")[-1]
            try:
                details = os.stat(name, dir_fd=parent, follow_symlinks=False) if parent is not None else None
            except FileNotFoundError:
                details = None
            if details is None:
                if relative in {"docker-compose.yml", ".env", "orbis-compose.yml"}:
                    raise ValueError("required controller configuration is absent")
                files.append({"path": relative, "present": False})
                seals.append((parent, name, None, None))
                continue
            mode = stat.S_IMODE(details.st_mode)
            if (not stat.S_ISREG(details.st_mode) or details.st_nlink != 1 or details.st_uid not in trusted_owners
                    or mode & 0o7022 or details.st_size > CONTROLLER_CONFIG_FILE_LIMIT):
                raise ValueError("controller configuration file is unsafe")
            descriptor = opened(name, os.O_RDONLY, parent)
            if capture_stat(os.fstat(descriptor)) != capture_stat(details):
                raise ValueError("controller configuration changed")
            data = bytearray()
            while True:
                deadline = HOST.CAPTURE_READ_DEADLINE.get()
                if deadline is not None and time.monotonic() >= deadline:
                    raise ValueError("controller configuration capture timed out")
                block = os.read(descriptor, min(65536, CONTROLLER_CONFIG_FILE_LIMIT + 1 - len(data)))
                if not block:
                    break
                data.extend(block)
                if len(data) > CONTROLLER_CONFIG_FILE_LIMIT:
                    raise ValueError("controller configuration exceeds its limit")
            total += len(data)
            if len(data) != details.st_size or total > CONTROLLER_CONFIG_TOTAL_LIMIT:
                raise ValueError("controller configuration exceeds its limit")
            files.append({"path": relative, "present": True, "bytes": len(data), "mode": mode,
                          "uid": details.st_uid, "gid": details.st_gid, "device": str(details.st_dev), "inode": str(details.st_ino),
                          "mtimeNs": str(details.st_mtime_ns), "ctimeNs": str(details.st_ctime_ns),
                          "sha256": hashlib.sha256(data).hexdigest(), "data": base64.b64encode(data).decode("ascii")})
            seals.append((parent, name, descriptor, details))
        root_identity = {"device": str(root_stat.st_dev), "inode": str(root_stat.st_ino), "uid": root_stat.st_uid,
                         "gid": root_stat.st_gid, "mode": stat.S_IMODE(root_stat.st_mode),
                         "pathSha256": hashlib.sha256(str(root).encode()).hexdigest()}
        yield root_identity, files, enrollment
        for parent, name, descriptor, before in seals:
            if parent is None:
                if (root / "user-config").exists() or (root / "user-config").is_symlink():
                    raise ValueError("controller configuration changed")
                continue
            try:
                after = os.stat(name, dir_fd=parent, follow_symlinks=False)
            except FileNotFoundError:
                after = None
            if before is None:
                if after is not None:
                    raise ValueError("controller configuration changed")
            elif after is None or capture_stat(before) != capture_stat(after) or capture_stat(before) != capture_stat(os.fstat(descriptor)):
                raise ValueError("controller configuration changed")
        for name, parent, descriptor, before in directories:
            after = os.stat(name, dir_fd=parent, follow_symlinks=False)
            if capture_stat(before) != capture_stat(after) or capture_stat(before) != capture_stat(os.fstat(descriptor)):
                raise ValueError("controller configuration directory changed")
    finally:
        for descriptor in reversed(descriptors):
            os.close(descriptor)


def plan_is_current(created_at: object, lifetime: int) -> bool:
    now = time.time()
    return type(created_at) in (int, float) and now - lifetime <= created_at <= now


def boot_id() -> str:
    value = Path("/proc/sys/kernel/random/boot_id").read_text(encoding="ascii").strip()
    return str(uuid.UUID(value))


@contextmanager
def package_locks():
    descriptors = []
    try:
        for name in ("/var/lib/dpkg/lock-frontend", "/var/lib/dpkg/lock", "/var/lib/apt/lists/lock", "/var/cache/apt/archives/lock"):
            try:
                descriptor = os.open(name, os.O_RDWR | os.O_NOFOLLOW)
            except FileNotFoundError:
                continue
            descriptors.append(descriptor)
            try:
                HOST.fcntl.lockf(descriptor, HOST.fcntl.LOCK_EX | HOST.fcntl.LOCK_NB)
            except BlockingIOError as error:
                raise ValueError("a host package manager is active; wait before restarting") from error
        yield
    finally:
        for descriptor in descriptors:
            os.close(descriptor)


def package_audit_clear() -> bool:
    audit = subprocess.run(["/usr/bin/dpkg", "--audit"], stdin=subprocess.DEVNULL, capture_output=True,
                           env={"PATH": "/usr/bin:/bin", "LC_ALL": "C"}, timeout=15, check=False)
    return audit.returncode == 0 and not (audit.stdout.strip() or audit.stderr.strip())


def terminal_tail(path: Path) -> dict:
    try:
        descriptor = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    except FileNotFoundError:
        return {"text": "", "bytes": 0, "truncated": False, "updatedAt": None}
    with os.fdopen(descriptor, "rb") as stream:
        metadata = os.fstat(stream.fileno())
        if not stat.S_ISREG(metadata.st_mode) or metadata.st_uid != os.geteuid() or metadata.st_nlink != 1 or stat.S_IMODE(metadata.st_mode) & 0o077:
            raise ValueError("package output must be a private regular file")
        start = max(0, metadata.st_size - PACKAGE_OUTPUT_BYTES)
        stream.seek(start)
        raw = stream.read(PACKAGE_OUTPUT_BYTES)
    if start:
        raw = raw.partition(b"\n")[2]
    text = raw.decode("utf-8", errors="replace").replace("\r\n", "\n").replace("\r", "\n")
    text = re.sub(r"\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07]*(?:\x07|\x1b\\))", "", text)
    text = "".join(char for char in text if char in "\n\t" or ord(char) >= 32 and ord(char) != 127)
    def public_url(match):
        value = re.sub(r"(?<=://)[^/\s]*@", "[redacted]@", match[0])
        return re.split(r"[?#]", value, maxsplit=1)[0] + ("?[redacted]" if "?" in value or "#" in value else "")
    text = re.sub(r"https?://[^\s]+", public_url, text)
    text = re.sub(r"(?i)\b(Bearer|Basic)\s+[A-Za-z0-9._~+/-]+=*", r"\1 [redacted]", text)
    text = re.sub(r"(?im)\b(password|passwd|token|secret|api[_-]?key|authorization)(\s*(?::|=)\s*|\s+)[^\n]+", r"\1\2[redacted]", text)
    return {"text": text, "bytes": metadata.st_size, "truncated": start > 0, "updatedAt": metadata.st_mtime}


def write_private(path: Path, data: dict) -> None:
    descriptor, name = tempfile.mkstemp(prefix=f".{path.name}-", dir=path.parent)
    temporary = Path(name)
    try:
        os.fchmod(descriptor, 0o600)
        with os.fdopen(descriptor, "w", encoding="utf-8") as stream:
            json.dump(data, stream, separators=(",", ":"))
            stream.write("\n")
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temporary, path)
        directory = os.open(path.parent, os.O_RDONLY)
        try:
            os.fsync(directory)
        finally:
            os.close(directory)
    finally:
        temporary.unlink(missing_ok=True)


def read_private(path: Path) -> dict | None:
    if path.is_symlink():
        raise ValueError("host service state is a symlink")
    if not path.exists():
        return None
    if not path.is_file():
        raise ValueError("host service state is not a regular file")
    data = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(data, dict):
        raise ValueError("host service state is invalid")
    return data


def channel_file(root: Path, *, create: bool = False) -> Path:
    state = root / "state"
    if create:
        state.mkdir(mode=0o700, exist_ok=True)
    if state.is_symlink() or (state.exists() and (not state.is_dir() or state.resolve() != state)):
        raise ValueError("the update channel state directory is invalid")
    directory = state / "orbis-update-policy"
    if create:
        directory.mkdir(mode=0o700, exist_ok=True)
    if directory.exists() or directory.is_symlink():
        details = directory.lstat()
        if not stat.S_ISDIR(details.st_mode) or directory.is_symlink() or details.st_uid != os.getuid() or stat.S_IMODE(details.st_mode) & 0o077 or directory.resolve() != directory:
            raise ValueError("the private update policy directory is invalid")
    file = directory / "channel.json"
    if create or file.exists() or file.is_symlink():
        return file
    legacy = state / "orbis-release-channel.json"
    if legacy.exists() or legacy.is_symlink():
        if stat.S_IMODE(state.stat().st_mode) & 0o022:
            raise ValueError("the legacy update channel directory is not protected")
        return legacy
    return file


def read_channel(root: Path) -> dict:
    file = channel_file(root)
    try:
        descriptor = os.open(file, os.O_RDONLY | os.O_NOFOLLOW)
    except FileNotFoundError:
        return {"version": 1, "channel": "stable", "revision": "initial"}
    with os.fdopen(descriptor, "r", encoding="utf-8") as stream:
        details = os.fstat(stream.fileno())
        if not stat.S_ISREG(details.st_mode) or details.st_nlink != 1 or details.st_size > 4096 or stat.S_IMODE(details.st_mode) & 0o077 or details.st_uid != os.getuid():
            raise ValueError("the saved update channel is not a private regular file")
        value = json.load(stream)
    if not isinstance(value, dict) or set(value) != {"version", "channel", "revision"} or type(value["version"]) is not int or value["version"] != 1 or not isinstance(value["channel"], str) or value["channel"] not in {"stable", "nightly"} or not isinstance(value["revision"], str):
        raise ValueError("the saved update channel is invalid")
    try:
        identifier = uuid.UUID(value["revision"], version=4)
    except ValueError as error:
        raise ValueError("the update channel revision is invalid") from error
    if str(identifier) != value["revision"]:
        raise ValueError("the update channel revision is invalid")
    return value


def save_channel(root: Path, channel: str, revision: str) -> None:
    file = channel_file(root, create=True)
    write_private(file, {"version": 1, "channel": channel, "revision": revision})


def latest_stable_tag() -> str:
    metadata = CHECK.read_json("https://api.github.com/repos/twentylines/orbis/releases/latest", 1024 * 1024, {"Accept": "application/vnd.github+json"})
    tag = metadata.get("tag_name") if isinstance(metadata, dict) else None
    if not POLICY.is_stable_release_tag(tag) or metadata.get("draft") or metadata.get("prerelease"):
        raise ValueError("the latest Stable release could not be verified")
    return tag


def manifest_for_tag(tag: str) -> dict[str, str]:
    if not PLAN.TAG.fullmatch(tag):
        raise ValueError("release tag is invalid")
    published = CHECK.check(tag)
    image = published.get("image")
    if not isinstance(image, str) or not image.startswith(f"{PLAN.IMAGE}@"):
        raise ValueError("verified release has an unexpected image")
    return PLAN.validate_manifest(
        {
            "schema": "orbis.release.v1",
            "image": PLAN.IMAGE,
            "tag": tag,
            "commit": published["commit"],
            "digest": image.removeprefix(f"{PLAN.IMAGE}@"),
            "runtipiCompatibility": published["runtipiCompatibility"],
            **({"minimumOtaVersion": published["minimumOtaVersion"]} if "minimumOtaVersion" in published else {}),
            **({"installationProtocol": published["installationProtocol"]} if "installationProtocol" in published else {}),
        }
    )


def enrollment_matches(root: Path, context: str, saved: dict | None) -> bool:
    if not saved or saved.get("root") != str(root) or saved.get("dockerContext") != context:
        return False
    files = saved.get("files")
    if not isinstance(files, dict):
        return False
    names = ["docker-compose.yml", ".env", "user-config/tipi-compose.yml", "orbis-compose.yml"]
    if (root / "orbis-host-compose.yml").exists() or (root / "orbis-host-compose.yml").is_symlink():
        names.append("orbis-host-compose.yml")
    return set(files) == set(names) and all(files[name] == HOST.file_digest(root / name) for name in names)


def installed_manifest(root: Path, context: str) -> dict[str, str]:
    if HOST.retained_state(root):
        resolved = HOST.resolve_current_identity(root, context)
        current = PLAN.validate_manifest(resolved.publication())
        HOST.require_current_state(root, HOST.installation_fingerprint(root, current, context))
        return current
    saved = HOST.saved_state(root)
    if (
        not enrollment_matches(root, context, saved)
        or not isinstance(saved.get("tag"), str)
        or not isinstance(saved.get("digest"), str)
        or not PLAN.DIGEST.fullmatch(saved["digest"])
    ):
        raise ValueError("this installation is not enrolled in Orbis")
    image = f"{PLAN.IMAGE}@{saved['digest']}"
    result = HOST.docker(
        context,
        ["image", "inspect", "--format", '{"labels":{{json .Config.Labels}},"digests":{{json .RepoDigests}}}', image],
        root,
    )
    if result.returncode:
        raise RuntimeError("could not inspect the enrolled Orbis image")
    try:
        metadata = json.loads(result.stdout)
    except json.JSONDecodeError as error:
        raise ValueError("Docker returned invalid enrolled image metadata") from error
    labels = metadata.get("labels") if isinstance(metadata, dict) else None
    digests = metadata.get("digests") if isinstance(metadata, dict) else None
    if (
        not isinstance(labels, dict)
        or not isinstance(digests, list)
        or image not in digests
        or labels.get("org.opencontainers.image.source") != "https://github.com/twentylines/orbis"
        or labels.get("org.opencontainers.image.version") != saved["tag"]
    ):
        raise ValueError("the installed image identity differs from the enrolled release")
    # Installed releases can outlive their remote assets. New targets still
    # require fresh GitHub/GHCR verification in plan and apply.
    base = PLAN.read_version(root)
    if PLAN.image_compatibility(labels) != base:
        raise ValueError("the installed image compatibility base differs from the installation")
    protocol_label = "io.orbis.installation-protocol"
    current = PLAN.validate_manifest({
        "schema": "orbis.release.v1",
        "image": PLAN.IMAGE,
        "tag": saved["tag"],
        "commit": labels.get("org.opencontainers.image.revision"),
        "digest": saved["digest"],
        "runtipiCompatibility": base,
        **({"installationProtocol": labels[protocol_label]} if protocol_label in labels else {}),
    })
    HOST.require_current_state(root, HOST.installation_fingerprint(root, current, context))
    return current


def prioritize_boot(root, context):
    """Boost only this installation's Docker scopes during systemd startup."""
    def systemctl(*arguments):
        return subprocess.run(['/usr/bin/systemctl', *arguments], timeout=3, capture_output=True, text=True)

    try:
        if systemctl('is-system-running').stdout.strip() != 'starting' or not DISCOVERY.local_docker(root, context):
            return
        members = HOST._core_service_members(root, context)
        if HOST._ambiguous_core_compose(members):
            return
        for name in ('runtipi', 'runtipi-db', 'runtipi-queue', 'runtipi-reverse-proxy'):
            if not members[name]:
                continue
            row = members[name][0]
            labels = row['Config']['Labels']
            if (labels.get('com.docker.compose.project.working_dir') != str(root)
                    or not HOST.CONTAINER_ID.fullmatch(row['Id']) or row['State']['Status'] != 'running'
                    or row['HostConfig'].get('CpuShares') or row['HostConfig'].get('BlkioWeight')):
                continue
            # Startup weights stop applying when boot finishes. Never change
            # container config, restart stopped services or write persistent units.
            systemctl('set-property', '--runtime', 'docker-' + row['Id'] + '.scope',
                      'StartupCPUWeight=500', 'StartupIOWeight=500')
    except (OSError, ValueError, KeyError, TypeError, AttributeError, RuntimeError, subprocess.SubprocessError):
        # The Host socket must also start on non-systemd Docker installations.
        return


class HostService:
    def __init__(self, root: Path, context: str, snapshots: Path, state_dir: Path, *, recover_interrupted_job: bool = True,
                 credentials_only: bool = False):
        if type(recover_interrupted_job) is not bool or type(credentials_only) is not bool:
            raise ValueError("host recovery mode must be explicit")
        self.credentials_only = credentials_only
        self.HOST = HOST
        self.retained_restore_manager = None
        self.retained_restore_manager_type = None
        self.retained_restore_runtime_type = None
        self.core_overlay_manager = None
        self.root = root.resolve(strict=True)
        self.context = context
        self.snapshots = snapshots.resolve(strict=True)
        self.state_dir = state_dir.resolve(strict=True)
        if not self.root.is_dir() or not self.snapshots.is_dir() or not self.state_dir.is_dir():
            raise ValueError("host service paths must be directories")
        if self.snapshots.is_relative_to(self.root) or self.state_dir.is_relative_to(self.root):
            raise ValueError("host service state and snapshots must be outside the installation")
        if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.-]*", context):
            raise ValueError("Docker context name is invalid")
        if stat.S_IMODE(self.state_dir.stat().st_mode) & 0o077:
            raise ValueError("host service state directory must be private (0700)")
        self.capture_fence_fd = None
        self.capture_fence_companions = []
        self.capture_fence_session = str(uuid.uuid4())
        self.prepared_capture = None
        self.lock = threading.Lock()
        self._download = None
        self.tailnet_setup = {"phase": "idle"}
        self.tailnet_setup_lock = threading.Lock()
        self.tailscale_probes = None if credentials_only else DISCOVERY.TailscaleAppProbes()
        self.tailscale_tcp = None if credentials_only else DISCOVERY.NativeAppTCPRelay(
            udp=DISCOVERY.NativeAppUDPRelay(self.root, context, self.state_dir))
        self.tailscale_enrollment = None if credentials_only else DISCOVERY.TailnetAppEnrollment(
            self.root, context, self.state_dir, write=write_private,
            blocked=lambda: self.busy or os.path.lexists(self.maintenance_file))
        self.controller_handoff_factory_lock = threading.Lock()
        self.controller_handoff_service = None
        self.credential_factory_lock = threading.Lock()
        self.credential_service = None
        self.restore_manager_lock = threading.Lock()
        self.bootstrap_inspection_factory_lock = threading.Lock()
        self.bootstrap_inspection_service = None
        self.clean_target_preparation_factory_lock = threading.Lock()
        self.clean_target_preparation_service = None
        self.core_runtime_enrollment_factory_lock = threading.Lock()
        self.core_runtime_enrollment_service = None
        self.core_reconciliation_factory_lock = threading.Lock()
        self.core_reconciliation_service = None
        self.core_reconciliation_module = None
        self.core_restoration_review_factory_lock = threading.Lock()
        self.core_restoration_review_service = None
        self.core_restoration_review_module = None
        self.core_logical_stage_factory_lock = threading.Lock()
        self.core_logical_stage_service = None
        self.core_live_restoration_factory_lock = threading.Lock()
        self.core_live_restoration_service = None
        self.core_live_restoration_module = None
        self.core_live_import_factory_lock = threading.Lock()
        self.core_live_import_service = None
        self.core_live_import_module = None
        self.busy = False
        self.status_observation = None
        self.job_file = self.state_dir / "job.json"
        self.package_job_file = self.state_dir / "package-job.json"
        self.restart_job_file = self.state_dir / "restart-job.json"
        self.maintenance_file = self.state_dir / "helper-maintenance.json"
        self.drives = DRIVES.DriveHealth(self.state_dir)
        self.discovery = DISCOVERY.Discovery(policy_path=self.state_dir / "discovery-policy.json")
        previous = read_private(self.job_file)
        if recover_interrupted_job and not credentials_only and previous and previous.get("state") in {"running", "recovering"}:
            if previous.get('worker') is not None:
                worker = load_script('orbis-host-upgrade-launcher.py', 'orbis_startup_worker_observer')
                try:
                    worker.live_worker(self, previous)
                except (OSError, ValueError, RuntimeError):
                    worker.interrupt_unowned_worker(self, previous)
            else:
                previous["state"] = "interrupted"
                write_private(self.job_file, previous)

    def retained_restores(self):
        if self.retained_restore_manager is None:
            # The responder asks for restore status while apply holds self.lock.
            with self.restore_manager_lock:
                if self.retained_restore_manager is None:
                    module = load_script("orbis-host-retained-restore.py", "orbis_retained_restore_for_service")
                    module.HOST = HOST
                    module.CAPTURE = CAPTURE_AUTHORITY
                    self.retained_restore_manager = module.RestoreManager(self)
                    self.retained_restore_manager_type = module.RestoreManager
                    self.retained_restore_runtime_type = type(self.retained_restore_manager.runtime)
        return self.retained_restore_manager

    def core_overlays(self):
        # Callers already serialize accepted update/recovery setup with self.lock.
        if self.core_overlay_manager is None:
            module = load_script("orbis-host-maintenance-overlay.py", "orbis_maintenance_overlay_for_service")
            self.core_overlay_manager = module.CoreOverlay(self)
        return self.core_overlay_manager

    def portable_modules(self):
        module = load_script("orbis-host-portable-enrollment.py", "orbis_portable_enrollment_for_service")
        module.A, module.C.AUTHORITY, module.P = HOST.AUTHORITY, HOST.AUTHORITY, CONTROLLER_IDENTITY
        return module

    def capture_portable_mount_policy(self, point_id, request):
        if not CONTROLLER_IDENTITY.exact(request, {"token"}):
            raise ValueError("portable capture binding is invalid")
        return self.portable_modules().capture_mount_policy(self, point_id, request["token"])

    def portable_destination_observation(self):
        module = self.portable_modules()
        runtime = self.retained_restores().runtime
        source = runtime.source_snapshot()
        original = source["container"]
        roots = [str(runtime.map_path(original, target)) for target in
                 ("/app-data", "/data/apps", "/data/user-config", "/data/state", "/data/repos")]
        rows = runtime.reader._read(["container", "ls", "--all", "--no-trunc", "--format", "{{.ID}}"]).splitlines()
        if len(rows) > 4096 or any(not re.fullmatch(r"[a-f0-9]{64}", identifier) for identifier in rows):
            raise ValueError("portable destination inventory is invalid")
        occupied = []
        for identifier in rows:
            observed = runtime.inspect(identifier)
            state = observed.get("State") or {}
            if state.get("Running") or state.get("Restarting"):
                occupied.extend(module.M.ports(observed))
        names = runtime.reader._read(["network", "ls", "--format", "{{.Name}}"]).splitlines()
        if len(names) > 1024 or any(not module.M.NAME.fullmatch(name) for name in names):
            raise ValueError("portable destination network inventory is invalid")
        networks = {name: runtime.reader._object(["network", "inspect", "--format", "{{json .}}", name]) for name in names}
        return {"currentRevision": hashlib.sha256(CONTROLLER_IDENTITY.canonical(source)).hexdigest(), "controllerId": source["controllerId"],
                "controllerImageId": source["imageId"], "includedRoots": roots,
                "mountTable": module.M.table(Path("/proc/self/mountinfo").read_text()), "occupiedPorts": occupied, "networks": networks}

    def portable_enrollments(self):
        # The installed root driver must provide authenticated capsule decryption
        # in a fixed current-image worker. Its absence keeps this API fail-closed.
        module = self.portable_modules()
        return module.PortableEnrollment(self, getattr(self, "portable_capsule_driver", None))

    def core_portable_enrollments(self):
        module = load_script("orbis-host-core-portable-enrollment.py", "orbis_core_portable_enrollment_for_service")
        return module.CorePortableEnrollment(self)

    def core_clean_target_reconciliations(self):
        with self.core_reconciliation_factory_lock:
            if self.core_reconciliation_service is None:
                module = load_script("orbis-host-core-reconciliation-service.py", "orbis_core_reconciliation_for_service")
                self.core_reconciliation_service = module.CleanTargetReconciliationService(self)
                self.core_reconciliation_module = module
            return self.core_reconciliation_service

    def core_restoration_reviews(self):
        with self.core_restoration_review_factory_lock:
            if self.core_restoration_review_service is None:
                self.core_clean_target_reconciliations()
                module = load_script("orbis-host-core-restoration-review.py", "orbis_core_restoration_review_for_service")
                self.core_restoration_review_service = module.CoreRestorationReview(self)
                self.core_restoration_review_module = module
            return self.core_restoration_review_service

    def core_logical_stages(self):
        # Private Root integration only; no activation route delegates this stage.
        with self.core_logical_stage_factory_lock:
            if self.core_logical_stage_service is None:
                self.core_restoration_reviews()
                module = load_script("orbis-host-core-restoration.py", "orbis_core_logical_stage_for_service")
                self.core_logical_stage_service = module.CoreDerivedLogicalStage(self)
            return self.core_logical_stage_service

    def core_runtime_enrollments(self):
        with self.core_runtime_enrollment_factory_lock:
            if self.core_runtime_enrollment_service is None:
                module = load_script("orbis-host-core-runtime-service.py", "orbis_core_runtime_for_service")
                self.core_runtime_enrollment_service = module.CoreRuntimeEnrollmentService(self)
            return self.core_runtime_enrollment_service

    def core_live_restorations(self):
        with self.core_live_restoration_factory_lock:
            if self.core_live_restoration_service is None:
                self.core_restoration_reviews()
                module = load_script('orbis-host-core-live-restoration.py', 'orbis_core_live_restoration_for_service')
                self.core_live_restoration_service = module.CoreLiveRestorationService(self)
                self.core_live_restoration_module = module
            return self.core_live_restoration_service

    def core_live_imports(self):
        with self.core_live_import_factory_lock:
            if self.core_live_import_service is None:
                self.core_live_restorations()
                module = load_script('orbis-host-core-live-import.py', 'orbis_core_live_import_for_service')
                self.core_live_import_service = module.CoreLiveDerivedLogicalStage(self)
                self.core_live_import_module = module
            return self.core_live_import_service

    def restore_selector_schema(self):
        path = HOST.restore_selector_path(self.root)
        if not path.exists() and not path.is_symlink():
            return None
        with HOST.AUTHORITY.protected_directory(path.parent, private=False) as directory:
            with HOST.AUTHORITY.protected_file(directory, path.name, 4096) as body:
                value = CONTROLLER_IDENTITY.metadata(body, byte_limit=4096)
        if (not CONTROLLER_IDENTITY.exact(value, {'schema', 'id', 'root', 'context'})
                or value['root'] != str(self.root) or value['context'] != self.context
                or not isinstance(value['id'], str) or re.fullmatch(r'[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}', value['id']) is None
                or value['schema'] not in {'orbis.retained-restore-transaction.v1', 'orbis.core-live-restoration-job.v1'}):
            raise ValueError('Restore ownership needs recovery.')
        return value['schema']

    def restore_maintenance(self):
        try:
            schema = self.restore_selector_schema()
            live = self.state_dir / 'core-live-restorations'
            if live.is_symlink() or live.exists() and not live.is_dir():
                return {'state': 'checking'}
            if schema == 'orbis.core-live-restoration-job.v1' or schema is None and (live.exists() or live.is_symlink()):
                return self.core_live_restorations().maintenance()
            return self.retained_restores().maintenance()
        except HOST.AUTHORITY.LAYOUT.LayoutError:
            return {'state': 'recovery'}
        except (OSError, ValueError, RuntimeError, TypeError, KeyError):
            return {'state': 'checking'}

    def core_restore_inspections(self):
        module = load_script("orbis-host-core-restore-inspection.py", "orbis_core_restore_inspection_for_service")
        return module.CoreRestoreInspection(self)

    def core_local_restore_inspections(self, action, request):
        module = load_script("orbis-host-core-local-inspection-service.py", "orbis_core_local_inspection_for_service")
        return module.manager_for(self, action, request)

    def core_bootstrap_source_inspections(self):
        with self.bootstrap_inspection_factory_lock:
            if self.bootstrap_inspection_service is None:
                module = load_script("orbis-host-core-bootstrap-inspection-service.py", "orbis_core_bootstrap_inspection_for_service")
                self.bootstrap_inspection_service = module.BootstrapSourceInspectionService(self)
            return self.bootstrap_inspection_service

    def core_clean_target_preparations(self):
        with self.clean_target_preparation_factory_lock:
            if self.clean_target_preparation_service is None:
                module = load_script("orbis-host-core-preparation-service.py", "orbis_core_preparation_for_service")
                self.clean_target_preparation_service = module.CleanTargetPreparationService(self)
            return self.clean_target_preparation_service

    def proxy_host_identity(self):
        module = load_script("orbis-proxy-identity.py", "orbis_proxy_identity_for_service")
        module.HOST, module.A, module.P = HOST, HOST.AUTHORITY, CONTROLLER_IDENTITY
        return {"version": 1, "descriptor": module.observe_current(self.root, self.context)}

    def resume_pending_retained_restore(self):
        try:
            schema = self.restore_selector_schema()
        except (OSError, ValueError, RuntimeError, TypeError, KeyError):
            return
        live = self.state_dir / 'core-live-restorations'
        if schema == 'orbis.core-live-restoration-job.v1' or schema is None and (live.exists() or live.is_symlink()):
            try:
                self.core_live_restorations().resume_pending()
            except (OSError, ValueError, RuntimeError, TypeError, KeyError):
                pass
            return
        marker = HOST.restore_selector_path(self.root)
        if not marker.exists() and not marker.is_symlink():
            return
        manager = self.retained_restores()
        with self.lock:
            if self.busy:
                return
            self.busy = True
        def run():
            try:
                manager.interrupted(manager.pending_identifier())
                deadline = time.monotonic() + 25 * 60
                while True:
                    try:
                        manager.resume_pending()
                        break
                    except BlockingIOError:
                        # A surviving bounded copier/exec retains the inherited
                        # root flock. Never race it; retry after its lease ends.
                        if time.monotonic() >= deadline:
                            break
                        time.sleep(1)
            except (OSError, ValueError, RuntimeError, TypeError, subprocess.SubprocessError):
                pass
            finally:
                with self.lock:
                    self.busy = False
        threading.Thread(target=run, daemon=True).start()

    def core_operation_maintenance(self, *, status_read=False, retry_cleanup=None, direction=False):
        try:
            job = read_private(self.job_file)
            if retry_cleanup is not None and job != retry_cleanup:
                return {"state": "checking"}
            if job is None:
                return {"state": "idle"}
            if job.get("schema") != "orbis.host-service-job.v1":
                return {"state": "checking"}
            current, target = PLAN.validate_manifest(job["current"]), PLAN.validate_manifest(job["target"])
            order = POLICY.version_order(target["tag"], current["tag"])
            if order is None or order == 0:
                return {"state": "checking"}
            state = job.get("state")
            if state == "running":
                return {"state": "downgrading" if order < 0 else "updating"}
            recovery = ("downgrade-recovery" if order < 0 else "update-recovery") if direction else "recovery"
            if state in {"recovering", "interrupted"}:
                return {"state": recovery}
            if state not in {"complete", "rolled-back", "failed"}:
                return {"state": "checking"}
            if status_read and self.pending_pre_effect_maintenance(job):
                self.start_status_observation(job)
                return {"state": recovery}
            if retry_cleanup is None and job.get("maintenanceSettled") is True:
                if not job.get("overlayId") or job.get("overlayCleanupRequired") is True:
                    return {"state": "idle"}
                try:
                    if self.core_overlays().settled(job):
                        return {"state": "idle"}
                except (OSError, ValueError, RuntimeError, TypeError, KeyError, subprocess.SubprocessError):
                    pass
            if status_read and job.get("preEffectAborted") is True:
                # Previously settled routing now needs a fresh guarded check.
                return {"state": "checking"}
            expected = target if state == "complete" else current
            # Persisted terminal jobs are only unlocked when the exact enrolled
            # publication is healthy. Reviews and app/package jobs never enter here.
            installed = self.current_manifest()
            if {k: v for k, v in installed.items() if k != 'installationProtocol'} != {
                k: v for k, v in expected.items() if k != 'installationProtocol'
            }:
                return {"state": "checking"}
            core = HOST.current_core(self.root, self.context)
            if core.get("state") != "running" or core.get("health") != "healthy":
                return {"state": "checking"}
            with self.lock:
                fresh = read_private(self.job_file)
                if fresh != job:
                    return {"state": "checking"}
                if fresh.get("overlayId"):
                    fresh["maintenanceSettled"] = False
                    write_private(self.job_file, fresh)
                    try:
                        if retry_cleanup is None or not self.core_overlays().settled(fresh):
                            self.core_overlays().finish(fresh)
                        if not self.core_overlays().settled(fresh):
                            raise ValueError("maintenance routing still needs review")
                    except (OSError, ValueError, RuntimeError, subprocess.SubprocessError):
                        # The exact terminal publication above is healthy. Keep
                        # it usable while blocking another core replacement.
                        fresh["overlayCleanupRequired"] = True
                    else:
                        fresh.pop("overlayCleanupRequired", None)
                fresh["maintenanceSettled"] = True
                write_private(self.job_file, fresh)
            return {"state": "idle"}
        except (OSError, ValueError, RuntimeError, TypeError, KeyError, subprocess.SubprocessError):
            return {"state": "checking"}

    def supervise_console(self, stop):
        # Reconcile after activation and after a controller handoff. A previous
        # listener continues to serve the last verified page during downtime.
        active, checked = None, 0
        while not stop.is_set():
            try:
                version = Path('/var/lib/orbis-sentinel/installed.json').stat().st_mtime_ns
                job = self.read_core_operation_record(self.job_file, optional=True) or {}
                key = (version, job.get('id'), job.get('state'))
                if (key != active or time.monotonic() - checked > 300) and job.get('state') not in (
                        'running', 'recovering', 'interrupted'):
                    # Older versions have no console endpoint. Avoid polling
                    # their socket or starting the service on every check.
                    if not Path('/opt/orbis-sentinel/current/web/console-app.html').is_file():
                        stop.wait(20)
                        continue
                    page = _read_sentinel_local(Path('/run/orbis-sentinel/api.sock'), 'console')
                    if type(page) is dict and page.get('version') == 1 and type(page.get('html')) is str:
                        with self.lock, HOST.host_lock(self.root):
                            self.require_idle_core()
                            self.require_healthy_core()
                            self.core_overlays().ensure_console(self.recovery_controller_id(), page['html'])
                        active, checked = key, time.monotonic()
            except (OSError, ValueError, RuntimeError, TypeError, KeyError, http.client.HTTPException,
                    subprocess.SubprocessError):
                # Older Sentinel releases have no document. Their dashboard
                # fallback stays available until the first coordinated upgrade.
                pass
            stop.wait(5 if active is None else 20)

    def supervise_legacy_queue(self, stop):
        failures, last_error = 0, None
        while not stop.wait(30 if failures < 3 else 300):
            retiring = False
            try:
                cli = load_script('orbis-host-cli.py', 'orbis_legacy_queue_cli')
                with self.lock, HOST.host_lock(self.root):
                    job = self.read_core_operation_record(self.job_file, optional=True)
                    if job and (job.get('overlayCleanupRequired') or job.get('overlayId') and job.get('maintenanceSettled') is not True):
                        continue
                    self.require_idle_core()
                    # An interrupted retirement can leave Compose unenrolled, which reads as unhealthy.
                    retiring = True
                    cli.recover_legacy_queue(self.root, self.context)
                    retiring = False
                    self.require_healthy_core()
                    retiring = True
                    result = cli.retire_legacy_queue(self.root, self.context)
                if result['applied']:
                    print('Orbis retired the unused RabbitMQ container.', file=sys.stderr)
                return
            except (OSError, ValueError, RuntimeError, TypeError, KeyError, http.client.HTTPException,
                    subprocess.SubprocessError) as error:
                # An unfinished update or a suspended dashboard is expected. Only back off when retirement itself refuses.
                failures += retiring
                summary = f'{type(error).__name__}: {error}'
                if retiring and summary != last_error:
                    last_error = summary
                    print(f'Orbis RabbitMQ retirement deferred: {summary}', file=sys.stderr)

    def supervise_completed_recovery(self, stop):
        cleanup_id, attempts = None, 0
        settled = None
        upgrade = None
        failed_key = None
        failure_count = 0
        next_retry_at = 0.0
        last_error = None
        while not stop.is_set():
            try:
                job = self.read_core_operation_record(self.job_file, optional=True)
                coordinated = (job and job.get('schema') == 'orbis.host-service-job.v1'
                               and isinstance(job.get('worker'), dict))
                if coordinated and job.get('id') and job.get('state') == 'running':
                    # A maintenance responder may be the only remaining client.
                    # Observe worker exit even if nobody requests dashboard Status.
                    self.start_status_observation(job)
                aborted = (coordinated and job.get('state') == 'failed' and job.get('preEffectAborted') is True
                           and job.get('id') and job.get('overlayId') == job['id'])
                if aborted or (coordinated and job.get('state') in {'complete', 'rolled-back'}
                               and re.fullmatch(r'[a-f0-9]{64}', str(job.get('componentReceiptSha256', '')))
                               and job.get('componentReceiptSha256') != settled):
                    if job.get('overlayCleanupRequired'):
                        # The installer may still hold the Host lock or the proxy may
                        # still be converging. Retry on this worker's 20s cadence,
                        # never on dashboard reads. Revalidate the full job each time.
                        if cleanup_id != job.get('id'):
                            cleanup_id, attempts = job.get('id'), 0
                        if (cleanup_id and job.get('overlayId') == cleanup_id
                                and job.get('maintenanceSettled') is True and attempts < 3):
                            attempts += 1
                            self.core_operation_maintenance(retry_cleanup=job)
                    elif aborted:
                        if self.pending_pre_effect_maintenance(job):
                            self.start_status_observation(job)
                    elif job.get('maintenanceSettled') is not True:
                        # A worker can finish before the replacement Host observes a healthy
                        # controller. Retry the guarded handoff even if no browser is polling.
                        if job.get('id') and job.get('overlayId') == job['id']:
                            self.core_operation_maintenance()
                    elif job['state'] == 'complete':
                        receipt_key = (job.get('id'), job['componentReceiptSha256'])
                        if failed_key != receipt_key:
                            failed_key, failure_count, next_retry_at, last_error = receipt_key, 0, 0.0, None
                        now = time.monotonic()
                        if now >= next_retry_at:
                            if upgrade is None:
                                upgrade = load_script('orbis-host-service-upgrade.py', 'orbis_completed_recovery')
                            try:
                                prepared = upgrade.prepare_completed_local_recovery(self, job)
                            finally:
                                _trim_heap()
                            if prepared:
                                settled = job['componentReceiptSha256']
                                failure_count, next_retry_at, last_error = 0, 0.0, None
                            else:
                                failure_count += 1
                                next_retry_at = 0.0 if failure_count < 3 else now + min(300, 60 * (failure_count - 2))
            except (OSError, ValueError, RuntimeError, TypeError, KeyError, subprocess.SubprocessError) as error:
                # Back off unchanged recovery preparation failures instead of hammering CPU every 20s.
                failure_count += 1
                delay = 20 if failure_count < 3 else min(300, 60 * (failure_count - 2))
                next_retry_at = 0.0 if failure_count < 3 else time.monotonic() + delay
                summary = f'{type(error).__name__}: {error}'
                if summary != last_error:
                    last_error = summary
                    print(f'Orbis local recovery preparation deferred ({delay}s): {summary}', file=sys.stderr)
            stop.wait(20)

    def review_retained_restore(self, request):
        manager = self.retained_restores()
        with self.lock:
            self.require_idle_core()
            return manager.review(request)

    def absent_retained_restore(self, request):
        manager = self.retained_restores()
        with self.lock, HOST.host_lock(self.root):
            self.require_idle_core()
            return manager.absence(request)

    def begin_retained_restore(self, request):
        manager = self.retained_restores()
        # A repeated exact begin is a capability-bound recovery request; generic
        # idle checks must not mistake its own protected marker for another job.
        try:
            existing = manager.read(request.get("restoreId"))
        except FileNotFoundError:
            existing = None
        if existing is None and self.core_operation_maintenance()["state"] != "idle":
            raise ValueError("resolve the Orbis core operation before restoring a retained point")
        with self.lock:
            if existing is None:
                self.require_idle_core()
            return manager.begin(request)

    def launch_retained_restore(self, action, identifier, token):
        if action not in {"prepare", "activate", "recover"}:
            raise ValueError("invalid retained restore action")
        manager = self.retained_restores()
        record = manager.authenticate(identifier, token)
        with self.lock:
            if self.busy:
                raise ValueError("another host operation is in progress")
            self.busy = True
        def run():
            try:
                if action == "activate":
                    if manager.read(identifier)["phase"] == "allocated":
                        manager.prepare(identifier, token, for_activation=True)
                    manager.activate(identifier, token)
                elif action == "prepare":
                    manager.prepare(identifier, token)
                else:
                    manager.recover(identifier, token)
            except (OSError, ValueError, RuntimeError, subprocess.SubprocessError):
                # The private root transaction and marker remain authoritative.
                # No exception text or backend configuration enters public logs.
                try:
                    manager.interrupted(identifier)
                except (OSError, ValueError, RuntimeError):
                    pass
            finally:
                with self.lock:
                    self.busy = False
        return manager.public(record), lambda: threading.Thread(target=run, daemon=True).start()

    def controller_handoffs(self, module):
        with self.controller_handoff_factory_lock:
            if self.controller_handoff_service is None:
                product = load_script('orbis-host-recovery-admission.py', 'orbis_controller_handoff_admission')
                peer = load_script('orbis-host-credential-peer.py', 'orbis_controller_handoff_peer')
                provider = module.ControllerProvider(self, product, peer, boot_id)
                self.controller_handoff_service = module.ControllerHandoff(
                    self, provider, product.C.json_body, write_private)
            return self.controller_handoff_service

    def credential_request(self, connection, operation, data):
        with self.credential_factory_lock:
            if self.credential_service is None:
                module = load_script('orbis-host-credential-service.py', 'orbis_host_credential_service')
                self.credential_peer_module = load_script('orbis-host-credential-peer.py', 'orbis_host_credential_peer')
                # An existing admission, even malformed or aliased, never
                # downgrades to bootstrap. Bootstrap independently requires the
                # Root empty-target birth receipt and current enrolled peer.
                if os.path.lexists(self.state_dir / module.CONFIG_NAME):
                    factory = module.CredentialService
                else:
                    existing = load_script('orbis-host-existing-ownership.py', 'orbis_host_existing_ownership')
                    if existing.present(self):
                        factory = existing.ExistingService
                    else:
                        bootstrap = load_script('orbis-host-ownership-bootstrap.py', 'orbis_host_ownership_bootstrap')
                        factory = bootstrap.BootstrapService
                self.credential_service = factory(self,
                    enrollment=lambda: installed_manifest(self.root, self.context))
        return self.credential_service.request(connection, operation, data, peer_module=self.credential_peer_module)

    def require_idle_core(self) -> None:
        self.require_restart_clear()
        self._require_idle_core_jobs()

    def require_credential_idle(self, guard):
        if (not isinstance(guard, HOST.CREDENTIAL_FENCE._Guard) or guard._host.LOCK_DESCRIPTOR is not HOST.LOCK_DESCRIPTOR
                or guard._host.AUTHORITY is not HOST.AUTHORITY
                or guard._root != self.root or guard._context != self.context):
            raise ValueError('Credential host ownership could not be verified')
        guard.read()  # Verify this live, opaque guard still holds the shared locks.
        if getattr(self, 'credentials_only', False) is True:
            return self.require_credential_role_idle()
        self._require_restart_job_clear()
        self._require_idle_core_jobs()

    def require_credential_role_idle(self):
        # A credential request cannot reconcile an old reboot/update or create
        # overlay directories as a side effect of checking administrative jobs.
        if self.busy or self.maintenance_file.exists() or self.maintenance_file.is_symlink():
            raise ValueError('Host maintenance must finish before changing account security')
        records = ((self.restart_job_file, 'orbis.restart-job.v1', {'complete'}),
                   (self.package_job_file, 'orbis.package-job.v1', {'complete'}),
                   (self.job_file, 'orbis.host-service-job.v1', {'complete', 'rolled-back', 'failed'}))
        for file, schema, terminal in records:
            value = read_private(file)
            if value is None:
                continue
            identifier = value.get('id')
            if (value.get('schema') != schema or type(identifier) is not str
                    or type(value.get('state')) is not str or value['state'] not in terminal
                    or value.get('overlayId') is not None):
                raise ValueError('An administrative operation requires separate review before changing account security')
            try:
                if str(uuid.UUID(identifier)) != identifier or uuid.UUID(identifier).version != 4:
                    raise ValueError()
            except (ValueError, AttributeError):
                raise ValueError('An administrative operation has invalid account security custody') from None

    def _require_idle_core_jobs(self):
        self.require_package_clear()
        if self.maintenance_file.exists() or self.maintenance_file.is_symlink():
            raise ValueError("host helper maintenance is in progress")
        if self.busy:
            raise ValueError("another host update is in progress")
        previous = read_private(self.job_file)
        if previous and previous.get("state") in {"running", "recovering", "interrupted"}:
            raise ValueError("finish or recover the current host update before changing release channels")
        self.require_core_overlay_clear(previous)

    def require_core_overlay_clear(self, previous):
        if previous and previous.get("overlayId"):
            overlay = self.core_overlays()
            if not overlay.settled(previous):
                raise ValueError("The previous update's maintenance route needs recovery before another core operation.")
            if previous.get("current", {}).get("tag") == "v0.9.13" and overlay.legacy_responder_pending(previous):
                raise ValueError("The previous update's temporary progress page is still closing. Try again shortly.")

    def controller_capture_identity(self, expected_id: str, expected_image: str, enrollment: dict) -> dict:
        template = ('{"id":{{json .Id}},"imageId":{{json .Image}},"imageReference":{{json .Config.Image}},'
                    '"project":{{json (index .Config.Labels "com.docker.compose.project")}},'
                    '"service":{{json (index .Config.Labels "com.docker.compose.service")}},'
                    '"workingDirectory":{{json (index .Config.Labels "com.docker.compose.project.working_dir")}},'
                    '"running":{{json .State.Running}},"restarting":{{json .State.Restarting}},"paused":{{json .State.Paused}},'
                    '"startedAt":{{json .State.StartedAt}},"health":{{if .State.Health}}{{json .State.Health.Status}}{{else}}"none"{{end}}}')
        result = HOST.docker(self.context, ["inspect", "--format", template, "runtipi"], self.root)
        if result.returncode or len(result.stdout) > 16384:
            raise ValueError("controller identity is unavailable")
        value = json.loads(result.stdout)
        retained = HOST.resolve_current_identity(self.root, self.context) if enrollment.get("schema") == HOST.IDENTITY.RETAINED_SCHEMA else None
        publication = retained.publication() if retained else enrollment
        expected_reference = retained.controller()["creationReference"] if retained else f"{PLAN.IMAGE}@{enrollment['digest']}"
        if (not isinstance(value, dict) or value.get("id") != expected_id or value.get("imageId") != expected_image
                or value.get("imageReference") != expected_reference
                or value.get("project") != "runtipi" or value.get("service") != "runtipi"
                or value.get("workingDirectory") != str(self.root) or value.get("running") is not True
                or value.get("restarting") is not False or value.get("paused") is not False or value.get("health") != "healthy"
                or not isinstance(value.get("startedAt"), str) or not 1 <= len(value["startedAt"]) <= 80):
            raise ValueError("controller identity is not healthy and enrolled")
        return {key: value[key] for key in ("id", "imageId", "imageReference", "project", "service", "startedAt")} | {
            "releaseTag": publication["tag"], "releaseDigest": publication["digest"]}

    def capture_controller_config(self, point_id: str, controller_id: str, image_id: str, fence_token=None) -> dict:
        if (not isinstance(point_id, str) or str(uuid.UUID(point_id)) != point_id or uuid.UUID(point_id).version != 4
                or not isinstance(controller_id, str) or not re.fullmatch(r"[a-f0-9]{64}", controller_id)
                or not isinstance(image_id, str) or not re.fullmatch(r"sha256:[a-f0-9]{64}", image_id)):
            raise ValueError("controller capture identity is invalid")
        if not self.lock.acquire(blocking=False):
            raise ValueError("another host operation is in progress")
        try:
            if fence_token is not None:
                record = self._verify_capture_fence(fence_token)
                if (point_id, controller_id, image_id) != (record["pointId"], record["controllerId"], record["imageId"]):
                    raise ValueError("controller capture fence binding changed")
                result = self._capture_controller_config_locked(point_id, controller_id, image_id)
                if result["configurationSetSha256"] != record["configurationSetSha256"]:
                    raise ValueError("controller capture fence configuration changed")
                return result
            with HOST.host_lock(self.root):
                return self._capture_controller_config_locked(point_id, controller_id, image_id)
        finally:
            self.lock.release()

    def _capture_fence_generation(self, capture):
        descriptor = {key: value for key, value in capture.items() if key != "configurationSetSha256"}
        descriptor["controller"] = {key: value for key, value in capture["controller"].items() if key != "startedAt"}
        descriptor["files"] = [{key: value for key, value in item.items() if key != "data"} for item in capture["files"]]
        return hashlib.sha256(b"orbis.controller-capture-generation.v1\n" + CONTROLLER_IDENTITY.canonical(descriptor)).hexdigest()

    def _verify_capture_fence(self, token, *, expired=False, stale=False):
        record = read_capture_job(HOST.capture_fence_path(self.root))
        keys = {"schema", "session", "tokenSha256", "rootSha256", "contextSha256", "pointId", "controllerId", "imageId",
                "configurationSetSha256", "preparationSha256", "stableGenerationSha256", "createdAt", "expiresAt"}
        modern = isinstance(record, dict) and record.get("schema") == "orbis.controller-capture-fence.v2"
        if (not CONTROLLER_IDENTITY.exact(record, keys | ({"captureContractSha256"} if modern else set()))
                or record["schema"] != ("orbis.controller-capture-fence.v2" if modern else "orbis.controller-capture-fence.v1")
                or modern and (type(record["captureContractSha256"]) is not str or not re.fullmatch(r"[a-f0-9]{64}", record["captureContractSha256"]))
                or type(token) is not str or not re.fullmatch(r"[a-f0-9]{64}", token)
                or type(record["tokenSha256"]) is not str or not re.fullmatch(r"[a-f0-9]{64}", record["tokenSha256"])
                or not secrets.compare_digest(record["tokenSha256"], hashlib.sha256(token.encode()).hexdigest())
                or record["rootSha256"] != hashlib.sha256(str(self.root).encode()).hexdigest()
                or record["contextSha256"] != hashlib.sha256(self.context.encode()).hexdigest()
                or (not stale and (record["session"] != self.capture_fence_session or self.capture_fence_fd is None))
                or type(record["createdAt"]) not in (int, float) or type(record["expiresAt"]) not in (int, float)
                or not record["createdAt"] <= record["expiresAt"] <= record["createdAt"] + CAPTURE_FENCE_MAX
                or (not expired and not record["createdAt"] <= time.time() < record["expiresAt"])):
            raise ValueError("controller capture fence is unavailable or requires reconciliation")
        if modern and not expired and not stale and record["captureContractSha256"] != self.time_machine_capability("capture")["contractSha256"]:
            raise ValueError("controller capture native contract changed")
        return record

    def time_machine_capability(self, kind):
        return TIME_MACHINE_CAPABILITIES.capability(kind, HOST.AUTHORITY)

    def capture_volumes(self, action, point_id, request):
        with self.lock:
            if not hasattr(self, '_volume_capture_service'):
                module = load_script('orbis-host-volume-service.py', 'orbis_volume_service_for_host')
                self._volume_capture_service = module.VolumeCaptureService(
                    self, host=HOST, capture=CAPTURE_AUTHORITY, read_fence=read_capture_job, fence_maximum=CAPTURE_FENCE_MAX)
            selected = self._volume_capture_service
        return selected.request(action, point_id, request)

    def acquire_capture_fence(self, request):
        keys = {"pointId", "controllerId", "imageId", "configurationSetSha256", "preparationSha256"}
        modern = isinstance(request, dict) and "captureContractSha256" in request
        if (not CONTROLLER_IDENTITY.exact(request, keys | {"clientKey"} | ({"captureContractSha256"} if modern else set()))
                or type(request["clientKey"]) is not str or not re.fullmatch(r"[a-f0-9]{64}", request["clientKey"])):
            raise ValueError("controller capture fence request is invalid")
        with self.lock:
            if modern and request["captureContractSha256"] != self.time_machine_capability("capture")["contractSha256"]:
                raise ValueError("controller capture native contract is unavailable")
            marker = HOST.capture_fence_path(self.root)
            if marker.exists() or marker.is_symlink():
                record = self._verify_capture_fence(request["clientKey"])
                if modern != (record["schema"] == "orbis.controller-capture-fence.v2") or (modern and record["captureContractSha256"] != request["captureContractSha256"]):
                    raise ValueError("controller capture retry contract changed")
                if any(record[key] != request[key] for key in keys):
                    raise ValueError("controller capture retry binding changed")
                current = self._capture_controller_config_locked(record["pointId"], record["controllerId"], record["imageId"])
                if current["configurationSetSha256"] != record["configurationSetSha256"]:
                    raise ValueError("controller capture retry configuration changed")
                return ({"version": 2, "token": request["clientKey"], "expiresAt": record["expiresAt"], "captureContractSha256": record["captureContractSha256"]}
                        if modern else {"version": 1, "token": request["clientKey"], "expiresAt": record["expiresAt"]})
            self.require_idle_core()
            marker_parent = marker.parent
            parent = marker_parent.lstat()
            if (not stat.S_ISDIR(parent.st_mode) or parent.st_uid != os.geteuid()
                    or stat.S_IMODE(parent.st_mode) & 0o022 or marker_parent.resolve(strict=True) != marker_parent):
                raise ValueError("controller capture marker directory is not protected")
            prepared = self.prepared_capture
            if (not isinstance(prepared, dict) or prepared.get("expiresAt", 0) <= time.time()
                    or any(prepared.get(key) != request[key] for key in keys)):
                raise ValueError("controller publication must be independently prepared before fencing")
            descriptors = HOST.AUTHORITY.LAYOUT.open_locks(self.root)
            descriptor = descriptors[0]
            try:
                details = os.fstat(descriptor)
                if (not stat.S_ISREG(details.st_mode) or details.st_uid != os.geteuid() or details.st_nlink != 1
                        or stat.S_IMODE(details.st_mode) & 0o077):
                    raise ValueError("controller capture lock is not protected")
                HOST.fcntl.flock(descriptor, HOST.fcntl.LOCK_EX | HOST.fcntl.LOCK_NB)
                HOST.require_no_capture_fence(self.root)
                current = self._capture_controller_config_locked(request["pointId"], request["controllerId"], request["imageId"])
                if current["configurationSetSha256"] != request["configurationSetSha256"]:
                    raise ValueError("controller configuration changed before fencing")
                token = request["clientKey"]
                now = time.time()
                record = {"schema": "orbis.controller-capture-fence.v1", "session": self.capture_fence_session,
                          "tokenSha256": hashlib.sha256(token.encode()).hexdigest(),
                          "rootSha256": hashlib.sha256(str(self.root).encode()).hexdigest(),
                          "contextSha256": hashlib.sha256(self.context.encode()).hexdigest(),
                          **{key: request[key] for key in keys}, "stableGenerationSha256": self._capture_fence_generation(current),
                          "createdAt": now, "expiresAt": now + CAPTURE_FENCE_TTL}
                if modern:
                    record.update(schema="orbis.controller-capture-fence.v2", captureContractSha256=request["captureContractSha256"])
                file = HOST.capture_fence_path(self.root)
                fd = os.open(file, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
                try:
                    body = CONTROLLER_IDENTITY.canonical(record)
                    with os.fdopen(fd, "wb") as stream:
                        stream.write(body)
                        stream.flush()
                        os.fsync(stream.fileno())
                    self._sync_capture_fence_directory()
                except BaseException:
                    # Keep an ambiguous durable marker fail-closed for explicit reconciliation.
                    raise
                self.capture_fence_fd = descriptor
                self.capture_fence_companions = descriptors[1:]
                descriptor = None
                self.prepared_capture = None
                return ({"version": 2, "token": token, "expiresAt": record["expiresAt"], "captureContractSha256": record["captureContractSha256"]}
                        if modern else {"version": 1, "token": token, "expiresAt": record["expiresAt"]})
            finally:
                if descriptor is not None:
                    for item in reversed(descriptors):
                        os.close(item)

    def _sync_capture_fence_directory(self):
        descriptor = os.open(HOST.capture_fence_path(self.root).parent, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        try:
            os.fsync(descriptor)
        finally:
            os.close(descriptor)

    def maintain_capture_fence(self, action, token, expected=None):
        if action not in {"renew", "release", "reconcile"}:
            raise ValueError("controller capture fence action is invalid")
        bindings = {"pointId", "controllerId", "imageId", "configurationSetSha256", "preparationSha256"}
        if expected is not None and (not CONTROLLER_IDENTITY.exact(expected, bindings)
                                     or any(type(value) is not str for value in expected.values())):
            raise ValueError("controller capture recovery binding is invalid")
        with self.lock:
            marker = HOST.capture_fence_path(self.root)
            if action in {"release", "reconcile"} and not marker.exists() and not marker.is_symlink() and self.capture_fence_fd is None:
                if type(token) is not str or not re.fullmatch(r"[a-f0-9]{64}", token):
                    raise ValueError("controller capture key is invalid")
                return {"version": 1, "released": True}
            record = self._verify_capture_fence(token, expired=action != "renew", stale=action == "reconcile")
            if expected is not None and any(record[key] != expected[key] for key in bindings):
                raise ValueError("controller capture recovery binding changed")
            if action == "reconcile" and record["session"] == self.capture_fence_session:
                raise ValueError("a current capture must release its own fence")
            descriptor = None
            descriptors = []
            try:
                if action == "reconcile":
                    descriptors = HOST.AUTHORITY.LAYOUT.open_locks(self.root, create=False)
                    descriptor = descriptors[0]
                current = self._capture_controller_config_locked(record["pointId"], record["controllerId"], record["imageId"])
                if current["configurationSetSha256"] != record["configurationSetSha256"]:
                    if (expected is None or action == "renew"
                            or self._capture_fence_generation(current) != record["stableGenerationSha256"]):
                        raise ValueError("controller capture configuration changed; local reconciliation is required")
                if action == "renew":
                    record["expiresAt"] = min(time.time() + CAPTURE_FENCE_TTL, record["createdAt"] + CAPTURE_FENCE_MAX)
                    if record["expiresAt"] <= time.time():
                        raise ValueError("controller capture fence duration exhausted")
                    write_private(HOST.capture_fence_path(self.root), record)
                    return {"version": 1, "expiresAt": record["expiresAt"]}
                HOST.capture_fence_path(self.root).unlink()
                self._sync_capture_fence_directory()
                if self.capture_fence_fd is not None:
                    os.close(self.capture_fence_fd)
                    self.capture_fence_fd = None
                    for item in reversed(self.capture_fence_companions):
                        os.close(item)
                    self.capture_fence_companions = []
                return {"version": 1, "released": True}
            finally:
                if descriptor is not None:
                    for item in reversed(descriptors):
                        os.close(item)

    def publication_image(self, image_id: str, platform=None) -> dict:
        deadline = time.monotonic() + 15
        outer_deadline = HOST.CAPTURE_READ_DEADLINE.get()
        token = HOST.CAPTURE_READ_DEADLINE.set(min(deadline, outer_deadline) if outer_deadline is not None else deadline)
        try:
            arguments = ["image", "inspect"]
            if platform is not None:
                platform = CONTROLLER_IDENTITY.platform_identity(platform, selectable=True)
                arguments += ["--platform", "/".join(platform[key] for key in ("os", "architecture", "variant") if key in platform)]
            arguments += ["--format", "{{json .}}", image_id]
            result = HOST.docker(self.context, arguments, self.root)
            if result.returncode or len(result.stdout.encode()) > CONTROLLER_IDENTITY.METADATA_BYTES:
                raise ValueError("controller image is unavailable")
            value = CONTROLLER_IDENTITY.metadata(result.stdout.encode())
            if (not isinstance(value.get("Id"), str) or not PLAN.DIGEST.fullmatch(value["Id"])
                    or (platform is None and value["Id"] != image_id) or not isinstance(value.get("Config"), dict)):
                raise ValueError("controller image identity changed")
            if platform is not None:
                observed = {"os": value.get("Os"), "architecture": value.get("Architecture")}
                if value.get("Variant"):
                    observed["variant"] = value["Variant"]
                if observed != platform:
                    raise ValueError("controller image platform changed")
            return {key: value.get(key) for key in ("Id", "RepoDigests", "Os", "Architecture", "Variant", "RootFS", "Manifests")} | {
                "Labels": value["Config"].get("Labels")}
        finally:
            HOST.CAPTURE_READ_DEADLINE.reset(token)

    def _prepare_retained_publication(self, request, before, cancelled):
        body = HOST.enrollment_bytes(self.root)
        with HOST.AUTHORITY.current(self.root, self.context, body) as (descriptor, authority, proof_bytes):
            resolved = HOST.resolve_current_identity(self.root, self.context)
            if resolved.controller() != before["retainedIdentity"]:
                raise ValueError("retained publication authority changed")
            proof = CONTROLLER_IDENTITY.metadata(proof_bytes, byte_limit=CONTROLLER_IDENTITY.PROOF_WIRE_BYTES,
                    string_limit=4 * ((CONTROLLER_IDENTITY.METADATA_BYTES + 2) // 3))
            CONTROLLER_IDENTITY.verify_publication_proof(resolved.publication(), proof)
            after = self._capture_controller_config_locked(request["pointId"], request["controllerId"], request["imageId"])
            if after != before or (cancelled is not None and cancelled()):
                raise ValueError("retained controller changed during publication preparation")
            receipt = {"version": 2, "pointId": request["pointId"], "controller": before["controller"],
                       "rootIdentity": before["rootIdentity"], "configurationSetSha256": before["configurationSetSha256"],
                       "retainedIdentity": resolved.controller(), "proof": proof}
            receipt["preparationSha256"] = hashlib.sha256(
                b"orbis.controller-publication-capture.v2\n" + CONTROLLER_IDENTITY.canonical(receipt)).hexdigest()
            if len(CONTROLLER_IDENTITY.canonical(receipt)) > CONTROLLER_IDENTITY.PROOF_WIRE_BYTES:
                raise ValueError("retained publication receipt exceeds its limit")
            CAPTURE_AUTHORITY.capture_preparation(self.state_dir, self.root, self.context, before, receipt)
            self.prepared_capture = {key: request[key] for key in request} | {
                "preparationSha256": receipt["preparationSha256"], "expiresAt": time.time() + CAPTURE_FENCE_MAX}
        return receipt

    def prepare_controller_proxy_identity(self, point_id, request):
        CAPTURE_AUTHORITY.point_id(point_id)
        keys = {"token", "configurationSetSha256", "preparationSha256", "publicationProofSha256"}
        if (not CONTROLLER_IDENTITY.exact(request, keys)
                or any(type(value) is not str or not re.fullmatch(r"[a-f0-9]{64}", value) for value in request.values())):
            raise ValueError("proxy identity capture binding is invalid")
        with self.lock:
            fence = self._verify_capture_fence(request["token"])
            prepared = CAPTURE_AUTHORITY.load_preparation(self.state_dir, point_id)
            if (fence["pointId"] != point_id or prepared["rootSha256"] != hashlib.sha256(str(self.root).encode()).hexdigest()
                    or prepared["contextSha256"] != hashlib.sha256(self.context.encode()).hexdigest()
                    or request["configurationSetSha256"] != fence["configurationSetSha256"]
                    or request["preparationSha256"] != fence["preparationSha256"]
                    or request["publicationProofSha256"] != hashlib.sha256(CONTROLLER_IDENTITY.canonical(prepared["publicationReceipt"])).hexdigest()):
                raise ValueError("proxy identity capture source changed")
            current = self._capture_controller_config_locked(point_id, fence["controllerId"], fence["imageId"])
            if current != prepared["configuration"]:
                raise ValueError("proxy identity capture configuration changed")
            proxy = CAPTURE_AUTHORITY.prepare_proxy_policy(self.state_dir, point_id, request["token"], prepared, self.proxy_host_identity()["descriptor"])
            return {"version": 2, "pointId": point_id, "proxyHostIdentity": proxy["descriptor"],
                    "proxyPreparationSha256": hashlib.sha256(CONTROLLER_IDENTITY.canonical(proxy)).hexdigest()}

    def prepare_controller_app_runtime(self, point_id, request):
        if not isinstance(request, dict):
            raise ValueError("app runtime capture binding is invalid")
        with self.lock:
            fence = self._verify_capture_fence(request.get("token"))
            if fence["schema"] != "orbis.controller-capture-fence.v2":
                raise ValueError("app runtime requires an independently selected capture contract")
        proxy_response = self.prepare_controller_proxy_identity(point_id, request)
        with self.lock:
            prepared = CAPTURE_AUTHORITY.load_preparation(self.state_dir, point_id)
            proxy = CAPTURE_AUTHORITY.load_proxy_preparation(self.state_dir, point_id, prepared)
            try:
                app = CAPTURE_AUTHORITY.load_app_preparation(self.state_dir, point_id, prepared, proxy)
            except FileNotFoundError:
                app = None
            if app is not None:
                if app["tokenSha256"] != hashlib.sha256(request["token"].encode()).hexdigest():
                    raise ValueError("app runtime preparation owner changed")
                return {**proxy_response, "version": 3, **{key: app[key] for key in
                        ("appRuntimeSha256", "appRuntimeDaemonSha256", "appRuntimeBytes")}}
        # Inspection may use the entire bounded minute. Fence renewals retain
        # the service mutex while no daemon or filesystem writes occur here.
        observed = CAPTURE_AUTHORITY.APP.observe(self, prepared, HOST, point_id)
        bindings = CAPTURE_AUTHORITY.APP.observe_bindings(observed)
        with self.lock:
            fence = self._verify_capture_fence(request["token"])
            if (fence["pointId"] != point_id or CAPTURE_AUTHORITY.load_preparation(self.state_dir, point_id) != prepared
                    or self._capture_controller_config_locked(point_id, fence["controllerId"], fence["imageId"]) != prepared["configuration"]
                    or self.proxy_host_identity()["descriptor"] != proxy["descriptor"]):
                raise ValueError("app runtime source changed during independent observation")
            path = CAPTURE_AUTHORITY.directory(self.state_dir, point_id)
            try:
                original = CAPTURE_AUTHORITY.APP.validate(CAPTURE_AUTHORITY.APP.parse(
                    CAPTURE_AUTHORITY.read(path, "app-runtime.json", CAPTURE_AUTHORITY.APP.MAX_BYTES)),
                    CAPTURE_AUTHORITY.app_expectations(prepared, observed["daemonSha256"]))
            except FileNotFoundError:
                original = None
            if original is not None:
                left = {key: value for key, value in original.items() if key not in {"capturedAt", "sha256"}}
                right = {key: value for key, value in observed.items() if key not in {"capturedAt", "sha256"}}
                if left != right:
                    raise ValueError("immutable app preparation differs from its observed source")
                observed = original
            app = CAPTURE_AUTHORITY.prepare_app_policy(self.state_dir, point_id, request["token"], prepared, proxy, observed, bindings)
            return {**proxy_response, "version": 3, **{key: app[key] for key in
                    ("appRuntimeSha256", "appRuntimeDaemonSha256", "appRuntimeBytes")}}

    def controller_app_runtime_bytes(self, point_id, request):
        keys = {"token", "configurationSetSha256", "preparationSha256", "publicationProofSha256", "appRuntimeSha256"}
        if (not CONTROLLER_IDENTITY.exact(request, keys)
                or any(type(value) is not str or not re.fullmatch(r"[a-f0-9]{64}", value) for value in request.values())):
            raise ValueError("app runtime download binding is invalid")
        with self.lock:
            fence = self._verify_capture_fence(request["token"])
            prepared = CAPTURE_AUTHORITY.load_preparation(self.state_dir, point_id)
            app = CAPTURE_AUTHORITY.load_app_preparation(self.state_dir, point_id, prepared)
            if (fence["schema"] != "orbis.controller-capture-fence.v2" or fence["pointId"] != point_id or any(request[key] != app[key] for key in
                    ("configurationSetSha256", "preparationSha256", "publicationProofSha256", "appRuntimeSha256"))
                    or prepared["rootSha256"] != hashlib.sha256(str(self.root).encode()).hexdigest()
                    or prepared["contextSha256"] != hashlib.sha256(self.context.encode()).hexdigest()):
                raise ValueError("app runtime download source changed")
            return CAPTURE_AUTHORITY.app_runtime_bytes(self.state_dir, point_id, request["token"], prepared, request["appRuntimeSha256"])

    def finalize_controller_capture_authority(self, point_id, token, stream, length, *, proxy_policy=False, app_policy=False):
        if app_policy and not proxy_policy:
            raise ValueError("app capture requires the independent proxy policy")
        CAPTURE_AUTHORITY.point_id(point_id)
        if type(length) is not int or not 1 <= length <= CONTROLLER_IDENTITY.MAX_IMAGE_BYTES:
            raise ValueError("controller archive upload exceeds its limit")
        deadline = time.monotonic() + CAPTURE_AUTHORITY.MAX_SECONDS
        with self.lock:
            fence = self._verify_capture_fence(token)
            if fence["pointId"] != point_id or app_policy and fence["schema"] != "orbis.controller-capture-fence.v2":
                raise ValueError("controller archive point or capture contract differs from its protected fence")
            prepared = CAPTURE_AUTHORITY.load_preparation(self.state_dir, point_id)
            if (prepared["rootSha256"] != hashlib.sha256(str(self.root).encode()).hexdigest()
                    or prepared["contextSha256"] != hashlib.sha256(self.context.encode()).hexdigest()
                    or prepared["configuration"]["configurationSetSha256"] != fence["configurationSetSha256"]
                    or prepared["publicationReceipt"]["preparationSha256"] != fence["preparationSha256"]):
                raise ValueError("controller archive preparation binding changed")
            current = self._capture_controller_config_locked(point_id, fence["controllerId"], fence["imageId"])
            if current != prepared["configuration"]:
                raise ValueError("controller archive configuration differs from original root preparation")
            proxy_prepared = None
            if proxy_policy:
                proxy_prepared = CAPTURE_AUTHORITY.load_proxy_preparation(self.state_dir, point_id, prepared)
                if (proxy_prepared["tokenSha256"] != hashlib.sha256(token.encode()).hexdigest()
                        or self.proxy_host_identity()["descriptor"] != proxy_prepared["descriptor"]):
                    raise ValueError("proxy host identity changed before archive verification")
        path = CAPTURE_AUTHORITY.directory(self.state_dir, point_id)
        lock_fd = os.open(path / "finalize.lock", os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW, 0o600)
        temporary = None
        try:
            details = os.fstat(lock_fd)
            if (not stat.S_ISREG(details.st_mode) or details.st_uid != HOST.AUTHORITY.OWNER or details.st_nlink != 1
                    or stat.S_IMODE(details.st_mode) & 0o077):
                raise ValueError("controller archive finalize lock is not protected")
            HOST.fcntl.flock(lock_fd, HOST.fcntl.LOCK_EX | HOST.fcntl.LOCK_NB)
            space = os.statvfs(path)
            if space.f_bavail * space.f_frsize < length + 256 * 1024 * 1024:
                raise ValueError("controller archive staging requires free space and its host reserve")
            descriptor, name = tempfile.mkstemp(prefix=".controller-archive-", dir=path)
            temporary = Path(name)
            os.fchmod(descriptor, 0o600)
            with os.fdopen(descriptor, "wb") as output:
                remaining = length
                while remaining:
                    CAPTURE_AUTHORITY.checked_deadline(deadline)
                    block = stream.read(min(1024 * 1024, remaining))
                    if not block or len(block) > remaining:
                        raise ValueError("controller archive upload was truncated")
                    output.write(block)
                    remaining -= len(block)
                output.flush()
                os.fsync(output.fileno())
            receipt = prepared["publicationReceipt"]
            graph = CONTROLLER_IDENTITY.verify_publication_proof(receipt["proof"]["publication"], receipt["proof"])
            archive = CAPTURE_AUTHORITY.verify_archive(temporary, graph, deadline)
            proposed = CAPTURE_AUTHORITY.finalized_receipt(prepared, archive)
            app_prepared = None
            if app_policy:
                app_prepared = CAPTURE_AUTHORITY.load_app_preparation(self.state_dir, point_id, prepared, proxy_prepared)
                original = CAPTURE_AUTHORITY.APP.parse(CAPTURE_AUTHORITY.app_runtime_bytes(
                    self.state_dir, point_id, token, prepared, app_prepared["appRuntimeSha256"]))
                observed = CAPTURE_AUTHORITY.APP.observe(self, prepared, HOST, point_id)
                CAPTURE_AUTHORITY.APP.verify_quiesced(original, observed)
                if (hashlib.sha256(CONTROLLER_IDENTITY.canonical(CAPTURE_AUTHORITY.APP.observe_bindings(observed))).hexdigest()
                        != app_prepared["hostBindingsSha256"]):
                    raise ValueError("app host mount identity changed before sealing")
            # Upload/decompression run outside the service mutex so the owner can
            # renew its existing bounded capture lease. No active state changes.
            with self.lock:
                final_fence = self._verify_capture_fence(token)
                if any(final_fence[key] != fence[key] for key in ("pointId", "controllerId", "imageId", "configurationSetSha256", "preparationSha256")):
                    raise ValueError("controller archive fence changed during verification")
                current = self._capture_controller_config_locked(point_id, fence["controllerId"], fence["imageId"])
                if current != prepared["configuration"] or CAPTURE_AUTHORITY.load_preparation(self.state_dir, point_id) != prepared:
                    raise ValueError("controller archive preparation changed during verification")
                if proxy_policy and self.proxy_host_identity()["descriptor"] != proxy_prepared["descriptor"]:
                    raise ValueError("proxy host identity changed during archive verification")
                result = CAPTURE_AUTHORITY.commit_finalized(self.state_dir, point_id, token, prepared, proposed)
                if proxy_policy:
                    result = CAPTURE_AUTHORITY.commit_proxy_finalized(self.state_dir, point_id, token, prepared, proxy_prepared, result)
                return CAPTURE_AUTHORITY.commit_app_finalized(self.state_dir, point_id, token, prepared, app_prepared, result) if app_policy else result
        finally:
            if temporary is not None:
                temporary.unlink(missing_ok=True)
            os.close(lock_fd)

    def recover_controller_capture_authority(self, point_id, request, *, proxy_policy=False, app_policy=False):
        if app_policy and not proxy_policy:
            raise ValueError("app recovery requires the protected proxy policy")
        CAPTURE_AUTHORITY.point_id(point_id)
        keys = {"token", "configurationSetSha256", "preparationSha256", "publicationProofSha256"}
        if (not CONTROLLER_IDENTITY.exact(request, keys)
                or any(type(value) is not str or not re.fullmatch(r"[a-f0-9]{64}", value) for value in request.values())):
            raise ValueError("controller capture recovery binding is invalid")
        with self.lock:
            prepared = CAPTURE_AUTHORITY.load_preparation(self.state_dir, point_id)
            publication = prepared["publicationReceipt"]
            if (prepared["rootSha256"] != hashlib.sha256(str(self.root).encode()).hexdigest()
                    or prepared["contextSha256"] != hashlib.sha256(self.context.encode()).hexdigest()
                    or request["configurationSetSha256"] != prepared["configuration"]["configurationSetSha256"]
                    or request["preparationSha256"] != publication["preparationSha256"]
                    or request["publicationProofSha256"] != hashlib.sha256(CONTROLLER_IDENTITY.canonical(publication)).hexdigest()):
                raise ValueError("controller capture recovery origin changed")
            if proxy_policy:
                proxy = CAPTURE_AUTHORITY.load_proxy_preparation(self.state_dir, point_id, prepared)
                if proxy["tokenSha256"] != hashlib.sha256(request["token"].encode()).hexdigest():
                    raise ValueError("proxy identity capture recovery token changed")
                if app_policy:
                    app = CAPTURE_AUTHORITY.load_app_preparation(self.state_dir, point_id, prepared, proxy)
                    if app["tokenSha256"] != hashlib.sha256(request["token"].encode()).hexdigest():
                        raise ValueError("app runtime recovery token changed")
                    try:
                        origin = CAPTURE_AUTHORITY.load_app_origin(self.state_dir, self.root, self.context, point_id)
                    except FileNotFoundError:
                        try:
                            CAPTURE_AUTHORITY.load_origin(self.state_dir, self.root, self.context, point_id)
                        except FileNotFoundError:
                            fence = self._verify_capture_fence(request["token"], expired=True, stale=True)
                            if fence["pointId"] != point_id:
                                raise ValueError("app runtime recovery point changed")
                            return {"version": 3, "state": "prepared"}
                        return {"version": 3, "state": "verified-uncommitted"}
                    return {"version": 3, "state": "finalized", "authority": json.loads(origin.authority_bytes)}
                try:
                    origin = CAPTURE_AUTHORITY.load_proxy_origin(self.state_dir, self.root, self.context, point_id)
                except FileNotFoundError:
                    try:
                        CAPTURE_AUTHORITY.load_finalization(self.state_dir, point_id, request["token"], prepared)
                        CAPTURE_AUTHORITY.load_origin(self.state_dir, self.root, self.context, point_id)
                    except FileNotFoundError:
                        fence = self._verify_capture_fence(request["token"], expired=True, stale=True)
                        if fence["pointId"] != point_id:
                            raise ValueError("proxy identity capture recovery point changed")
                        return {"version": 2, "state": "prepared"}
                    return {"version": 2, "state": "verified-uncommitted"}
                return {"version": 2, "state": "finalized", "authority": json.loads(origin.authority_bytes)}
            try:
                plan = CAPTURE_AUTHORITY.load_finalization(self.state_dir, point_id, request["token"], prepared)
            except FileNotFoundError:
                fence = self._verify_capture_fence(request["token"], expired=True, stale=True)
                if fence["pointId"] != point_id:
                    raise ValueError("controller capture recovery point changed")
                return {"version": 1, "state": "prepared"}
            path = CAPTURE_AUTHORITY.directory(self.state_dir, point_id)
            try:
                final = CAPTURE_AUTHORITY.read(path, "finalized.json", CAPTURE_AUTHORITY.RECEIPT_LIMIT)
            except FileNotFoundError:
                return {"version": 1, "state": "verified-uncommitted"}
            if final != CONTROLLER_IDENTITY.canonical(plan["authority"]):
                raise ValueError("controller capture committed authority changed")
            origin = CAPTURE_AUTHORITY.load_origin(self.state_dir, self.root, self.context, point_id)
            return {"version": 1, "state": "finalized", "authority": json.loads(origin.authority_bytes)}

    def prepare_controller_publication(self, request: dict, cancelled=None) -> dict:
        deadline = time.monotonic() + 150
        if (not CONTROLLER_IDENTITY.exact(request, {"pointId", "controllerId", "imageId", "configurationSetSha256"})
                or not isinstance(request["pointId"], str) or str(uuid.UUID(request["pointId"])) != request["pointId"]
                or uuid.UUID(request["pointId"]).version != 4
                or not isinstance(request["controllerId"], str) or not re.fullmatch(r"[a-f0-9]{64}", request["controllerId"])
                or not isinstance(request["imageId"], str) or not PLAN.DIGEST.fullmatch(request["imageId"])
                or not isinstance(request["configurationSetSha256"], str)
                or not re.fullmatch(r"[a-f0-9]{64}", request["configurationSetSha256"])):
            raise ValueError("controller publication identity is invalid")
        if not self.lock.acquire(blocking=False):
            raise ValueError("another host operation is in progress")
        deadline_token = HOST.CAPTURE_READ_DEADLINE.set(deadline)
        try:
            with HOST.host_lock(self.root):
                before = self._capture_controller_config_locked(request["pointId"], request["controllerId"], request["imageId"])
                if before["configurationSetSha256"] != request["configurationSetSha256"]:
                    raise ValueError("controller configuration changed")
                if before["version"] == 2:
                    return self._prepare_retained_publication(request, before, cancelled)
                local = self.publication_image(request["imageId"])
                controller = before["controller"]
                labels = local.get("Labels")
                digests = local.get("RepoDigests")
                if (not isinstance(labels, dict) or not isinstance(digests, list) or len(digests) > 256
                        or controller["imageReference"] not in digests
                        or labels.get("org.opencontainers.image.source") != CONTROLLER_IDENTITY.SOURCE
                        or labels.get("org.opencontainers.image.version") != controller["releaseTag"]):
                    raise ValueError("controller image is not the enrolled publication")
                expected = {"schema": "orbis.release.v1", "image": PLAN.IMAGE, "tag": controller["releaseTag"],
                            "commit": labels.get("org.opencontainers.image.revision"), "digest": controller["releaseDigest"],
                            "runtipiCompatibility": "4.10.1"}
                if "io.orbis.installation-protocol" in labels:
                    expected["installationProtocol"] = labels["io.orbis.installation-protocol"]
                expected = CONTROLLER_IDENTITY.release_identity(expected)
                platform = {"os": local.get("Os"), "architecture": local.get("Architecture")}
                if local.get("Variant"):
                    platform["variant"] = local["Variant"]
                platform = CONTROLLER_IDENTITY.platform_identity(platform, selectable=True)
                proof = CONTROLLER_IDENTITY.produce_bounded_publication(
                    controller["releaseTag"], platform, cancelled,
                    timeout_seconds=min(CONTROLLER_IDENTITY.PRODUCER_TIMEOUT_SECONDS, deadline - time.monotonic() - 60))
                verified = CONTROLLER_IDENTITY.verify_publication_proof(expected, proof)
                if json.loads(verified.platform_bytes) != platform:
                    raise ValueError("published platform differs from the controller")
                manifests = local.get("Manifests")
                if manifests is not None and (not isinstance(manifests, list) or len(manifests) > 256):
                    raise ValueError("controller platform identity is unavailable")
                selected = None
                if manifests:
                    matches = []
                    for item in manifests:
                        if not isinstance(item, dict) or item.get("Kind") != "image" or item.get("Available") is not True:
                            continue
                        descriptor = item.get("Descriptor")
                        image_data = item.get("ImageData")
                        if not isinstance(descriptor, dict) or (image_data is not None and not isinstance(image_data, dict)):
                            raise ValueError("controller platform observation is invalid")
                        described = descriptor.get("platform")
                        observed = (image_data or {}).get("Platform")
                        if described is None and observed is None:
                            raise ValueError("controller platform observation is absent")
                        if described is not None:
                            described = CONTROLLER_IDENTITY.platform_identity(described, selectable=False)
                        if observed is not None:
                            observed = CONTROLLER_IDENTITY.platform_identity(observed, selectable=False)
                        if described is not None and observed is not None and described != observed:
                            raise ValueError("controller platform observations disagree")
                        if (described or observed) == platform:
                            matches.append(item)
                    if len(matches) != 1 or matches[0]["Descriptor"].get("digest") != verified.manifest_digest:
                        raise ValueError("controller platform differs from publication")
                elif request["imageId"] != verified.config_digest:
                    selected = self.publication_image(request["imageId"], platform)
                    if (selected["Id"] != verified.manifest_digest or selected["Labels"] != local["Labels"]
                            or selected["RootFS"] != local["RootFS"]):
                        raise ValueError("controller platform differs from publication")
                if (not isinstance(local.get("RootFS"), dict) or local["RootFS"].get("Type") != "layers"
                        or local["RootFS"].get("Layers") != list(verified.rootfs_diff_ids)):
                    raise ValueError("controller rootfs differs from publication")
                after = self._capture_controller_config_locked(request["pointId"], request["controllerId"], request["imageId"])
                if (before != after or self.publication_image(request["imageId"]) != local
                        or (selected is not None and self.publication_image(request["imageId"], platform) != selected)
                        or time.monotonic() >= deadline or (cancelled is not None and cancelled())):
                    raise ValueError("controller changed during publication preparation")
                receipt = {"version": 1, "pointId": request["pointId"], "controller": before["controller"],
                           "rootIdentity": before["rootIdentity"], "configurationSetSha256": before["configurationSetSha256"],
                           "proof": proof}
                receipt["preparationSha256"] = hashlib.sha256(
                    b"orbis.controller-publication-capture.v1\n" + CONTROLLER_IDENTITY.canonical(receipt)).hexdigest()
                if len(CONTROLLER_IDENTITY.canonical(receipt)) > CONTROLLER_IDENTITY.PROOF_WIRE_BYTES:
                    raise ValueError("controller publication receipt exceeds its limit")
                CAPTURE_AUTHORITY.capture_preparation(self.state_dir, self.root, self.context, before, receipt)
                self.prepared_capture = {key: request[key] for key in request} | {
                    "preparationSha256": receipt["preparationSha256"], "expiresAt": time.time() + 120}
                return receipt
        finally:
            HOST.CAPTURE_READ_DEADLINE.reset(deadline_token)
            self.lock.release()

    def _capture_controller_config_locked(self, point_id: str, controller_id: str, image_id: str) -> dict:
        deadline = time.monotonic() + 15
        outer_deadline = HOST.CAPTURE_READ_DEADLINE.get()
        token = HOST.CAPTURE_READ_DEADLINE.set(min(deadline, outer_deadline) if outer_deadline is not None else deadline)
        try:
            self.require_controller_capture_idle()
            with controller_config_files(self.root) as (root_identity, files, enrollment):
                hashes = {item["path"]: item.get("sha256") for item in files if item["path"] != "orbis-host-compose.yml" or item["present"]}
                retained = None
                if isinstance(enrollment, dict) and enrollment.get("schema") == HOST.IDENTITY.RETAINED_SCHEMA:
                    retained = HOST.resolve_current_identity(self.root, self.context)
                    if enrollment.get("files") != hashes:
                        raise ValueError("retained configuration changed")
                if retained is None and (not isinstance(enrollment, dict) or set(enrollment) != {"schema", "root", "dockerContext", "tag", "digest", "files"}
                        or enrollment.get("schema") != "orbis.host.v1" or enrollment.get("root") != str(self.root)
                        or enrollment.get("dockerContext") != self.context or enrollment.get("files") != hashes
                        or not isinstance(enrollment.get("tag"), str) or not PLAN.TAG.fullmatch(enrollment["tag"])
                        or not isinstance(enrollment.get("digest"), str) or not PLAN.DIGEST.fullmatch(enrollment["digest"])):
                    raise ValueError("controller configuration is not enrolled")
                before = self.controller_capture_identity(controller_id, image_id, enrollment)
                self.require_controller_capture_idle()
                after = self.controller_capture_identity(controller_id, image_id, enrollment)
                if before != after:
                    raise ValueError("controller identity changed")
                descriptor = {"version": 2 if retained else 1, "pointId": point_id, "controller": before, "rootIdentity": root_identity,
                              "files": [{key: value for key, value in item.items() if key != "data"} for item in files]}
                if retained:
                    latest = HOST.resolve_current_identity(self.root, self.context)
                    if latest != retained:
                        raise ValueError("retained authority changed during configuration capture")
                    descriptor["retainedIdentity"] = retained.controller()
                domain = b"orbis.controller-config.v2\n" if retained else b"orbis.controller-config.v1\n"
                digest = hashlib.sha256(domain + json.dumps(descriptor, sort_keys=True, separators=(",", ":")).encode()).hexdigest()
                result = {**descriptor, "files": files, "configurationSetSha256": digest}
            return result
        finally:
            HOST.CAPTURE_READ_DEADLINE.reset(token)

    def require_controller_capture_idle(self) -> None:
        if self.busy or self.maintenance_file.exists() or self.maintenance_file.is_symlink():
            raise ValueError("another host operation is in progress")
        for file, settled in ((self.job_file, {"complete", "rolled-back", "failed"}),
                              (self.package_job_file, {"complete"}),
                              (self.restart_job_file, {"complete", "failed"})):
            job = read_capture_job(file)
            if job is not None and job.get("state") not in settled:
                raise ValueError("another host operation requires completion or recovery")

    def select_channel(self, channel: str, revision: str, acknowledge_nightly: bool = False) -> dict:
        with self.lock:
            self.require_idle_core()
            self.require_healthy_core()
            record = read_channel(self.root)
            if channel not in {"stable", "nightly"} or revision != record["revision"]:
                raise ValueError("the release channel changed; refresh before continuing")
            if channel == "nightly" and acknowledge_nightly is not True:
                raise ValueError("confirm the Nightly warning before enabling it")
            current = self.current_manifest()
            if channel == "stable" and not POLICY.is_stable_release_tag(current["tag"]):
                raise ValueError("install a reviewed Stable release before leaving Nightly")
            if channel != record["channel"]:
                save_channel(self.root, channel, str(uuid.uuid4()))
            return {"channel": read_channel(self.root)["channel"]}

    def validate_channel_plan(self, record: dict, current: dict, target: dict, return_to_stable: bool) -> None:
        if type(return_to_stable) is not bool:
            raise ValueError("the Stable return choice is invalid")
        if return_to_stable:
            if record["channel"] != "nightly" or not POLICY.is_stable_release_tag(target["tag"]) or target["tag"] != latest_stable_tag():
                raise ValueError("review the latest Stable release before leaving Nightly")
        elif not POLICY.release_allowed_on_channel(target["tag"], record["channel"]):
            raise ValueError("this release is not available on the selected update channel")
        order = POLICY.version_order(target["tag"], current["tag"])
        if order is None or order == 0:
            raise ValueError("choose a different published release")
        if order < 0 and not POLICY.downgrade_allowed_on_channel(target["tag"], current["tag"], record["channel"]):
            raise ValueError("Nightly downgrades are limited to the same version's beta revisions and earlier Stable releases")

    def reviewed_legacy_stable_return(self, current, target, return_to_stable):
        return (return_to_stable is True
                and tuple(target.get(key) for key in ('tag', 'commit', 'digest', 'runtipiCompatibility')) == LEGACY_STABLE_RELEASE
                and current['runtipiCompatibility'].removeprefix('v') == LEGACY_STABLE_RELEASE[-1]
                and target.get('installationProtocol') == PLAN.INSTALLATION_PROTOCOL)

    def complete_channel_change(self, job: dict) -> None:
        if not job.get("returnToStable"):
            return
        current = read_channel(self.root)
        committed = {"version": 1, "channel": "stable", "revision": job["id"]}
        if current == committed:
            return
        if current != job.get("channelState") or not POLICY.is_stable_release_tag(job["target"]["tag"]):
            raise ValueError("the release channel changed during installation; local recovery is required")
        save_channel(self.root, "stable", job["id"])

    def restart_status(self) -> dict:
        if not Path("/run/systemd/system").is_dir() or not os.access("/usr/bin/systemctl", os.X_OK):
            return {"available": False, "reason": "Server restart requires a systemd host.", "job": None}
        current_boot = boot_id()
        job = read_private(self.restart_job_file)
        if job:
            if (
                job.get("schema") != "orbis.restart-job.v1"
                or job.get("root") != str(self.root)
                or job.get("dockerContext") != self.context
                or job.get("state") not in {"restarting", "complete", "failed"}
                or not isinstance(job.get("id"), str)
                or not isinstance(job.get("bootId"), str)
                or not isinstance(job.get("createdAt"), (int, float))
            ):
                raise ValueError("server restart job is invalid")
            uuid.UUID(job["id"])
            uuid.UUID(job["bootId"])
            if job["state"] == "restarting" and job["bootId"] != current_boot:
                job.update(state="complete", finishedAt=time.time(), message="The server restarted and Orbis is reconnecting.")
                write_private(self.restart_job_file, job)
        return {
            "available": True,
            "rebootRequired": PACKAGES.reboot_required(),
            "job": {key: job.get(key) for key in ("id", "state", "createdAt", "finishedAt", "message")} if job else None,
        }

    def run_capture_mutation(self, work):
        with self.lock, HOST.host_lock(self.root):
            self.require_controller_capture_idle()
            return work()

    def require_capture_fence_clear(self) -> None:
        HOST.require_no_capture_fence(self.root)

    def require_restart_clear(self) -> None:
        self.require_capture_fence_clear()
        self._require_restart_job_clear()

    def _require_restart_job_clear(self):
        if not self.restart_job_file.exists() and not self.restart_job_file.is_symlink():
            return
        current = self.restart_status()
        if not current["available"]:
            raise ValueError(current["reason"])
        if (current.get("job") or {}).get("state") == "restarting":
            raise ValueError("the server is restarting; wait for it to reconnect")

    def require_power_ready(self, *, suspending=False, dashboard_restart=False) -> None:
        self.require_restart_clear()
        if not dashboard_restart:
            self.require_healthy_core(suspending=suspending)
        if not (suspending or dashboard_restart):
            self.require_package_clear()
        if self.maintenance_file.exists() or self.maintenance_file.is_symlink():
            raise ValueError("host helper maintenance is in progress")
        if self.busy:
            raise ValueError("another host update is in progress")
        core_job = read_private(self.job_file)
        if core_job and core_job.get("state") in {"running", "recovering", "interrupted"}:
            raise ValueError("resolve the Orbis core update before restarting the server")
        if dashboard_restart:
            return
        if suspending:
            # An OS refresh or an old package error doesn't affect the wake listener.
            # Keep Host available to any active package worker.
            if not os.access("/usr/bin/systemd-run", os.X_OK) or not Path("/run/systemd/system").is_dir():
                raise ValueError("The wake service requires systemd.")
            return
        state = self.restart_status()
        if not state["available"]:
            raise ValueError(state["reason"])

    def recovery_controller_id(self, *, restart=False) -> str:
        if not DISCOVERY.local_docker(self.root, self.context):
            raise ValueError("The dashboard must be on this host.")
        members = HOST._core_service_members(self.root, self.context)
        # The action addresses one dashboard by immutable ID, never a Compose
        # project. A stopped proxy retained for rollback is not a second
        # dashboard. Suspension checks the actual live proxy independently.
        if len(members["runtipi"]) == 1 and not HOST._ambiguous_core_compose(members, ("runtipi",)):
            row = members["runtipi"][0]
            if (row["Config"]["Labels"].get("com.docker.compose.project.working_dir") == str(self.root)
                    and HOST.CONTAINER_ID.fullmatch(row["Id"])
                    and row.get("State", {}).get("Status") in (("running", "exited", "restarting") if restart else ("running",))):
                return row["Id"]
        raise ValueError("Could not identify this Orbis dashboard.")

    def recovery_settings(self, data):
        if not isinstance(data, dict) or set(data) not in (set(), {'keepRunning'}, {'docker'}):
            raise ValueError("Invalid Sentinel settings.")
        with self.lock, HOST.host_lock(self.root):
            cli = load_script("orbis-host-cli.py", "sentinel_cli")
            groups = cli.app_inventory(self.context)
            path = self.state_dir / 'sentinel-shutdown.json'
            saved = cli.shutdown_policy(path)
            docker_path = self.state_dir / 'sentinel-docker.json'
            opted = cli.docker_policy(docker_path)
            if 'docker' in data:
                choice = data['docker']
                if (not isinstance(choice, dict) or set(choice) not in ({'powerKey'}, {'powerKey', 'name', 'ids'})
                        or not isinstance(choice['powerKey'], str) or not re.fullmatch('[a-f0-9]{64}', choice['powerKey'])):
                    raise ValueError('Invalid Docker app.')
                key = choice['powerKey']
                if 'ids' in choice:
                    opted[key] = {'ids': choice['ids'], 'name': choice['name']}
                    cli.validate_docker_policy(opted)
                    if set(cli.independent_states(choice['ids'], self.context)) != set(choice['ids']):
                        raise ValueError('Docker inventory changed.')
                else:
                    opted.pop(key, None)
                write_private(docker_path, opted)
            if 'keepRunning' in data:
                keep = cli.validate_exceptions(data['keepRunning'])
                if set(keep) - set(groups) - set(saved):
                    raise ValueError("App inventory changed.")
                write_private(path, {'keepRunning': keep})
                saved = keep
            return {'keepRunning': saved,
                    'stopDocker': [{'powerKey': key, 'name': app['name']} for key, app in opted.items()],
                    'apps': [
                {'urn': urn, 'running': any(state == 'running' for _, state in members)}
                for urn, members in sorted(groups.items())]}

    @contextmanager
    def dashboard_control_guard(self, action):
        suspending = action == "suspend"
        with ExitStack() as guard:
            # Retry only lock acquisition, never a submitted power operation.
            for attempt in range(11):
                try:
                    guard.enter_context(HOST.host_lock(self.root))
                    break
                except ValueError as error:
                    if not suspending or not isinstance(error.__cause__, BlockingIOError) or attempt == 10:
                        raise
                    time.sleep(.2)
            if action == 'restart-orbis':
                self.require_power_ready(dashboard_restart=True)
            else:
                if not suspending:
                    guard.enter_context(package_locks())
                self.require_power_ready(suspending=suspending)
            yield

    def interrupt_update(self, identifier):
        job = read_private(self.job_file)
        if (not isinstance(identifier, str) or str(uuid.UUID(identifier)) != identifier
                or not job or job.get('id') != identifier or not job.get('worker')
                or job.get('state') not in ('running', 'interrupted', 'recovering')):
            raise ValueError('The selected update is not active')

        def stop():
            try:
                # Progress can advance while Sentinel is returning the receipt.
                current = read_private(self.job_file)
                if not current or any(current.get(key) != job.get(key) for key in ('id', 'state', 'worker', 'current', 'target')):
                    return
                cli = load_script("orbis-host-cli.py", "orbis_interrupt_cli")
                cli.stop_update_workers(identifier, reconciliation=job['state'] != 'running')
                if current['state'] == 'running':
                    self.start_status_observation(current)
            except (OSError, ValueError, RuntimeError, subprocess.SubprocessError) as exc:
                print(f"Could not confirm update interruption ({type(exc).__name__})", file=sys.stderr)

        return {"jobId": identifier, "state": "accepted"}, lambda: threading.Thread(target=stop, daemon=True).start()

    def recovery_control(self, action: str) -> tuple[dict, Callable[[], None]]:
        if action in ("restart", "shutdown"):
            plan = self.restart_plan(action)
            return self.restart_apply(plan["planId"], action)
        if action not in ("suspend", "stop-orbis", "restart-orbis", "uninstall"):
            raise ValueError("Choose one recovery action.")
        identifier = str(uuid.uuid4())
        if action == "stop-orbis":
            # The existing CLI records the running apps and units for a later
            # bare "orbis" invocation. It must outlive this Host process.
            # Use the CLI shipped with this Host, even on upgrades where the
            # terminal command still points to a previous installation.
            command = Path(__file__).with_name("orbis-host-cli.py")
            if not command.is_file() or command.is_symlink() or command.stat().st_uid or command.stat().st_mode & 0o022:
                raise ValueError("Orbis could not verify the shutdown command.")
            subprocess.run(["/usr/bin/systemd-run", "--unit=orbis-stop-" + identifier, "--collect",
                            "--on-active=2s", "--timer-property=AccuracySec=1s", "/usr/bin/python3", "-I", "-B", str(command), "shutdown"],
                           capture_output=True, timeout=6, check=True)
            return {"jobId": identifier, "state": "accepted"}, lambda: None
        with self.lock, self.dashboard_control_guard(action):
            target = self.recovery_controller_id(restart=action == "restart-orbis")
            responder = None
            if action == "suspend":
                if not sentinel_component_status()["available"]:
                    raise ValueError("Sentinel must be available before suspending.")
                responder = self.core_overlays().prepare_suspend(identifier, target)
            self.busy = True

        def run():
            # Allow the dashboard to relay acceptance to the browser.
            time.sleep(1)
            with self.lock:
                self.busy = False
                try:
                    with self.dashboard_control_guard(action):
                        if self.recovery_controller_id(restart=action == "restart-orbis") != target:
                            raise ValueError("The dashboard changed.")
                        self.busy = True
                        docker = ["/usr/bin/docker", "--context", self.context]
                        if responder:
                            # Active app relays depend on Host even with the dashboard off.
                            relay = self.tailscale_tcp
                            park = (relay is not None and not relay.listeners and not relay.udp.listeners
                                    and (read_private(self.package_job_file) or {}).get('state') not in ('queued', 'running')
                                    and not self.tailnet_setup_lock.locked()
                                    and self.tailnet_setup['phase'] not in ('starting', 'installing', 'sign-in', 'connecting')
                                    and not (self._download and self._download[1]['state'] == 'downloading'))
                            subprocess.run(["/usr/bin/systemd-run", "--unit=orbis-sentinel-wake-" + identifier,
                                            "--collect", "--property=Type=exec", "--property=After=docker.service",
                                            "/usr/bin/python3", "-I", "-B", "-S", str(Path(__file__).with_name("orbis-host-maintenance-overlay.py")),
                                            str(os.getpid() if park else 0), self.context, target, responder], capture_output=True, timeout=8, check=True)
                        else:
                            operation = "restart" if action == "restart-orbis" else "stop"
                            subprocess.run([*docker, operation, "--time", "45", target], capture_output=True, timeout=60, check=True)
                        if action == "uninstall":
                            # Only the dashboard. Keep app containers, mounts, database,
                            # proxy, Host and Sentinel for independent recovery.
                            subprocess.run([*docker, "rm", target], capture_output=True, timeout=15, check=True)
                except (OSError, ValueError, RuntimeError, subprocess.SubprocessError):
                    if responder:
                        self.core_overlays().remove_suspend(responder)
                    print("Dashboard maintenance did not complete.", file=sys.stderr)
                finally:
                    self.busy = False

        return {"jobId": identifier, "state": "accepted"}, lambda: threading.Thread(target=run, daemon=True).start()

    def restart_plan(self, action="restart") -> dict:
        if action not in ("restart", "shutdown"):
            raise ValueError("Invalid power action.")
        with self.lock, HOST.host_lock(self.root), package_locks():
            self.require_power_ready()
            identifier = str(uuid.uuid4())
            created = time.time()
            record = {
                "schema": "orbis.restart-plan.v1", "id": identifier, "action": action,
                "root": str(self.root), "dockerContext": self.context,
                "bootId": boot_id(), "createdAt": created,
            }
            write_private(self.state_dir / f"restart-plan-{identifier}.json", record)
            return {"planId": identifier, "expiresAt": created + RESTART_PLAN_TTL_SECONDS, "rebootRequired": PACKAGES.reboot_required()}

    def restart_apply(self, plan_id: str, action="restart") -> tuple[dict, Callable[[], None]]:
        try:
            uuid.UUID(plan_id)
        except (TypeError, ValueError) as error:
            raise ValueError("restart plan ID is invalid") from error
        with self.lock, HOST.host_lock(self.root), package_locks():
            self.require_power_ready()
            file = self.state_dir / f"restart-plan-{plan_id}.json"
            plan = read_private(file)
            if (
                not plan or plan.get("schema") != "orbis.restart-plan.v1" or plan.get("id") != plan_id
                or action not in ("restart", "shutdown") or plan.get("action", "restart") != action
                or plan.get("root") != str(self.root) or plan.get("dockerContext") != self.context
                or plan.get("bootId") != boot_id() or "consumedAt" in plan
                or not plan_is_current(plan.get("createdAt"), RESTART_PLAN_TTL_SECONDS)
            ):
                raise ValueError("restart plan is missing, changed, expired, or already used; review a new restart")
            plan["consumedAt"] = time.time()
            write_private(file, plan)
            job = {
                "schema": "orbis.restart-job.v1", "id": plan_id, "root": str(self.root),
                "dockerContext": self.context, "bootId": plan["bootId"], "state": "restarting",
                "createdAt": time.time(), "message": "The server is restarting. Orbis will reconnect when it returns.",
            }
            if action == "shutdown":
                job["message"] = "The server is shutting down."
            write_private(self.restart_job_file, job)

        def run() -> None:
            try:
                with self.lock, HOST.host_lock(self.root), package_locks():
                    # Recheck after flushing the HTTP response, before requesting shutdown.
                    current = read_private(self.restart_job_file)
                    if not current or current.get("id") != plan_id or current.get("state") != "restarting" or current.get("bootId") != boot_id():
                        raise ValueError("server restart job changed")
                    self.require_package_clear()
                    self.require_healthy_core()
                    if self.maintenance_file.exists() or self.maintenance_file.is_symlink() or self.busy:
                        raise ValueError("another host operation is in progress")
                    core_job = read_private(self.job_file)
                    if core_job and core_job.get("state") in {"running", "recovering", "interrupted"}:
                        raise ValueError("an Orbis core update is in progress")
                    result = subprocess.run(["/usr/bin/systemctl", "poweroff" if action == "shutdown" else "reboot", "--no-block"], capture_output=True, text=True, timeout=10, check=False)
                    if result.returncode:
                        raise RuntimeError("systemd rejected the restart")
            except (OSError, ValueError, RuntimeError, subprocess.SubprocessError) as error:
                current = read_private(self.restart_job_file)
                if current and current.get("id") == plan_id and current.get("state") == "restarting":
                    if isinstance(error, subprocess.TimeoutExpired):
                        job["message"] = "The restart request could not be confirmed. Wait for the server to reconnect before starting another host operation."
                    else:
                        job.update(state="failed", finishedAt=time.time(), message="The server restart could not be requested. Review host operations before retrying.")
                    write_private(self.restart_job_file, job)

        return {"jobId": plan_id, "state": "restarting"}, lambda: threading.Thread(target=run, daemon=True).start()

    def require_package_clear(self) -> None:
        job = read_private(self.package_job_file)
        if job and job.get("state") in {"queued", "running", "failed", "interrupted"} and not (
            self.refresh_retryable(job) or self.smart_tools_retryable(job)
            or self.package_upgrade_preflight_retryable(job, self.state_dir, self.root)
        ):
            raise ValueError("resolve the host package transaction before changing the Orbis core")

    @classmethod
    def package_upgrade_preflight_retryable(cls, job: dict, state_dir: Path, root: Path) -> bool:
        if job.get("schema") != "orbis.package-job.v1" or job.get("state") != "failed":
            return False
        # The old worker used this exact record only when it failed while still queued.
        keys = {"schema", "id", "state", "message", "operationCount", "createdAt", "finishedAt"}
        legacy = job.keys() == keys and job.get("message") == "Package transaction needs local inspection before another update."
        marked = job.keys() == keys | {"preflightFailed"} and job.get("preflightFailed") is True
        if not (legacy or marked) or type(job["operationCount"]) is not int or job["operationCount"] < 1:
            return False
        try:
            identifier = uuid.UUID(job["id"])
            if identifier.version != 4 or str(identifier) != job["id"]:
                return False
            authority = HOST.AUTHORITY
            with (authority.protected_directory(state_dir) as state,
                  authority.protected_file(state, "package-job.json", 16384) as record,
                  authority.protected_file(state, f"package-plan-{identifier}.json", 512 * 1024) as reviewed):
                plan = json.loads(reviewed)
                if (json.loads(record) != job or not isinstance(plan, dict)
                        or plan.get("schema") != "orbis.package-plan.v1" or plan.get("id") != str(identifier)
                        or plan.get("root") != str(root) or not isinstance(plan.get("operations"), list)
                        or len(plan["operations"]) != job["operationCount"]
                        or not isinstance(plan.get("selected"), list) or not plan["selected"]
                        or not cls.package_worker_inactive(job)):
                    return False
                try:
                    os.stat(f"package-job-{identifier}.log", dir_fd=state, follow_symlinks=False)
                except FileNotFoundError:
                    if all(isinstance(row, dict) and "packageId" in row for row in plan["selected"]):
                        return PACKAGES.packagekit_supported()
                    return package_audit_clear()
        except (OSError, ValueError, TypeError, AttributeError, subprocess.SubprocessError):
            return False
        return False

    @classmethod
    def refresh_retryable(cls, job: dict) -> bool:
        if job.get("kind") != "refresh" or job.get("state") not in {"failed", "interrupted"}:
            return False
        return cls.package_worker_inactive(job)

    @staticmethod
    def package_worker_inactive(job: dict) -> bool:
        identifier = job.get("id")
        try:
            uuid.UUID(identifier)
            state = subprocess.run(["/usr/bin/systemctl", "show", "-p", "ActiveState", "--value", f"orbis-package-{identifier}.service"],
                                   capture_output=True, text=True, timeout=3, check=False)
            return state.returncode == 0 and state.stdout.strip() in {"inactive", "failed"}
        except (ValueError, TypeError, AttributeError, OSError, subprocess.SubprocessError):
            return False

    def require_healthy_core(self, *, suspending=False) -> None:
        current = self.status()
        if not (
            current["enrolled"]
            and current["imageMatches"]
            and current["coreState"] == "running"
            and (suspending or current["coreHealth"] == "healthy")
        ):
            raise ValueError("host package changes require a healthy enrolled Orbis core")

    def package_job_status(self) -> dict:
        job = read_private(self.package_job_file)
        if job and job.get("state") in {"queued", "running"}:
            if not isinstance(job.get("createdAt"), (int, float)):
                raise ValueError("package job record is invalid")
            if time.time() - job["createdAt"] <= 5:
                return {"available": True, "job": self.public_package_job(job)}
            identifier = job.get("id")
            if not isinstance(identifier, str):
                raise ValueError("package job record is invalid")
            uuid.UUID(identifier)
            unit = f"orbis-package-{identifier}.service"
            result = subprocess.run(
                ["/usr/bin/systemctl", "show", "-p", "ActiveState", "--value", unit],
                capture_output=True,
                text=True,
                timeout=3,
                check=False,
            )
            if result.returncode or result.stdout.strip() not in {"active", "activating"}:
                try:
                    with HOST.host_lock(self.root):
                        refreshed = read_private(self.package_job_file)
                        if refreshed and refreshed.get("id") == identifier and refreshed.get("state") in {"queued", "running"}:
                            refreshed["state"] = "interrupted"
                            refreshed["finishedAt"] = time.time()
                            refreshed["message"] = "The package worker stopped without recording completion. Inspect the host package manager locally."
                            write_private(self.package_job_file, refreshed)
                        job = refreshed
                except ValueError:
                    job = read_private(self.package_job_file)
        return {
            "available": True,
            "job": self.public_package_job(job)
            if job
            else None,
        }

    def package_job_details(self, job: dict) -> dict:
        identifier = job.get("id")
        if not isinstance(identifier, str):
            raise ValueError("package job identity is invalid")
        uuid.UUID(identifier)
        return {
            **{key: job.get(key) for key in PACKAGE_JOB_FIELDS},
            "output": terminal_tail(self.state_dir / f"package-job-{identifier}.log"),
        }

    def previous_package_output(self, refresh):
        # Older Hosts replaced the job on refresh. A log is evidence of a
        # transaction, never proof of success. Cache only its identity.
        cached = getattr(self, '_package_history', None)
        if cached is None or cached[0] != refresh:
            latest = None
            for path in self.state_dir.glob('package-job-*.log'):
                identifier = path.stem.removeprefix('package-job-')
                try:
                    if str(uuid.UUID(identifier)) != identifier or identifier == refresh:
                        continue
                    info = path.lstat()
                    if not stat.S_ISREG(info.st_mode) or not info.st_size or (latest and info.st_mtime_ns <= latest[0]):
                        continue
                    plan = self.read_core_operation_record(self.state_dir / f'package-plan-{identifier}.json')
                    if (plan.get('schema') == 'orbis.package-plan.v1' and plan.get('id') == identifier
                            and plan.get('root') == str(self.root) and plan.get('operations')):
                        latest = (info.st_mtime_ns, path)
                except (OSError, ValueError):
                    continue
            cached = self._package_history = (refresh, latest[1] if latest else None)
        if cached[1]:
            return terminal_tail(cached[1])

    def public_package_job(self, job: dict) -> dict:
        details = self.package_job_details(job)
        previous = job.get("lastUpdate")
        if (job.get("kind") == "refresh" and job.get("state") not in {"queued", "running"}
                and isinstance(previous, dict) and previous.get("state") == "complete"):
            try:
                details["lastUpdate"] = self.package_job_details(previous)
            except (ValueError, OSError):
                # A damaged historical log must not block the current transaction.
                pass
        if job.get('kind') == 'refresh' and job.get('state') == 'complete' and previous is None:
            try:
                output = self.previous_package_output(job['id'])
                if output and output['text']:
                    details['lastUpdateOutput'] = output
            except (OSError, ValueError):
                pass
        upgrade_preflight = self.package_upgrade_preflight_retryable(job, self.state_dir, self.root)
        return {
            **details,
            **({"kind": job["kind"]} if job.get("kind") in {"refresh", "smart-tools", "setup"} else {}),
            "rebootRequired": bool(job.get("rebootRequired")) and PACKAGES.reboot_required(),
            **({"retryable": True} if upgrade_preflight or self.smart_tools_retryable(job) else {}),
            **({"message": "The package review stopped before applying changes. Review packages again to retry."}
               if upgrade_preflight else {}),
        }

    @classmethod
    def smart_tools_retryable(cls, job: dict) -> bool:
        return (
            job.get("kind") in {"smart-tools", "setup"}
            and job.get("state") == "failed"
            and job.get("preflightFailed") is True
            and cls.package_worker_inactive(job)
        )

    def require_package_ready(self, allow_refresh_retry: bool = False) -> dict | None:
        self.require_restart_clear()
        self.require_healthy_core()
        if self.maintenance_file.exists() or self.maintenance_file.is_symlink():
            raise ValueError("host helper maintenance is in progress")
        if self.busy:
            raise ValueError("another host update is in progress")
        core_job = read_private(self.job_file)
        if core_job and core_job.get("state") in {"running", "recovering", "interrupted"}:
            raise ValueError("resolve the Orbis core update before changing host packages")
        package_job = self.package_job_status()["job"]
        if package_job and package_job.get("state") in {"queued", "running", "failed", "interrupted"} and not (
            (allow_refresh_retry and self.refresh_retryable(package_job)) or package_job.get("retryable") is True
        ):
            raise ValueError("resolve the previous host package transaction first")
        return package_job

    def require_smart_tools_ready(self) -> dict | None:
        job = self.require_package_ready()
        self.require_core_overlay_clear(read_private(self.job_file))
        try:
            self.drives.executable()
        except DRIVES.SmartToolsMissing:
            return job
        raise ValueError("smartmontools is already available. Refresh drive health.")

    def smart_tools_plan(self) -> dict:
        with self.lock, HOST.host_lock(self.root):
            self.require_smart_tools_ready()
            simulation = PACKAGES.simulate_smart_tools()
            plan_id = str(uuid.uuid4())
            created = time.time()
            write_private(self.state_dir / f"package-plan-{plan_id}.json", {
                "schema": "orbis.smart-tools-plan.v1", "id": plan_id, "root": str(self.root),
                "createdAt": created, **simulation,
            })
            return {"planId": plan_id, "createdAt": created, "expiresAt": created + PLAN_TTL_SECONDS, **simulation}

    def smart_tools_apply(self, plan_id: str) -> dict:
        if not isinstance(plan_id, str) or not re.fullmatch(r"[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}", plan_id):
            raise ValueError("Confirm one reviewed smartmontools installation.")
        with self.lock:
            with HOST.host_lock(self.root):
                previous = self.require_smart_tools_ready()
                plan = read_private(self.state_dir / f"package-plan-{plan_id}.json")
                if (
                    not plan
                    or plan.get("schema") != "orbis.smart-tools-plan.v1"
                    or plan.get("id") != plan_id
                    or plan.get("root") != str(self.root)
                    or not plan_is_current(plan.get("createdAt"), PLAN_TTL_SECONDS)
                    or (previous and previous.get("id") == plan_id)
                ):
                    raise ValueError("Review smartmontools again. The previous review is no longer valid.")
                write_private(self.package_job_file, {
                    "schema": "orbis.package-job.v1", "id": plan_id, "kind": "smart-tools",
                    "state": "queued", "createdAt": time.time(), "message": "Installing smartmontools.",
                })
            return self.launch_package_worker(plan_id)

    def start_tailnet_setup(self):
        with self.tailnet_setup_lock:
            if self.tailnet_setup['phase'] in ('starting', 'installing', 'sign-in', 'connecting'):
                return self.tailnet_setup
            self.tailnet_setup = {'phase': 'starting'}
            worker = threading.Thread(target=self._setup_tailnet, name='orbis-private-access', daemon=True)
            try:
                worker.start()
            except RuntimeError:
                self.tailnet_setup = {'phase': 'retry'}
            return self.tailnet_setup

    def _setup_tailnet(self):
        def progress(phase, **fields):
            with self.tailnet_setup_lock:
                self.tailnet_setup = {'phase': phase, **fields}

        try:
            with self.lock:
                self.require_package_ready()
                self.require_core_overlay_clear(read_private(self.job_file))
                if not DISCOVERY.local_docker(self.root, self.context):
                    raise ValueError('Private access requires a local Docker host')
                current = DISCOVERY.tailscale_status(self.root, self.context)
                if current['state'] == 'not-installed':
                    progress('installing')
                    installer = load_script('orbis-install-prerequisites.py', 'orbis_private_access_package')
                    installer.install_tailscale(self.context)
                elif current['state'] == 'unavailable' and current.get('nativeInstalled'):
                    subprocess.run(['/usr/bin/systemctl', 'start', 'tailscaled.service'], check=True,
                                   timeout=45, capture_output=True)
            # Never hold the Host transaction lock while waiting for a human.
            progress('connecting')
            current = DISCOVERY.tailscale_status(self.root, self.context)
            if current['state'] in ('needs-login', 'disconnected', 'key-expired'):
                DISCOVERY.dashboard_join_tailnet(progress)
            progress('connecting')
            with self.lock:
                self.require_package_ready()
                self.require_core_overlay_clear(read_private(self.job_file))
                result = DISCOVERY.tailscale_guided_setup(
                    self.root, self.context, requested=True,
                    enroll_apps=lambda *_: self.tailscale_enrollment.reconcile(requested=True))
            # Gateway publication, DNS and certificate provisioning can settle
            # independently. Finish the approved setup without another click.
            identity = DISCOVERY.native_node_identity(DISCOVERY.local_request) if not result.get('dashboardUrl') else None
            for delay in (2, 5, 10, 20, 30):
                if result.get('dashboardUrl') or result.get('dashboard') == 'conflict' or not identity:
                    break
                time.sleep(delay)
                with self.lock:
                    self.require_package_ready()
                    self.require_core_overlay_clear(read_private(self.job_file))
                    if DISCOVERY.native_node_identity(DISCOVERY.local_request) != identity:
                        break
                    result = DISCOVERY.tailscale_guided_setup(
                        self.root, self.context, requested=True,
                        enroll_apps=lambda *_: self.tailscale_enrollment.reconcile(requested=True))
            progress('ready' if result.get('dashboardUrl') else 'retry')
        except (OSError, ValueError, TypeError, RuntimeError, subprocess.SubprocessError, http.client.HTTPException):
            progress('retry')

    def package_setup(self) -> dict:
        with self.lock:
            self.require_package_ready()
            tools = PACKAGES.setup_tools()
            if not tools:
                raise ValueError("Update tools are already installed or managed by this host.")
            identifier = str(uuid.uuid4())
            created = time.time()
            write_private(self.state_dir / f"package-plan-{identifier}.json", {
                "schema": "orbis.package-setup.v1", "id": identifier, "root": str(self.root),
                "createdAt": created, "tools": tools[1],
            })
            return self.start_package_worker({
                "schema": "orbis.package-job.v1", "id": identifier, "kind": "setup", "state": "queued",
                "createdAt": created, "message": "Installing system update tools.",
            })

    def package_refresh(self) -> dict:
        with self.lock:
            previous = self.require_package_ready(allow_refresh_retry=True)
            if previous and previous.get("kind") == "refresh":
                previous = previous.get("lastUpdate")
            PACKAGES.package_manager()
            identifier = str(uuid.uuid4())
            created = time.time()
            write_private(self.state_dir / f"package-plan-{identifier}.json", {
                "schema": "orbis.package-refresh.v1", "id": identifier, "root": str(self.root), "createdAt": created,
            })
            job = {
                "schema": "orbis.package-job.v1", "id": identifier, "kind": "refresh", "state": "queued", "createdAt": created,
                "message": "Refreshing package lists.",
            }
            # Checks share the job slot with installations. Keep one reference, never a copy of the log.
            if previous and not previous.get("kind") and previous.get("state") == "complete":
                job["lastUpdate"] = {key: previous.get(key) for key in PACKAGE_JOB_FIELDS}
            return self.start_package_worker(job)

    def package_plan(self, names: list[str]) -> dict:
        with self.lock:
            self.require_package_ready()
            simulation = PACKAGES.simulate_upgrades(names)
            plan_id = str(uuid.uuid4())
            record = {
                "schema": "orbis.package-plan.v1",
                "id": plan_id,
                "root": str(self.root),
                "createdAt": time.time(),
                **simulation,
            }
            write_private(self.state_dir / f"package-plan-{plan_id}.json", record)
            return {
                "planId": plan_id, "createdAt": record["createdAt"],
                "expiresAt": record["createdAt"] + PLAN_TTL_SECONDS, **simulation,
            }

    def package_apply(self, plan_id: str) -> dict:
        with self.lock:
            package_job = self.require_package_ready()
            try:
                uuid.UUID(plan_id)
            except (TypeError, ValueError) as error:
                raise ValueError("package plan ID is invalid") from error
            if package_job and package_job.get("id") == plan_id:
                raise ValueError("package plan was already applied; prepare a new plan")
            plan = read_private(self.state_dir / f"package-plan-{plan_id}.json")
            if (
                not plan
                or plan.get("schema") != "orbis.package-plan.v1"
                or plan.get("id") != plan_id
                or plan.get("root") != str(self.root)
                or not plan_is_current(plan.get("createdAt"), PLAN_TTL_SECONDS)
                or not isinstance(plan.get("selected"), list)
                or not isinstance(plan.get("operations"), list)
            ):
                raise ValueError("package plan is missing, changed, or expired")
            current = PACKAGES.simulate_upgrades([item["name"] for item in plan["selected"]])
            if current != {"selected": plan["selected"], "operations": plan["operations"]}:
                raise ValueError("Package candidates changed; prepare a new plan")
            job = {
                "schema": "orbis.package-job.v1",
                "id": plan_id,
                "state": "queued",
                "createdAt": time.time(),
                "operationCount": len(plan["operations"]),
            }
            return self.start_package_worker(job)

    def start_package_worker(self, job: dict) -> dict:
        identifier = job["id"]
        write_private(self.package_job_file, job)
        return self.launch_package_worker(identifier)

    def launch_package_worker(self, identifier: str) -> dict:
        command = [
            "/usr/bin/systemd-run", f"--unit=orbis-package-{identifier}", "--collect", "--property=Type=exec",
            "/usr/bin/python3", "-B", str(Path(__file__).with_name("orbis-host-package-worker.py")), identifier,
        ]
        try:
            result = subprocess.run(command, capture_output=True, text=True, timeout=10, check=False)
            if result.returncode:
                raise RuntimeError("systemd worker launch was not confirmed")
        except (OSError, RuntimeError, subprocess.TimeoutExpired):
            # A lost launch response does not prove that the worker did not start.
            # Keep the durable queued record until status observes this exact unit.
            pass
        return {"jobId": identifier, "state": "queued"}

    def state_matches(self, saved: dict | None) -> bool:
        if saved and saved.get("schema") == HOST.IDENTITY.RETAINED_SCHEMA:
            try:
                HOST.resolve_current_identity(self.root, self.context)
                return True
            except (OSError, ValueError, RuntimeError):
                return False
        return enrollment_matches(self.root, self.context, saved)

    def current_manifest(self) -> dict[str, str]:
        return installed_manifest(self.root, self.context)

    def update_journal_matches(self, job, journal):
        if not isinstance(job, dict) or not isinstance(journal, dict):
            return False
        try:
            identifier = job["id"]
            if not isinstance(identifier, str) or str(uuid.UUID(identifier)) != identifier:
                return False
            current = PLAN.validate_manifest(job["current"])
            target = PLAN.validate_manifest(job["target"])
            snapshot = self.snapshots / f"orbis-{target['tag']}-{identifier}"
            if (job.get("snapshot") != str(snapshot) or job.get("targetTag") != target["tag"]
                    or journal.get("schema") not in {UPDATE.JOURNAL_SCHEMA, UPDATE.NO_BACKUP_JOURNAL_SCHEMA}
                    or journal.get("snapshot") != str(snapshot)
                    or journal.get("root") != str(self.root) or journal.get("dockerContext") != self.context
                    or journal.get("previousDigest") != current["digest"] or journal.get("targetDigest") != target["digest"]):
                return False
            without_backup = UPDATE.unbacked_job(journal)
            if without_backup != (job.get("backupPolicy") == "none"):
                return False
        except (KeyError, TypeError, ValueError):
            return False
        return True

    def update_progress_phase(self, job, journal):
        if (not isinstance(job, dict) or job.get("state") != "running" or not isinstance(journal, dict)
                or journal.get("stage") != "staged" or not isinstance(journal.get("progressPhase"), str)
                or journal["progressPhase"] not in UPDATE.PROGRESS_PHASES):
            return None
        return journal["progressPhase"] if self.update_journal_matches(job, journal) else None

    def journal_progress_phase(self, job, journal):
        if job["state"] == "recovering":
            return "recovering"
        if job["state"] not in {"queued", "running"}:
            return None
        if journal is None:
            return "preparing"
        stage = journal["stage"]
        explicit = self.update_progress_phase(job, journal)
        if explicit is not None:
            return explicit
        if stage in {"preparing", "downloading"}:
            return stage
        if stage in {"rolling-back", "rollback-failed", "rolled-back"}:
            return "recovering"
        if stage == "complete":
            return "verifying"
        if stage in UPDATE.FAILURE_STAGES:
            return "installing"
        return None

    def read_core_operation_record(self, file, *, optional=False):
        with HOST.AUTHORITY.protected_directory(file.parent) as directory:
            try:
                with HOST.AUTHORITY.protected_file(directory, file.name, 1024 * 1024) as body:
                    value = json.loads(body, object_pairs_hook=HOST.IDENTITY.PUBLICATION.pairs)
            except FileNotFoundError:
                if optional:
                    return None
                raise
        if not isinstance(value, dict):
            raise ValueError("Core progress is unavailable")
        return value

    def component_recovery_live(self, job):
        return component_launcher().live_reconciliation(self, job)

    def aborted_update_phase(self, job):
        if (not isinstance(job, dict) or job.get("schema") != "orbis.host-service-job.v1"
                or job.get("state") != "failed"):
            return None
        try:
            identifier = job["id"]
            if not isinstance(identifier, str) or str(uuid.UUID(identifier)) != identifier or uuid.UUID(identifier).version != 4:
                return None
            target = PLAN.validate_manifest(job["target"])
            snapshot = self.snapshots / f"orbis-{target['tag']}-{identifier}"
            if job.get("snapshot") != str(snapshot):
                return None
            protected_job = self.read_core_operation_record(self.job_file)
            if (protected_job == job and job.get('preEffectAborted') is True and job.get('overlayId') == identifier
                    and job.get('maintenanceSettled') is True and not job.get('overlayCleanupRequired')
                    and self.core_overlays().settled(job)):
                return 'aborted'
            journal = self.read_core_operation_record(UPDATE.journal_path(snapshot))
            if (protected_job == job and journal.get("stage") == "aborted"
                    and self.update_journal_matches(protected_job, journal)):
                return "aborted"
        except (KeyError, TypeError, ValueError, OSError):
            return None
        return None

    @staticmethod
    def read_sentinel_progress():
        return sentinel_update_sample()

    def interruption_details(self, progress):
        # Keep private errors and paths off public progress routes.
        public = progress.get('job')
        if not public or public['state'] not in ('failed', 'interrupted'):
            return progress
        try:
            job = self.read_core_operation_record(self.job_file)
            if (job['id'] != public['id'] or job['targetTag'] != public['targetTag']
                    or job['state'] not in ('failed', 'interrupted', 'rolled-back')):
                return progress
            snapshot = self.snapshots / f"orbis-{job['targetTag']}-{job['id']}"
            journal = self.read_core_operation_record(UPDATE.journal_path(snapshot), optional=True)
            if not self.update_journal_matches(job, journal):
                return progress
            failure = UPDATE.safe_failure(journal)
            phase = failure.get('failureStage')
            if phase == 'staged' and journal.get('progressPhase') in UPDATE.PROGRESS_PHASES:
                phase = journal['progressPhase']
            elif phase in UPDATE.FAILURE_STAGES - {'preparing', 'downloading'}:
                phase = 'installing'
            elif phase not in ('preparing', 'downloading'):
                phase = public['phase']
            issue = failure.get('failureCode')
            if issue in ('recovery-required', 'update-step-failed'):
                issue = {'MountTableChanged': 'mount-table-changed', 'PermissionError': 'permission-denied',
                         'FileNotFoundError': 'file-missing', 'OSError': 'system-error'}.get(failure['failureType'], issue)
            if journal.get('stage') == 'rollback-failed':
                issue, phase = 'rollback-failed', 'recovering'
            if issue:
                return {**progress, 'job': {**public, 'phase': phase, 'issue': issue}}
        except (OSError, ValueError, TypeError, KeyError):
            pass
        return progress

    def core_operation_progress(self):
        # A producer can atomically replace a protected record during its read.
        # Recheck the entire observation and keep every identity check in place.
        for attempt in range(3):
            try:
                return self._read_core_operation_progress()
            except (OSError, ValueError):
                if attempt == 2:
                    raise
                time.sleep(0.015)

    def _read_core_operation_progress(self):
        job = self.read_core_operation_record(self.job_file, optional=True)
        if job is None:
            return {"version": 1, "job": None}
        identifier = job.get("id")
        if (job.get("schema") != "orbis.host-service-job.v1" or not isinstance(identifier, str)
                or str(uuid.UUID(identifier)) != identifier or uuid.UUID(identifier).version != 4
                or job.get("state") not in {"queued", "running", "recovering", "complete", "failed", "interrupted", "rolled-back"}):
            raise ValueError("Core progress is unavailable")
        current = PLAN.validate_manifest(job["current"])
        target = PLAN.validate_manifest(job["target"])
        if len(target["tag"]) > 100:
            raise ValueError("Core progress is unavailable")
        snapshot = self.snapshots / f"orbis-{target['tag']}-{identifier}"
        if job.get("snapshot") != str(snapshot) or job.get("targetTag") != target["tag"]:
            raise ValueError("Core progress is unavailable")
        if job.get('worker') is not None:
            runner = component_runner()
            progress = runner.read_progress(self, job)
            if progress is not None:
                if (self.pending_pre_effect_maintenance(job)
                        or (job['state'] == 'interrupted' and self.status_observation == identifier)):
                    return {'version': 1, 'job': {'id': identifier, 'targetTag': target['tag'],
                                                  'state': 'recovering', 'phase': 'recovering'}}
                return progress
        journal = self.read_core_operation_record(UPDATE.journal_path(snapshot), optional=True)
        if journal is not None:
            if not self.update_journal_matches(job, journal):
                raise ValueError("Core progress is unavailable")
            stage = journal.get("stage")
            if not isinstance(stage, str) or stage not in UPDATE.FAILURE_STAGES | UPDATE.TERMINAL_STAGES | {"rolling-back", "rollback-failed", "recovery-required"}:
                raise ValueError("Core progress is unavailable")
            if stage == "recovery-required" and not UPDATE.unbacked_job(journal):
                raise ValueError("Core progress is unavailable")
        phase = self.journal_progress_phase(job, journal)
        recovery_required = journal is not None and journal.get("stage") == "recovery-required"
        public = {"id": identifier, "state": "interrupted" if recovery_required else "failed" if job["state"] == "rolled-back" else job["state"],
                  "targetTag": target["tag"], "phase": phase}
        if journal is not None:
            public.update(UPDATE.safe_download(journal))
        return {"version": 1, "job": public}

    def sentinel_observer_progress(self):
        # Keep the job inode pinned across journal inspection. Observation never
        # reconciles terminal jobs, cleans routing, or releases maintenance holds.
        with HOST.AUTHORITY.protected_directory(self.job_file.parent) as directory:
            with ExitStack() as stack:
                absent = False
                try:
                    stack.enter_context(HOST.AUTHORITY.protected_file(directory, self.job_file.name, 1024 * 1024))
                except FileNotFoundError:
                    absent = True
                result = self.core_operation_progress()
                if absent:
                    try:
                        os.stat(self.job_file.name, dir_fd=directory, follow_symlinks=False)
                    except FileNotFoundError:
                        pass
                    else:
                        raise ValueError('The core operation changed during observation')
                return result

    def sentinel_capture_progress(self, point):
        reader = core_capture_reader(self)
        module = load_script('orbis-host-core-capture-progress.py', 'orbis_capture_progress_for_observer')
        return module.CaptureProgress(self, reader).progress(point)

    def credential_status(self) -> dict:
        """Read-only listener health, never admission or update reconciliation."""
        saved = HOST.saved_state(self.root)
        enrolled = self.state_matches(saved)
        core = HOST.current_core(self.root, self.context)
        retained = None
        if enrolled and saved and saved.get('schema') == HOST.IDENTITY.RETAINED_SCHEMA:
            try:
                retained = HOST.resolve_current_identity(self.root, self.context)
            except (OSError, ValueError, RuntimeError):
                enrolled = False
        publication = retained.publication() if retained else (saved or {})
        reference = retained.controller()['creationReference'] if retained else f"{PLAN.IMAGE}@{(saved or {}).get('digest')}"
        job = read_private(self.job_file)
        return {'available': True, 'capabilities': [], 'serviceRole': 'credentials-only', 'credentialProtocol': 1,
                'enrolled': enrolled, 'currentTag': publication.get('tag'), 'currentDigest': publication.get('digest'),
                'coreState': core.get('state'), 'coreHealth': core.get('health'),
                'imageMatches': bool(enrolled and saved and core.get('image') == reference),
                'job': {key: job.get(key) for key in ('id', 'state')} if job else None}

    @staticmethod
    def pending_pre_effect_maintenance(job):
        return (job.get('schema') == 'orbis.host-service-job.v1' and job.get('state') == 'failed'
                and job.get('preEffectAborted') is True
                and job.get('overlayId') == job.get('id') and job.get('maintenanceSettled') is not True)

    def start_status_observation(self, job):
        """Keep custody verification and maintenance drain off the Status request."""
        observe_exit = job.get('state') == 'running' and job.get('worker') is not None
        if not observe_exit and not self.pending_pre_effect_maintenance(job):
            return False
        if not self.lock.acquire(blocking=False):
            return False
        try:
            if self.busy or self.status_observation is not None or read_private(self.job_file) != job:
                return False
            self.status_observation = job['id']
        finally:
            self.lock.release()

        def observe():
            try:
                if observe_exit:
                    worker = load_script('orbis-host-upgrade-launcher.py', 'orbis_status_worker_observer')
                    worker.observe_worker_exit(self, job)
                else:
                    self.core_operation_maintenance()
            except (OSError, ValueError, RuntimeError, TypeError, subprocess.SubprocessError):
                # An unavailable observation supplies no finalization authority.
                pass
            finally:
                with self.lock:
                    self.status_observation = None

        try:
            threading.Thread(target=observe, name='orbis-status-observation', daemon=True).start()
        except RuntimeError:
            with self.lock:
                self.status_observation = None
            return False
        return observe_exit

    def status(self) -> dict:
        if getattr(self, 'credentials_only', False):
            return self.credential_status()
        capabilities = ["restart.v1", "release-channels.v1", "controller-config.v1",
                        "controller-update-no-backup.v1", "runtipi-412-update.v1", "sentinel-console.v1",
                        "sentinel-cli.v1"]
        publisher_signature_required_from = POLICY.FIRST_SIGNED_RELEASE
        if PACKAGES.smart_tools_supported():
            capabilities.extend(["packages.refresh.v1", "drives.tools-install.v1"])
        elif PACKAGES.packagekit_supported():
            capabilities.extend(["packages.refresh.v1", "packages.packagekit.v1"])
        else:
            capabilities.append("packages.external.v1")
        saved = HOST.saved_state(self.root)
        enrolled = self.state_matches(saved)
        core = HOST.current_core(self.root, self.context)
        retained = None
        if enrolled and saved and saved.get("schema") == HOST.IDENTITY.RETAINED_SCHEMA:
            try:
                retained = HOST.resolve_current_identity(self.root, self.context)
            except (OSError, ValueError, RuntimeError):
                enrolled = False
        publication = retained.publication() if retained else (saved or {})
        expected_reference = retained.controller()["creationReference"] if retained else f"{PLAN.IMAGE}@{(saved or {}).get('digest')}"
        job = read_private(self.job_file)
        observation_accepted = None
        if job and self.start_status_observation(job):
            observation_accepted = job['id']
            job = read_private(self.job_file)
        if job and (self.pending_pre_effect_maintenance(job)
                    or (job.get('state') == 'interrupted' and self.status_observation == job['id'])):
            # A proved abort may be durable while the maintenance route is
            # still draining. Keep the public operation in recovery meanwhile.
            job = {**job, 'state': 'recovering', 'finishedAt': None,
                   'message': 'Orbis is finishing update recovery.'}
        phase = None
        journal = read_private(UPDATE.journal_path(Path(job["snapshot"]))) if job and isinstance(job.get("snapshot"), str) else None
        download = UPDATE.safe_download(journal)
        if job and job.get("state") == "running":
            phase = journal.get("stage") if journal else "preparing"
            if phase not in UPDATE.FAILURE_STAGES | UPDATE.TERMINAL_STAGES | {"rolling-back", "rollback-failed", "recovery-required"}:
                phase = "preparing"
            phase = self.update_progress_phase(job, journal) or phase
        if job and job.get("state") == "recovering":
            phase = "recovering"
        if job and job.get("state") == "interrupted" and job.get("worker") is None:
            stage = journal.get("stage") if journal else None
            expected_digest = job["target"]["digest"] if stage == "complete" else job["current"]["digest"]
            healthy_expected = (
                enrolled
                and saved
                and publication.get("digest") == expected_digest
                and core.get("image") == expected_reference
                and (retained is None or (stage == "rolled-back" and journal.get("retainedSource") is not None
                     and UPDATE.retained_source(self.root, self.context, journal, job["current"], job["target"]) == saved))
                and core.get("health") == "healthy"
            )
            if stage in {"complete", "rolled-back"} and healthy_expected:
                if stage == "complete":
                    try:
                        self.complete_channel_change(job)
                    except (OSError, ValueError, json.JSONDecodeError):
                        job["message"] = "Stable is installed, but its channel change needs recovery. Refresh status to retry."
                        write_private(self.job_file, job)
                        return {
                            "available": True, "capabilities": capabilities,
                            "publisherSignatureRequiredFrom": publisher_signature_required_from,
                            "serviceRole": "administration", "credentialProtocol": 1,
                            "enrolled": enrolled, "currentTag": saved.get("tag"), "currentDigest": saved.get("digest"),
                            "coreState": core.get("state"), "coreHealth": core.get("health"), "imageMatches": True,
                            "job": {key: job.get(key) for key in ("id", "state", "targetTag", "startedAt", "finishedAt", "message")},
                        }
                job["state"] = "complete" if stage == "complete" else "rolled-back"
                job.update(UPDATE.safe_failure(journal))
                job["message"] = "Reviewed Orbis release is healthy." if stage == "complete" else f"{UPDATE.failure_message(journal)} Previous Orbis release is healthy.".strip()
                job["finishedAt"] = time.time()
                write_private(self.job_file, job)
            elif stage == "aborted":
                job["state"] = "failed"
                job.update(UPDATE.safe_failure(journal))
                job["message"] = f"{UPDATE.failure_message(journal)} The update stopped before restarting Orbis.".strip()
                job["finishedAt"] = time.time()
                write_private(self.job_file, job)
        if job and job.get("state") == "failed":
            phase = self.aborted_update_phase(job)
        if (job and job.get("state") == "interrupted" and self.update_journal_matches(job, journal)
                and journal.get("stage") == "recovery-required"):
            phase = "recovery-required"
        if job and job.get("worker") is not None and job["state"] in ("running", "interrupted"):
            try:
                component = component_runner().read_progress(self, job)
            except (OSError, ValueError, RuntimeError):
                component = None
            if component is not None:
                public = component["job"]
                job = {**job, "state": public["state"]}
                phase = public["phase"] or phase
                if "download" in public:
                    download = {"download": public["download"]}
                if "component" in public:
                    download["component"] = public["component"]
        return {
            "available": True,
            "serviceRole": "administration", "credentialProtocol": 1,
            "capabilities": capabilities,
            "publisherSignatureRequiredFrom": publisher_signature_required_from,
            "enrolled": enrolled,
            "currentTag": publication.get("tag"),
            "currentDigest": publication.get("digest"),
            "coreState": core.get("state"),
            "coreHealth": core.get("health"),
            "imageMatches": bool(enrolled and saved and core.get("image") == expected_reference),
            **({"workerExitObservationAccepted": True} if job and job['id'] == observation_accepted else {}),
            "job": {key: job.get(key) for key in ("id", "state", "targetTag", "startedAt", "finishedAt", "message")}
            | ({"backupPolicy": job["backupPolicy"]} if job.get("backupPolicy") in ("none", "automatic") else {})
            | {"phase": phase} | download | UPDATE.safe_failure(job)
            if job
            else None,
        }

    def plan(self, tag: str, return_to_stable: bool = False, *, installer=False) -> dict:
        with self.lock:
            self.require_restart_clear()
            self.require_package_clear()
            if self.maintenance_file.exists() or self.maintenance_file.is_symlink():
                raise ValueError("host helper maintenance is in progress")
            if self.busy:
                raise ValueError("another host update is in progress")
            previous = read_private(self.job_file)
            if previous and previous.get("state") in {"running", "recovering", "interrupted"}:
                raise ValueError("resolve the previous host update before creating another plan")
            self.require_core_overlay_clear(previous)
        current = self.current_manifest()
        target = manifest_for_tag(tag).copy()
        # The floor governs admission, not the installed image identity.
        minimum = target.pop("minimumOtaVersion", None)
        if not installer and POLICY.installer_required(current["tag"], target["tag"], minimum):
            raise ValueError("Run the latest Orbis CLI installer on this server to upgrade in place.")
        channel = read_channel(self.root)
        self.validate_channel_plan(channel, current, target, return_to_stable)
        plan_id = str(uuid.uuid4())
        snapshot = self.snapshots / f"orbis-{tag}-{plan_id}"
        result = UPDATE.update_plan(self.root, current, target, self.context, snapshot)
        record = {
            "schema": "orbis.host-service-plan.v1",
            "id": plan_id,
            "createdAt": time.time(),
            "current": current,
            "target": target,
            "snapshot": str(snapshot),
            "channelState": channel,
            "returnToStable": return_to_stable,
            "backupPolicy": result["backupPolicy"],
        }
        if self.reviewed_legacy_stable_return(current, target, return_to_stable):
            record["legacyStableReturn"] = True
        if HOST.retained_state(self.root):
            record["retainedSource"] = HOST.retained_descriptor(self.root, self.context, current)
        if "runtipiReviewSha256" in result:
            record["runtipiReviewSha256"] = result["runtipiReviewSha256"]
        write_private(self.state_dir / f"plan-{plan_id}.json", record)
        return {
            "planId": plan_id,
            "currentTag": current["tag"],
            "targetTag": target["tag"],
            "targetDigest": target["digest"],
            "canDownload": True,
            "snapshotBytes": result["snapshotBytes"],
            "backupPolicy": result["backupPolicy"],
            "appsMustBeStopped": result.get("runningAppsMustBeStopped", True),
        }

    def _read_plan(self, plan_id: str) -> dict:
        try:
            uuid.UUID(plan_id)
        except ValueError as error:
            raise ValueError("plan ID is invalid") from error
        record = read_private(self.state_dir / f"plan-{plan_id}.json")
        if (
            not record
            or record.get("schema") != "orbis.host-service-plan.v1"
            or record.get("id") != plan_id
            or not plan_is_current(record.get("createdAt"), PLAN_TTL_SECONDS)
            or record.get("backupPolicy") not in ("none", "automatic")
        ):
            raise ValueError("update plan is missing or expired; create a new plan")
        return record

    def download(self, plan_id: str) -> dict:
        """Warm the Docker cache only. Applying still requires a current plan."""
        with self.lock:
            plan = self._read_plan(plan_id)
            target = PLAN.validate_manifest(plan["target"])
            if self._download:
                active, state = self._download
                if active == plan_id:
                    return state.copy()
                if state["state"] == "downloading":
                    raise ValueError("another release is downloading")
            if self.busy or self.maintenance_file.exists() or self.maintenance_file.is_symlink():
                raise ValueError("another host update is in progress")
            state = {"state": "downloading"}
            def pull():
                try:
                    UPDATE.pull_verified_image(self.context, target, self.root,
                                               lambda value: state.update(download=value))
                except Exception:
                    state["state"] = "failed"
                else:
                    state["state"] = "ready"
            threading.Thread(target=pull, name="orbis-download", daemon=True).start()
            self._download = (plan_id, state)
            return state.copy()

    def apply(self, plan_id: str) -> tuple[dict, Callable[[], None]]:
        if self.core_operation_maintenance()["state"] != "idle":
            raise ValueError("resolve the active Orbis operation before installing another release")
        with self.lock:
            self.require_restart_clear()
            self.require_package_clear()
            if self.maintenance_file.exists() or self.maintenance_file.is_symlink():
                raise ValueError("host helper maintenance is in progress")
            if self.busy:
                raise ValueError("another host update is in progress")
            previous = read_private(self.job_file)
            if previous and previous.get("state") in {"running", "recovering", "interrupted"}:
                raise ValueError("resolve the previous host update before applying another")
            self.require_core_overlay_clear(previous)
            plan = self._read_plan(plan_id)
            current = PLAN.validate_manifest(plan["current"])
            target = PLAN.validate_manifest(plan["target"])
            if self.current_manifest() != current:
                raise ValueError("installed release changed since the update plan")
            if HOST.retained_state(self.root) or plan.get("retainedSource") is not None:
                if plan.get("retainedSource") != HOST.retained_descriptor(self.root, self.context, current):
                    raise ValueError("retained source changed since the update plan")
            if plan.get("channelState") != read_channel(self.root):
                raise ValueError("the release channel changed since the update plan")
            self.validate_channel_plan(plan["channelState"], current, target, plan.get("returnToStable", False))
            legacy = self.reviewed_legacy_stable_return(current, target, plan.get("returnToStable", False))
            if plan.get("legacyStableReturn", False) is not legacy:
                raise ValueError("the reviewed update route changed; create a new plan")
            snapshot = Path(plan["snapshot"])
            if snapshot.parent != self.snapshots or snapshot.name != f"orbis-{target['tag']}-{plan_id}":
                raise ValueError("update plan has an invalid snapshot destination")
            # Policy follows the reviewed target identity. The worker performs
            # the full Docker/storage revalidation before installation effects.
            review_sha = plan.get("runtipiReviewSha256")
            cross_base = PLAN.is_runtipi_412_upgrade(current, target)
            if (UPDATE.backup_policy(target, current) != plan["backupPolicy"] or cross_base != (review_sha is not None)
                    or (cross_base and (not isinstance(review_sha, str) or not re.fullmatch(r"[0-9a-f]{64}", review_sha)))):
                raise ValueError("update backup policy changed; create a new plan")
            self.core_overlays().reconcile_unaccepted()
            self.require_core_overlay_clear(previous)
            overlays = self.core_overlays()
            try:
                overlay_id = overlays.begin(plan_id, current, target)
                overlays.ready(overlay_id)
            except Exception:
                try:
                    overlays.abort(plan_id)
                except Exception:
                    pass
                raise
            job = {
                "schema": "orbis.host-service-job.v1",
                "id": plan_id,
                "state": "running",
                "overlayId": overlay_id,
                "targetTag": target["tag"],
                "startedAt": time.time(),
                "snapshot": str(snapshot),
                "current": current,
                "target": target,
                "channelState": plan["channelState"],
                "returnToStable": plan.get("returnToStable", False),
                "backupPolicy": plan["backupPolicy"],
            }
            if legacy:
                job["legacyStableReturn"] = True
            if plan.get("retainedSource") is not None:
                job["retainedSource"] = plan["retainedSource"]
            if review_sha is not None:
                job["runtipiReviewSha256"] = review_sha
            try:
                write_private(self.job_file, job)
            except Exception:
                try:
                    overlays.abort(plan_id)
                except Exception:
                    pass
                raise
            self.busy = True
            try:
                overlays.accept(job)
            except Exception:
                # The durable job itself proves acceptance after a lost receipt
                # write. Resume can settle the separate acceptance receipt.
                pass

        return {"jobId": plan_id, "state": "running"}, lambda: threading.Thread(
            target=self._start_update_worker, args=(job,), daemon=True).start()

    def _start_update_worker(self, job):
        module = None
        try:
            module = load_script('orbis-host-upgrade-launcher.py', 'orbis_update_worker_launcher')
            if job.get("legacyStableReturn") is True:
                with self.lock:
                    current, target = (PLAN.validate_manifest(job[key]) for key in ("current", "target"))
                    if (self.read_core_operation_record(self.job_file) != job or job.get("worker") is not None
                            or self.current_manifest() != current or read_channel(self.root) != job["channelState"]
                            or not self.reviewed_legacy_stable_return(current, target, job.get("returnToStable"))):
                        raise ValueError("the accepted Stable return changed")
                    self.validate_channel_plan(job["channelState"], current, target, True)
                self._run_update_job(job)
            else:
                module.launch_worker(self, job)
        except (OSError, ValueError, RuntimeError):
            # A lost systemctl reply must not overwrite a running or completed
            # worker. The launcher serializes this observation with its writer.
            if module is not None:
                # A concurrent status request may briefly hold the service lock.
                # Dispatch failure must still become visible after it releases.
                module.interrupt_unowned_worker(self, job, wait_for_service=True)
        finally:
            with self.lock:
                self.busy = False

    def _run_update_job(self, job, *, admission=None):
        current, target = (PLAN.validate_manifest(job[key]) for key in ('current', 'target'))
        snapshot = Path(job['snapshot'])
        try:
            if admission is not None:
                admission.verify_bootstrap()
            self.core_overlays().resume(job)
            options = {"expected_backup_policy": job["backupPolicy"]}
            if job.get("retainedSource") is not None:
                options["expected_source"] = job["retainedSource"]
            UPDATE.apply_update(self.root, current, target, self.context, snapshot, controller_state_dir=self.state_dir, **options)
            if admission is not None:
                admission.verify_bootstrap()
            self.complete_channel_change(job)
            job["state"] = "complete"
            job["message"] = "Orbis reached the reviewed image and healthy state."
        except Exception:
            try:
                journal = read_private(UPDATE.journal_path(snapshot))
            except (OSError, ValueError, json.JSONDecodeError):
                journal = None
            stage = journal.get("stage") if journal else None
            job.update(UPDATE.safe_failure(journal))
            job["state"] = "rolled-back" if stage == "rolled-back" else "failed" if stage in {None, "aborted"} else "interrupted"
            job["message"] = (
                f"{UPDATE.failure_message(journal)} The previous Orbis release was restored.".strip()
                if job["state"] == "rolled-back"
                else (f"{UPDATE.failure_message(journal)} The update stopped before restarting Orbis.".strip()
                      if stage == "aborted" else "The update failed. Check Updates before trying again.")
                if job["state"] == "failed"
                else UPDATE.FAILURE_MESSAGES["recovery-required"] if stage == "recovery-required"
                else "Update needs local inspection or recovery."
            )
        finally:
            job["finishedAt"] = time.time()
            try:
                if admission is not None:
                    admission.verify_bootstrap()
                write_private(self.job_file, job)
                if job["state"] in {"complete", "rolled-back", "failed"}:
                    self.core_operation_maintenance()
            finally:
                with self.lock:
                    self.busy = False

    def write_component_progress(self, bootstrap, progress):
        # Telemetry is separate from the immutable accepted job. It grants no
        # maintenance, source, resume or terminal-completion authority.
        observer = component_runner().progress_protocol()
        progress = observer.validate_progress(progress)
        accepted = self.read_core_operation_record(self.job_file)
        if (accepted.get('worker') != bootstrap.reference
                or {key: value for key, value in accepted.items() if key != 'worker'} != bootstrap.accepted_job()
                or progress['job'] is None or progress['job']['id'] != accepted['id']
                or progress['job']['targetTag'] != accepted['targetTag']):
            raise ValueError('Component progress no longer matches the accepted operation')
        directory = self.state_dir / 'component-upgrades' / accepted['id']
        if directory != bootstrap.directory:
            raise ValueError('Component progress belongs to another operation namespace')
        # The launcher's writer namespace guard pins ancestor/leaf identity
        # while permitting this atomic child replacement. The read-only
        # retained-authority directory seal deliberately rejects such writes.
        launcher = component_launcher()
        path = directory / 'component-progress.json'
        record = {'schema': 'orbis.component-upgrade-progress.v1',
                  'requestSha256': bootstrap.request_sha, 'progress': progress}
        expected = (json.dumps(record, separators=(',', ':')) + '\n').encode('utf-8')
        with launcher.directory(directory) as folder:
            try:
                with launcher.protected_file(folder, path.name, len(expected)) as body:
                    unchanged = body == expected
            except (OSError, ValueError):
                unchanged = False
            # An unchanged protected record already represents this sample.
            if not unchanged:
                write_private(path, record)

    def publish_component_outcome(self, bootstrap, original, final):
        with self.lock:
            if (self.read_core_operation_record(self.job_file) != original
                    or original.get('worker') != bootstrap.reference
                    or {key: value for key, value in original.items() if key != 'worker'} != bootstrap.accepted_job()
                    or final.get('state') not in ('complete', 'rolled-back')
                    or {key: value for key, value in final.items() if key not in {
                        'state', 'finishedAt', 'message', 'componentReceiptSha256'}} != {
                        key: value for key, value in original.items() if key not in {
                            'state', 'finishedAt', 'message', 'componentReceiptSha256'}}
                    or not re.fullmatch(r'[a-f0-9]{64}', str(final.get('componentReceiptSha256', '')))):
                raise ValueError('Component completion no longer matches the accepted operation')
            write_private(self.job_file, final)
            self.busy = False
        self.core_operation_maintenance()
        DISCOVERY.refresh_existing_tailnet(self.root, self.context)

    def recover(self, job_id: str) -> tuple[dict, Callable[[], None]]:
        if self.status_observation == job_id:
            raise ValueError("the host is already observing this operation")
        with self.lock:
            if self.status_observation == job_id:
                raise ValueError("the host is already observing this operation")
            self.require_restart_clear()
            self.require_package_clear()
            if self.busy:
                raise ValueError("another host update is in progress")
            job = read_private(self.job_file)
            if (not job or job.get('worker') is None) and (self.maintenance_file.exists() or self.maintenance_file.is_symlink()):
                raise ValueError("host helper maintenance is in progress")
            if not job or job.get("id") != job_id or job.get("state") != "interrupted":
                raise ValueError("there is no interrupted transaction for this job ID")
            current = PLAN.validate_manifest(job["current"])
            target = PLAN.validate_manifest(job["target"])
            snapshot = Path(job["snapshot"])
            if snapshot.parent != self.snapshots or snapshot.name != f"orbis-{target['tag']}-{job_id}":
                raise ValueError("interrupted job has an invalid snapshot destination")
            journal_path = UPDATE.journal_path(snapshot)
            if job.get('worker') is not None or (job.get('overlayId') == job_id and component_launcher().absent(journal_path)):
                self.busy = True

                def reconcile():
                    try:
                        component_launcher().launch_reconciliation(self, job)
                    except (OSError, ValueError, RuntimeError):
                        # The accepted job remains interrupted if dispatch cannot be confirmed.
                        pass
                    finally:
                        with self.lock:
                            self.busy = False

                return {"jobId": job_id, "state": "recovering"}, lambda: threading.Thread(
                    target=reconcile, daemon=True).start()
            journal = UPDATE.read_journal(snapshot, self.root, self.context, current, target)
            if UPDATE.unbacked_job(journal) != (job.get("backupPolicy") == "none"):
                raise ValueError("interrupted update backup policy changed; preserve it for local inspection")
            if journal.get("stage") in UPDATE.TERMINAL_STAGES:
                raise ValueError("transaction already finished; refresh status")
            self.core_overlays().resume(job)
            job["state"] = "recovering"
            write_private(self.job_file, job)
            self.busy = True

        def run() -> None:
            try:
                outcome = UPDATE.recover(self.root, current, target, self.context, snapshot, controller_state_dir=self.state_dir)
                committed = isinstance(outcome, dict) and outcome.get("result") == "healthy"
                aborted = isinstance(outcome, dict) and outcome.get("result") == "aborted-before-downtime"
                if job.get("backupPolicy") == "none" and not (committed or aborted):
                    raise ValueError("an unbacked update cannot report a data restore")
                if committed:
                    self.complete_channel_change(job)
                job["state"] = "complete" if committed else "failed" if aborted else "rolled-back"
                journal = read_private(UPDATE.journal_path(snapshot))
                job.update(UPDATE.safe_failure(journal))
                job["message"] = (
                    "Orbis reached the reviewed image and healthy state."
                    if committed else f"{UPDATE.failure_message(journal)} The update stopped before restarting Orbis.".strip()
                    if aborted else f"{UPDATE.failure_message(journal)} Previous Orbis release is healthy.".strip()
                )
            except Exception:
                job["state"] = "interrupted"
                try:
                    journal = read_private(UPDATE.journal_path(snapshot))
                except (OSError, ValueError, json.JSONDecodeError):
                    journal = None
                job.update(UPDATE.safe_failure(journal))
                job["message"] = (UPDATE.FAILURE_MESSAGES["recovery-required"]
                                  if journal and journal.get("stage") == "recovery-required"
                                  else "Recovery needs local inspection.")
            finally:
                job["finishedAt"] = time.time()
                try:
                    write_private(self.job_file, job)
                    if job["state"] in {"complete", "rolled-back", "failed"}:
                        self.core_operation_maintenance()
                finally:
                    with self.lock:
                        self.busy = False

        return {"jobId": job_id, "state": "recovering"}, lambda: threading.Thread(target=run, daemon=True).start()


class UnixHTTPServer(socketserver.ThreadingMixIn, socketserver.UnixStreamServer):
    daemon_threads = True


def trusted_capture_peer(connection):
    if not hasattr(socket, "SO_PEERCRED"):
        return False
    try:
        pid, uid, _gid = struct.unpack("3i", connection.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, struct.calcsize("3i")))
    except (OSError, ValueError, struct.error):
        return False
    return pid > 0 and uid == os.geteuid() == 0


def _read_sentinel_local(socket_path, source):
    if source == 'status':
        request = b'GET /sentinel/api/v1/status HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n'
        maximum, timeout = 64 * 1024, 1
    elif source == 'console':
        request = b'GET /sentinel/api/v1/console HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n'
        maximum, timeout = 1280 * 1024, 2
    elif source == 'progress':
        request = b'GET /sentinel/api/v1/progress HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n'
        maximum, timeout = 16 * 1024, 0.25
    elif source == 'system-readings':
        request = b'GET /sentinel/api/v1/system-readings HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n'
        maximum, timeout = 16 * 1024, 0.4
    else:
        raise ValueError('Unknown Sentinel read source')

    def pairs(items):
        result = dict(items)
        if len(result) != len(items):
            raise ValueError('Duplicate Sentinel response key')
        return result

    def socket_info(directory):
        info = os.stat(socket_path.name, dir_fd=directory, follow_symlinks=False)
        if not stat.S_ISSOCK(info.st_mode) or info.st_uid != HOST.AUTHORITY.OWNER or stat.S_IMODE(info.st_mode) != 0o600:
            raise ValueError('Sentinel socket authority is unavailable')
        return HOST.AUTHORITY.seal(info)

    with HOST.AUTHORITY.protected_directory(socket_path.parent, private=False) as directory:
        before = socket_info(directory)
        deadline = time.monotonic() + timeout
        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as transport:
            transport.settimeout(max(0.001, deadline - time.monotonic()))
            transport.connect(str(socket_path))
            if source in ('system-readings', 'progress', 'console') and not trusted_capture_peer(transport):
                raise ValueError('Sentinel readings peer is unavailable')
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise ValueError('Sentinel read timed out')
            transport.settimeout(remaining)
            transport.sendall(request)
            wire = bytearray()
            while True:
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    raise ValueError('Sentinel read timed out')
                transport.settimeout(remaining)
                chunk = transport.recv(min(16384, maximum + 16384 + 1 - len(wire)))
                if not chunk:
                    break
                wire.extend(chunk)
                if len(wire) > maximum + 16384:
                    raise ValueError('Sentinel response exceeds its limit')

        class ResponseBuffer(io.BytesIO):
            # Keep the final offset after HTTPResponse closes its input.
            def close(self):
                pass

        stream = ResponseBuffer(wire)
        response = http.client.HTTPResponse(SimpleNamespace(makefile=lambda *args, **kwargs: stream))
        try:
            response.begin()
            lengths = response.headers.get_all('Content-Length', [])
            if (len(lengths) > 1 or (lengths and 'Transfer-Encoding' in response.headers)
                    or (source in ('system-readings', 'progress', 'console') and
                        (len(lengths) != 1 or 'Transfer-Encoding' in response.headers or 'Content-Encoding' in response.headers
                         or response.headers.get_all('Content-Type', []) != ['application/json']
                         or not re.fullmatch(r'[0-9]{1,7}' if source == 'console' else r'[0-9]{1,5}', lengths[0]) or int(lengths[0]) > maximum))):
                raise ValueError('Sentinel HTTP framing is ambiguous')
            body = response.read()
            if (response.status != 200 or len(body) > maximum or stream.tell() != len(wire)
                    or (source in ('system-readings', 'progress', 'console') and len(body) != int(lengths[0]))):
                raise ValueError('Sentinel response is unavailable')
        finally:
            response.close()
            io.BytesIO.close(stream)
        if socket_info(directory) != before:
            raise ValueError('Sentinel socket changed')
        return json.loads(body.decode('utf-8'), object_pairs_hook=pairs)


def sentinel_update_sample(socket_path=Path('/run/orbis-sentinel/api.sock')):
    """Only observations, never authority to finish, release a hold or retry."""
    try:
        value = _read_sentinel_local(socket_path, 'progress')
        if (type(value) is dict and set(value) == {'schema', 'sourceState', 'available', 'ageMs', 'progress'}
                and value['schema'] == 'orbis-sentinel.progress.v1' and value['available'] is True
                and value['sourceState'] == 'ready' and type(value['ageMs']) is int and 0 <= value['ageMs'] <= 5000):
            progress = component_runner().progress_protocol().validate_progress(value['progress'])
            if progress['job'] and progress['job']['state'] in ('running', 'queued', 'recovering'):
                return progress
    except (OSError, ValueError, TypeError, RecursionError, http.client.HTTPException):
        pass
    return None


def sentinel_component_status(socket_path=Path('/run/orbis-sentinel/api.sock')):
    unavailable = {'version': 1, 'available': False, 'status': None}
    version = re.compile(r'(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?')

    def valid_component(value):
        return (isinstance(value, dict) and set(value) == {'installedVersion', 'availableVersion', 'state'}
                and isinstance(value['state'], str) and value['state'] in {'unknown', 'healthy', 'unavailable', 'updating', 'recovering'}
                and all(item is None or (isinstance(item, str) and len(item) <= 128 and version.fullmatch(item))
                        for item in (value['installedVersion'], value['availableVersion'])))

    try:
        value = _read_sentinel_local(socket_path, 'status')
        if (not isinstance(value, dict) or set(value) != {'schema', 'protocolVersion', 'components'}
                or value['schema'] != 'orbis-sentinel.status.v1' or type(value['protocolVersion']) is not int
                or value['protocolVersion'] != 1 or not isinstance(value['components'], dict)
                or set(value['components']) != {'orbis', 'sentinel'}
                or not all(valid_component(item) for item in value['components'].values())):
            return unavailable
        return {'version': 1, 'available': True, 'status': value}
    except (OSError, ValueError, TypeError, RecursionError, http.client.HTTPException):
        return unavailable


_RECOVERY_PROFILE = Path('/var/lib/orbis-sentinel/recovery/config.json')


# Reuse the installed code, never the profile, observation or credentials.
@cache
def _recovery_reader():
    return load_script('orbis-host-credential-service.py', 'orbis_host_recovery_profile_reader')


@cache
def _sentinel_installer():
    return load_script('orbis-sentinel-install.py', 'orbis_sentinel_update_observer')


def _recovery_portal_url(value):
    if type(value) is not str or len(value) > 512 or not re.fullmatch(
            r'(?i:https)://(?:[a-zA-Z0-9.-]+|\[[a-fA-F0-9:.]+\])(?::[0-9]{1,5})?', value):
        raise ValueError('Invalid recovery origin')
    origin = urlsplit(value)
    host = origin.hostname
    if not host or origin.port == 0:
        raise ValueError('Invalid recovery origin')
    if ':' not in host:
        labels = host.removesuffix('.').split('.')
        if any(not re.fullmatch(r'[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?', label) for label in labels):
            raise ValueError('Invalid recovery host')
        if re.fullmatch(r'(?:[0-9]+|0x[0-9a-f]*)', labels[-1]):
            ipaddress.IPv4Address(host)
    return value + '/sentinel/recovery/'


def _recovery_unit_state():
    deadline = time.monotonic() + 0.75
    with subprocess.Popen(
        ['/usr/bin/systemctl', '--no-pager', 'show', '--property=ActiveState', '--value',
         'orbis-sentinel-recovery.service'],
        stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
        env={'LC_ALL': 'C'},
    ) as process:
        try:
            output = bytearray()
            while len(output) <= 32:
                remaining = deadline - time.monotonic()
                if remaining <= 0 or not select.select([process.stdout], [], [], remaining)[0]:
                    return 'unknown'
                block = os.read(process.stdout.fileno(), 33 - len(output))
                if not block:
                    if process.wait(timeout=max(0, deadline - time.monotonic())) != 0:
                        return 'unknown'
                    if output == b'active\n':
                        return 'active'
                    return 'inactive' if bytes(output) in {b'inactive\n', b'failed\n'} else 'unknown'
                output.extend(block)
            return 'unknown'
        finally:
            if process.poll() is None:
                process.kill()


_ENROLLMENT_STAGES = {'not-started', 'staging', 'operator-staged', 'key-prepared', 'key-expired',
                      'key-acknowledged', 'activation-pending', 'activated'}


def _recovery_bootstrap_request(profile, reader, config, operation, arguments):
    directory = _RECOVERY_PROFILE.parent
    if config['directory'] != str(directory) or stat.S_IMODE(os.fstat(profile.fds[-1][1]).st_mode) != 0o700:
        return None
    endpoint = directory / 'bootstrap-control.sock'
    schema = 'orbis.sentinel-root-bootstrap-control.v1'
    body = json.dumps({'schema': schema, 'operation': operation, 'arguments': arguments}).encode()
    deadline = time.monotonic() + (0.75 if operation == 'bootstrap-enrollment-state' else 4)
    try:
        profile.verify()
        before = endpoint.lstat()
        if (not stat.S_ISSOCK(before.st_mode) or before.st_uid != 0 or before.st_nlink != 1
                or stat.S_IMODE(before.st_mode) != 0o600):
            return None
        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as connection:
            def timeout():
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    raise TimeoutError()
                connection.settimeout(remaining)

            def read(size):
                result = bytearray()
                while len(result) < size:
                    timeout()
                    chunk = connection.recv(size - len(result))
                    if not chunk:
                        raise ValueError('Incomplete enrollment reply.')
                    result.extend(chunk)
                return bytes(result)

            timeout()
            connection.connect(str(endpoint))
            if not trusted_capture_peer(connection):
                return None
            timeout()
            connection.sendall(struct.pack('!I', len(body)) + body)
            connection.shutdown(socket.SHUT_WR)
            size, = struct.unpack('!I', read(4))
            if not 0 < size <= 1024:
                return None
            value = reader.json_body(read(size))
            timeout()
            if connection.recv(1):
                return None
        if reader.seal(before) != reader.seal(endpoint.lstat()):
            return None
        profile.verify()
        result = value.get('result')
        if (set(value) == {'schema', 'ok', 'result'} and value['schema'] == schema and value['ok'] is True
                and type(result) is dict and result.get('origin') == config['origin']):
            return result
    except (OSError, ValueError, RuntimeError):
        pass
    return None


def _read_recovery_enrollment(profile, reader, config):
    reply = _recovery_bootstrap_request(profile, reader, config, 'bootstrap-enrollment-state', {})
    if reply is not None and set(reply) == {'origin', 'stage'} and type(reply['stage']) is str and reply['stage'] in _ENROLLMENT_STAGES:
        return reply['stage']
    return None


_BROWSER_KEY_ROUTES = {'/v1/sentinel/enrollment/save-key': 'bootstrap-browser-deliver',
                       '/v1/sentinel/enrollment/confirm-key': 'bootstrap-browser-confirm'}


def _recovery_config(reader, profile):
    config = reader.json_body(profile.body)
    if (set(config) != {'schema', 'origin', 'directory', 'imageId', 'listenPort', 'statusSocket'}
            or config['schema'] != 'orbis.sentinel-recovery-config.v1'
            or type(config['listenPort']) is not int or not 1024 <= config['listenPort'] <= 65535
            or type(config['imageId']) is not str or not re.fullmatch(r'sha256:[a-f0-9]{64}', config['imageId'])):
        raise ValueError('Invalid Sentinel profile.')
    for key in ('directory', 'statusSocket'):
        value = config[key]
        if (type(value) is not str or not 0 < len(value) <= 4096 or '\0' in value
                or not value.startswith('/') or os.path.normpath(value) != value
                or os.path.realpath(value) != value):
            raise ValueError('Invalid Sentinel profile.')
    return config, _recovery_portal_url(config['origin'])


def sentinel_browser_key(route, body):
    operation = _BROWSER_KEY_ROUTES[route]
    reader = _recovery_reader()
    request = reader.json_body(body)
    hashes = {'operationId', 'reviewSha256', 'planSha256', 'keyRevision', 'deliveryEpoch'}
    saving = operation == 'bootstrap-browser-deliver'
    extra = {'handoff'} if saving else {'handoff', 'recoveryKey'}
    if (set(request) != hashes | extra
            or any(type(request[name]) is not str or not re.fullmatch(r'[a-f0-9]{64}', request[name]) for name in hashes)
            or type(request['handoff']) is not str or not re.fullmatch(r'[A-Za-z0-9_-]{43}', request['handoff'])
            or not saving and (type(request['recoveryKey']) is not str
                               or not re.fullmatch(r'orbis-recovery-[A-Za-z0-9_-]{43}', request['recoveryKey']))):
        raise ValueError('Recovery handoff request is invalid.')
    profile = reader.PinnedFile(_RECOVERY_PROFILE, limit=16384, private=True)
    try:
        config, _ = _recovery_config(reader, profile)
        if _recovery_unit_state() != 'active':
            raise ValueError('Recovery handoff service is unavailable.')
        reply = _recovery_bootstrap_request(profile, reader, config, operation, request)
        if reply is not None:
            if saving and set(reply) == {'origin', 'recoveryKey'} and type(reply['recoveryKey']) is str and re.fullmatch(
                    r'orbis-recovery-[A-Za-z0-9_-]{43}', reply['recoveryKey']):
                return {'recoveryKey': reply['recoveryKey']}
            if not saving and reply == {'origin': config['origin'], 'state': 'acknowledged'}:
                return {'state': 'acknowledged'}
        raise ValueError('Recovery handoff could not be verified.')
    finally:
        profile.close()


def sentinel_recovery_access(installation_root: Path | None = None):
    def result(state, portal_url=None, unit_state=None):
        return {'version': 1, 'state': state, 'portalUrl': portal_url, 'unitState': unit_state}

    try:
        try:
            before = _RECOVERY_PROFILE.lstat()
        except FileNotFoundError:
            before = None
        reader = _recovery_reader()
        try:
            profile = reader.PinnedFile(_RECOVERY_PROFILE, limit=16384, private=True)
        except FileNotFoundError:
            if before is not None:
                return result('unavailable')
            if installation_root is not None:
                try:
                    authority = HOST.AUTHORITY
                    with authority.protected_directory(installation_root) as directory:
                        if stat.S_IMODE(os.fstat(directory).st_mode) != 0o700:
                            return result('storage-review')
                        with (authority.protected_file(directory, '.env', 1024 * 1024, digest_only=True),
                              authority.protected_file(directory, HOST.STATE_NAME, 16384, digest_only=True)):
                            return result('missing')
                except (FileNotFoundError, ValueError):
                    return result('storage-review')
            return result('missing')
        try:
            if before is None or profile.identity != reader.seal(before):
                return result('unavailable')
            config, portal_url = _recovery_config(reader, profile)
            try:
                unit_state = _recovery_unit_state()
            except (OSError, subprocess.SubprocessError):
                unit_state = 'unknown'
            observed = result('configured', portal_url, unit_state)
            if unit_state == 'active':
                enrollment = _read_recovery_enrollment(profile, reader, config)
                if enrollment is not None:
                    observed['enrollment'] = enrollment
            profile.verify()
            return observed
        finally:
            profile.close()
    except (OSError, ValueError, RecursionError):
        return result('unavailable')


_SENTINEL_SYSTEM_READINGS = 'orbis-sentinel.system-readings.v1'


def sentinel_system_readings(socket_path=Path('/run/orbis-sentinel/api.sock')):
    unavailable = {'schema': _SENTINEL_SYSTEM_READINGS, 'state': 'unavailable', 'ageMs': None, 'sample': None}
    safe_integer = 2 ** 53 - 1

    def number(value, limit):
        return type(value) in (int, float) and 0 <= value <= limit

    def integer(value):
        return type(value) is int and 0 <= value <= safe_integer

    try:
        value = _read_sentinel_local(socket_path, 'system-readings')
        if (type(value) is not dict or set(value) != set(unavailable) or value['schema'] != _SENTINEL_SYSTEM_READINGS
                or value['state'] not in ('ready', 'starting', 'stale', 'unavailable')
                or (value['ageMs'] is not None and not integer(value['ageMs']))):
            return unavailable
        sample = value['sample']
        if value['state'] != 'ready':
            return value if sample is None else unavailable
        if (not integer(value['ageMs']) or type(sample) is not dict
                or set(sample) != {'sampledAt', 'cpu', 'memory'} or not integer(sample['sampledAt']) or sample['sampledAt'] == 0):
            return unavailable
        cpu, memory = sample['cpu'], sample['memory']
        if (type(cpu) is not dict or set(cpu) != {'model', 'reportedClockGHz', 'totalPercent', 'perCorePercent', 'uptimeSeconds'}
                or type(memory) is not dict or set(memory) != {'totalBytes', 'availableBytes', 'swapTotalBytes', 'swapFreeBytes'}):
            return unavailable
        model, cores, clock = cpu['model'], cpu['perCorePercent'], cpu['reportedClockGHz']
        if (not isinstance(model, str) or not 0 < len(model) <= 200 or model != model.strip()
                or any(ord(character) < 32 or ord(character) == 127 for character in model)
                or not number(clock, 100) or clock == 0 or not number(cpu['totalPercent'], 100)
                or not number(cpu['uptimeSeconds'], safe_integer) or type(cores) is not list
                or not 0 < len(cores) <= 256 or not all(number(core, 100) for core in cores)
                or not all(integer(count) for count in memory.values()) or memory['totalBytes'] <= 0
                or memory['availableBytes'] > memory['totalBytes'] or memory['swapFreeBytes'] > memory['swapTotalBytes']):
            return unavailable
        return value
    except (OSError, ValueError, TypeError, RecursionError, http.client.HTTPException):
        return unavailable

def core_capture_reader(service):
    reader = getattr(service, '_core_capture_reader', None)
    if reader is not None:
        return reader
    # Load the worker lazily: it imports this service's installed-manifest parser.
    with service.lock:
        reader = getattr(service, '_core_capture_reader', None)
        if reader is None:
            worker = load_script('orbis-host-core-capture-worker.py', 'orbis_native_core_read_worker')
            reader = CORE_CAPTURE_READER.CoreCaptureReader(worker, service.state_dir)
            service._core_capture_reader = reader
        return reader


def core_capture_admission(service):
    admission = getattr(service, '_core_capture_admission', None)
    if admission is not None:
        return admission
    with service.lock:
        admission = getattr(service, '_core_capture_admission', None)
        if admission is None:
            module = load_script('orbis-host-core-capture-service.py', 'orbis_native_core_admission_service')
            admission = (module, module.CoreCaptureService(service))
            service._core_capture_admission = admission
        return admission


CORE_CAPTURE_START_CAPABILITY = {
    'schema': 'orbis.core-capture-start-capability.v1', 'version': 1, 'preparationVersion': 2,
    'pointVersion': 3, 'sourceHoldVersion': 2, 'scope': 'controller-live-proxy.v1',
    'operations': ['prepare', 'admit'], 'admissionReplay': 'forbidden', 'publication': 'controller-restart.v1',
}
CORE_CAPTURE_SENTINEL_START_CAPABILITY = {
    **CORE_CAPTURE_START_CAPABILITY, 'schema': 'orbis.core-capture-sentinel-start-capability.v1',
    'operations': ['prepare-sentinel', 'admit'], 'publication': 'sentinel.v1',
    'automaticPublication': 'supervisor-terminal.v1',
}
CORE_CAPTURE_RESERVED_START_CAPABILITY = {
    **CORE_CAPTURE_START_CAPABILITY, 'schema': 'orbis.core-capture-reserved-start-capability.v1',
    'preparationVersion': 3, 'operations': ['prepare-reserved', 'prepare-reserved-sentinel', 'admit'],
    'reservation': 'before-source-drain', 'abort': 'positive-source-evidence.v1',
    'sentinelSelection': 'sentinel-start-capability.v1',
}


def core_capture_abort(service, kind):
    classes = {
        'complete': ('orbis-host-core-capture-abort.py', 'CoreCaptureAbort'),
        'empty': ('orbis-host-core-capture-empty-abort.py', 'CoreCaptureEmptyAbort'),
        'unused': ('orbis-host-core-capture-unused-abort.py', 'CoreCaptureUnusedAbort'),
        'setup': ('orbis-host-core-capture-unused-abort.py', 'CoreCaptureSetupAbort'),
        'refused': ('orbis-host-core-capture-unused-abort.py', 'CoreCaptureRefusedAbort'),
    }
    filename, name = classes[kind]
    cached = getattr(service, '_core_capture_abort', {})
    if kind in cached:
        return cached[kind]
    admission, manager = core_capture_admission(service)
    with service.lock:
        cached = getattr(service, '_core_capture_abort', {})
        if kind not in cached:
            module = admission.W.load(filename, 'core_capture_abort_' + kind)
            cached[kind] = getattr(module, name)(manager, admission.W)
            service._core_capture_abort = cached
        return cached[kind]


def sentinel_start_available(service):
    worker = load_script('orbis-host-core-capture-worker.py', 'sentinel_start_profile_worker')
    custody = worker.load('orbis-host-sentinel-capture.py', 'sentinel_start_profile')
    profile = custody.SentinelCaptureCustody(SimpleNamespace(state=Path(service.state_dir)), worker, None)._profile()
    return profile is not None and profile['schema'] == 'orbis.host.sentinel-capture-profile.v2'
CORE_CAPTURE_PREPARATION_RECOVERY_CAPABILITY = {
    'schema': 'orbis.core-capture-preparation-recovery-capability.v1', 'version': 1,
    'preparationVersion': 3, 'intentVersion': 1, 'operations': ['reconcile-preparation', 'preparation'],
    'createsReservation': False, 'releasesCapture': False, 'admissionReplay': 'forbidden',
}


def core_capture_completion(service):
    completion = getattr(service, '_core_capture_completion', None)
    if completion is not None:
        return completion
    admission, manager = core_capture_admission(service)
    with service.lock:
        completion = getattr(service, '_core_capture_completion', None)
        if completion is None:
            completion = admission.COMPLETION.CoreCaptureCompletion(manager, admission.W)
            service._core_capture_completion = completion
        return completion


def core_capture_restart_retirement(service):
    cached = getattr(service, '_core_capture_restart_retirement', None)
    if cached is not None:
        return cached
    admission, manager = core_capture_admission(service)
    with service.lock:
        cached = getattr(service, '_core_capture_restart_retirement', None)
        if cached is None:
            module = load_script('orbis-host-core-capture-restart-retirement.py', 'orbis_native_capture_restart_retirement')
            cached = module.CoreCaptureRestartRetirement(manager, admission.W)
            service._core_capture_restart_retirement = cached
        return cached


def core_capture_sentinel_reader(service):
    cached = getattr(service, '_core_capture_sentinel_reader', None)
    if cached is not None:
        return cached
    admission, manager = core_capture_admission(service)
    module = load_script('orbis-host-sentinel-reader.py', 'orbis_native_sentinel_reader')
    result = module, module.SentinelPublicationReader(manager, admission.W)
    service._core_capture_sentinel_reader = result
    return result


CONTROLLER_HANDOFF_BASE = '/v1/sentinel/controller-handoff'
CONTROLLER_HANDOFF_STATUS = re.compile(CONTROLLER_HANDOFF_BASE + r'/([a-f0-9-]{36})/status')
CONTROLLER_HANDOFF_POSTS = {CONTROLLER_HANDOFF_BASE + '/' + action: action
                            for action in ('plan', 'apply', 'return', 'return-approved', 'return-readiness')}


def _accept_observation(handler, label):
    handler.close_connection = True
    if not trusted_capture_peer(handler.connection):
        handler.send_json(403, {'error': f'{label} is unavailable.'})
        return False
    if (handler.headers.get_all('Content-Length', []) not in ([], ['0'])
            or any(name in handler.headers for name in ('Transfer-Encoding', 'Content-Encoding', 'Content-Type'))):
        handler.send_json(400, {'error': f'{label} does not accept a request body.'})
        return False
    return True


class Handler(http.server.BaseHTTPRequestHandler):
    server: UnixHTTPServer

    def log_message(self, format: str, *args: object) -> None:
        pass

    def send_json(self, status: int, data: dict) -> None:
        body = json.dumps(data, separators=(",", ":")).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)
        self.wfile.flush()

    def body(self, limit: int = BODY_LIMIT) -> dict:
        length = self.headers.get("Content-Length", "")
        if not length.isascii() or not length.isdecimal() or not 0 < int(length) <= limit:
            raise ValueError("request body length is invalid")
        data = json.loads(self.rfile.read(int(length)))
        if not isinstance(data, dict):
            raise ValueError("request body must be an object")
        return data

    def credential_route(self, method):
        """Dedicated bounded framing; no generic JSON/control relay or fallback."""
        self.close_connection = True
        routes = {('GET', '/v1/credentials/admission'): 'admission',
                  ('GET', '/v1/credentials/change-admission'): 'change-admission',
                  ('POST', '/v1/credentials/prepare'): 'prepare',
                  ('POST', '/v1/credentials/complete'): 'complete',
                  ('POST', '/v1/credentials/counter-challenge'): 'counter-challenge',
                  ('POST', '/v1/credentials/counter-complete'): 'counter-complete',
                  ('POST', '/v1/credentials/counter-floors'): 'counter-floors',
                  ('POST', '/v1/credentials/ownership-prepare'): 'ownership-prepare',
                  ('POST', '/v1/credentials/ownership-check'): 'ownership-check',
                  ('POST', '/v1/credentials/ownership-complete'): 'ownership-complete'}
        operation = routes.get((method, self.path))
        if operation is None:
            self.send_json(404, {'error': 'Credential route is unavailable.'})
            return
        try:
            if (len(self.headers.get_all('Host', [])) != 1 or self.headers.get('Host') != 'orbis'
                    or self.headers.get('Transfer-Encoding') is not None
                    or self.headers.get('Content-Encoding') is not None):
                raise ValueError('Invalid credential framing')
            lengths = self.headers.get_all('Content-Length', [])
            if method == 'GET':
                if lengths not in ([], ['0']) or self.headers.get('Content-Type') is not None:
                    raise ValueError('Invalid credential framing')
                data = {}
            else:
                if (len(lengths) != 1 or not re.fullmatch(r'[1-9][0-9]{0,5}', lengths[0])
                        or not 1 <= int(lengths[0]) <= 196608
                        or self.headers.get_all('Content-Type', []) != ['application/json']):
                    raise ValueError('Invalid credential framing')
                deadline = time.monotonic() + CREDENTIAL_BODY_TIMEOUT
                body = bytearray()
                while len(body) < int(lengths[0]):
                    remaining = deadline - time.monotonic()
                    if remaining <= 0:
                        raise ValueError('Credential body deadline expired')
                    self.connection.settimeout(remaining)
                    block = self.rfile.read1(min(65536, int(lengths[0]) - len(body)))
                    if not block:
                        raise ValueError('Incomplete credential body')
                    body.extend(block)
                data = _recovery_reader().json_body(bytes(body))
            self.connection.settimeout(180)
            result = self.server.service.credential_request(self.connection, operation, data)
            self.send_json(200, result)
        except Exception:
            self.send_json(503, {'error': 'Credential synchronization is unavailable; protected recovery needs review.'})

    def controller_handoff_route(self, *, action=None, identifier=None):
        self.close_connection = True
        module = load_script('orbis-host-controller-handoff.py', 'orbis_controller_handoff')
        authorized = trusted_capture_peer(self.connection) and (action != 'return' or module.root_operator(self.connection))
        if not authorized:
            self.send_json(403, {'error': 'Controller recovery handoff is unavailable.'})
            return
        launch = None
        try:
            if (self.headers.get_all('Host', []) != ['orbis']
                    or any(name in self.headers for name in ('Transfer-Encoding', 'Content-Encoding'))):
                raise ValueError('Invalid controller handoff framing.')
            lengths = self.headers.get_all('Content-Length', [])
            if action is None:
                if lengths not in ([], ['0']) or self.headers.get_all('Content-Type', []):
                    raise ValueError('Controller recovery status does not accept a request body.')
                result = self.server.service.controller_handoffs(module).status(identifier)
            else:
                maximum = {'return-approved': 256, 'return-readiness': 384}.get(action, 128)
                if (len(lengths) != 1 or not re.fullmatch(r'[1-9][0-9]{0,2}', lengths[0])
                        or int(lengths[0]) > maximum or self.headers.get_all('Content-Type', []) != ['application/json']):
                    raise ValueError('Invalid controller handoff framing.')
                size = int(lengths[0])
                deadline = time.monotonic() + 2
                body = bytearray()
                while len(body) < size:
                    remaining = deadline - time.monotonic()
                    if remaining <= 0:
                        raise ValueError('Controller handoff request expired.')
                    self.connection.settimeout(remaining)
                    chunk = self.rfile.read1(size - len(body))
                    if not chunk:
                        raise ValueError('Controller handoff request is incomplete.')
                    body.extend(chunk)
                service = self.server.service.controller_handoffs(module)
                data = service.read(bytes(body))
                if action == 'plan':
                    result = service.review(self.connection, data)
                elif action == 'return-readiness':
                    result = service.provider.return_readiness(self.connection, data)
                elif action == 'return-approved':
                    if (type(data) is not dict or set(data) != {'planId', 'approvalId'}
                            or not module.matches(module.UUID, data['planId'])
                            or not module.matches(module.HASH, data['approvalId'])):
                        raise ValueError('Choose one approved controller recovery handoff.')
                    result, launch = service.return_approved(self.connection, data['planId'], data['approvalId'])
                else:
                    if set(data) != {'planId'} or not module.matches(module.UUID, data['planId']):
                        raise ValueError('Choose one reviewed controller recovery handoff.')
                    if action == 'apply':
                        result, launch = service.apply(self.connection, data['planId'])
                    else:
                        result, launch = service.return_to_orbis(data['planId'])
        except module.OPERATION_ERRORS:
            self.send_json(409, {'error': 'The controller recovery handoff needs review.'})
            return
        try:
            self.connection.settimeout(2)
            pending = action in {'apply', 'return', 'return-approved'} and result['state'] in module.PENDING
            self.send_json(202 if pending else 200, result)
        finally:
            if launch is not None:
                launch()

    def do_GET(self) -> None:
        if getattr(self.server.service, 'credentials_only', False) is True:
            return CredentialHandler.do_GET(self)
        handoff = CONTROLLER_HANDOFF_STATUS.fullmatch(self.path)
        if handoff:
            self.controller_handoff_route(identifier=handoff[1])
            return
        if self.path.startswith('/v1/credentials'):
            self.credential_route('GET')
            return
        if self.path == '/v1/tailscale/setup':
            self.send_json(200, self.server.service.tailnet_setup)
            return
        if self.path in ('/v1/tailscale/status', '/v1/tailscale/routes', '/v1/tailscale/auth-routes'):
            if not _accept_observation(self, 'Tailscale status'):
                return
            service = self.server.service
            if self.path.endswith('/status'):
                status = DISCOVERY.tailscale_status(service.root, service.context)
            elif self.path.endswith('/auth-routes'):
                status = DISCOVERY.tailscale_auth_routes(service.root, service.context)
            else:
                status = DISCOVERY.tailscale_routes(service.root, service.context, probes=service.tailscale_probes,
                                                   connect=service.tailscale_tcp.connect,
                                                   udp_ready=service.tailscale_tcp.udp.routes)
            self.send_json(200, status)
            return
        if self.path == '/v1/sentinel/update-progress':
            if not _accept_observation(self, 'Sentinel update progress'):
                return
            try:
                installer = _sentinel_installer()
                progress = installer.read_update_progress()
            except (OSError, ValueError, AttributeError, ImportError):
                progress = {'version': 1, 'available': False, 'jobs': []}
            self.send_json(200, progress)
            return
        if self.path == '/v1/sentinel/console':
            if not trusted_capture_peer(self.connection):
                self.send_json(403, {'error': 'Unavailable'})
                return
            try:
                page = _read_sentinel_local(Path('/run/orbis-sentinel/api.sock'), 'console')
                if (type(page) is not dict or set(page) != {'version', 'html'} or type(page['version']) is not int
                        or page['version'] != 1 or type(page['html']) is not str or not page['html'].startswith('<!doctype html>')):
                    raise ValueError('Invalid Sentinel console')
            except (OSError, ValueError, TypeError, RecursionError, http.client.HTTPException):
                self.send_json(503, {'error': 'Unavailable'})
                return
            self.send_json(200, page)
            return
        if self.path == '/v1/sentinel/status':
            if not trusted_capture_peer(self.connection):
                self.send_json(403, {'error': 'Sentinel status is unavailable.'})
                return
            self.send_json(200, sentinel_component_status())
            return
        if self.path in ('/v1/sentinel/recovery-access', '/v1/sentinel/recovery-transport',
                         '/v1/sentinel/tailscale-recovery-status'):
            if not _accept_observation(self, 'Sentinel recovery access'):
                return
            if self.path.endswith('/recovery-access'):
                self.send_json(200, sentinel_recovery_access(self.server.service.root))
                return
            if self.path.endswith('/tailscale-recovery-status'):
                try:
                    installer = _sentinel_installer()
                    status = installer.read_secondary_recovery_status()
                except (OSError, ValueError, AttributeError, ImportError):
                    status = {'state': 'check-recovery-setup', 'url': None}
                self.send_json(200, status)
                return
            try:
                recovery = load_script('orbis-host-recovery-admission.py', 'orbis_recovery_transport_readback')
                portal = recovery.prepared_local_transport(self.server.service)
            except (OSError, ValueError, RuntimeError, subprocess.SubprocessError, AttributeError, TypeError, KeyError):
                portal = None
            self.send_json(200, {'version': 1, 'portalUrl': portal})
            return
        if self.path == '/v1/sentinel/system-readings':
            if not trusted_capture_peer(self.connection):
                self.send_json(403, {'error': 'Sentinel system readings are unavailable.'})
                return
            if self.headers.get_all('Content-Length', []) not in ([], ['0']) or 'Transfer-Encoding' in self.headers:
                self.send_json(400, {'error': 'Sentinel system readings do not accept a request body.'})
                return
            self.send_json(200, sentinel_system_readings())
            return
        if self.path == '/v1/core-captures/restart-retirement-capability':
            if not trusted_capture_peer(self.connection):
                self.send_json(403, {'error': 'Capture recovery observation is unavailable.'})
                return
            module = load_script('orbis-host-core-capture-restart-retirement.py', 'orbis_native_capture_restart_capability')
            self.send_json(200, module.READER_CAPABILITY)
            return
        if self.path == '/v1/sentinel-observer/capability':
            if not trusted_capture_peer(self.connection):
                self.send_json(403, {'error': 'Observer capability is unavailable'})
                return
            self.send_json(200, {'version': 1, 'capability': 'sentinel-observer.v1', 'activation': 'orbis-observer-v1'})
            return
        if self.path == '/v1/core-captures/capabilities':
            if not trusted_capture_peer(self.connection):
                self.send_json(403, {'error': 'Capture transfer is unavailable.'})
                return
            self.send_json(200, CORE_CAPTURE_START_CAPABILITY)
            return
        if self.path == '/v1/core-captures/sentinel-start-capability':
            if not trusted_capture_peer(self.connection):
                self.send_json(403, {'error': 'Capture transfer is unavailable.'})
                return
            try:
                self.send_json(200, {**CORE_CAPTURE_SENTINEL_START_CAPABILITY,
                                     'available': sentinel_start_available(self.server.service)})
            except (OSError, ValueError, RuntimeError, TypeError, KeyError):
                self.send_json(503, {'error': 'The snapshot publisher is unavailable.'})
            return
        if self.path in {'/v1/core-captures/reserved-start-capability', '/v1/core-captures/refused-abort-capability'}:
            if not trusted_capture_peer(self.connection):
                self.send_json(403, {'error': 'Capture transfer is unavailable.'})
                return
            if self.path.endswith('/reserved-start-capability'):
                result = CORE_CAPTURE_RESERVED_START_CAPABILITY
            else:
                module = load_script('orbis-host-core-capture-unused-abort.py', 'core_capture_refused_capability')
                result = module.REFUSED_CAPABILITY
            self.send_json(200, result)
            return
        if self.path == '/v1/core-captures/sentinel-publication-capability':
            if not trusted_capture_peer(self.connection):
                self.send_json(403, {'error': 'Capture transfer is unavailable.'})
                return
            module = load_script('orbis-host-sentinel-reader.py', 'orbis_native_sentinel_reader_capability')
            self.send_json(200, module.CAPABILITY)
            return
        if self.path == '/v1/core-captures/preparation-recovery-capability':
            if not trusted_capture_peer(self.connection):
                self.send_json(403, {'error': 'Capture transfer is unavailable.'})
                return
            self.send_json(200, CORE_CAPTURE_PREPARATION_RECOVERY_CAPABILITY)
            return
        if self.path in {"/v1/core-operation/progress", "/v2/core-operation/progress"}:
            if not trusted_capture_peer(self.connection):
                self.send_json(403, {"error": "core operation peer is unavailable"})
                return
            try:
                progress = self.server.service.core_operation_progress()
                if self.path == "/v1/core-operation/progress":
                    progress = component_runner().progress_protocol().legacy_progress(progress)
                elif self.headers.get("X-Orbis-Progress") == "components" and self.headers.get("X-Orbis-Diagnostics") == "1":
                    progress = self.server.service.interruption_details(progress)
                elif self.headers.get("X-Orbis-Progress") != "components":
                    progress = component_runner().progress_protocol().phase_progress(progress)
                self.send_json(200, progress)
            except (OSError, ValueError, RuntimeError, TypeError, KeyError):
                self.send_json(503, {"error": "Core progress is unavailable"})
            return
        if self.path in {"/v3/controller-capture-authority/capability", "/v1/retained-restore/capability", "/v1/backup-archive/capability", "/v1/backup-volumes/capability"}:
            if not trusted_capture_peer(self.connection):
                self.send_json(403, {"error": "native helper peer is unavailable"})
                return
            try:
                kind = "volume" if self.path == "/v1/backup-volumes/capability" else "archive" if self.path == "/v1/backup-archive/capability" else "capture" if self.path.startswith("/v3/") else "restore"
                self.send_json(200, self.server.service.time_machine_capability(kind))
            except (OSError, ValueError, RuntimeError, TypeError):
                self.send_json(409, {"error": "Native helper contracts require a complete protected installation."})
            return
        if self.path == "/v1/retained-restore/candidate-resume-capability":
            if not trusted_capture_peer(self.connection):
                self.send_json(403, {"error": "retained restore peer is unavailable"})
                return
            self.send_json(200, {"version": 1, "protocol": "root-candidate-resume.v1", "leaseMilliseconds": 900000,
                                 "requiresAppCapability": "orbis.retained-app-activation.v1", "normalBootstrap": "root-normal-bootstrap.v1",
                                 "ordinaryWritesHeldUntilBootstrap": True})
            return
        if self.path == "/v1/portable-restore/capability":
            if not trusted_capture_peer(self.connection):
                self.send_json(403, {"error": "portable restore peer is unavailable"})
                return
            self.send_json(200, {"version": 1, "mountPolicy": "orbis.portable-mount-policy.v1", "prepare": False, "activation": False})
            return
        if self.path == "/v2/controller-capture-authority/capability":
            self.send_json(200, {"version": 2, "capability": "controller-capture-authority.v2"})
            return
        if self.path in {"/v1/proxy-host-identity", "/v1/proxy-host-identity/capability"}:
            if not trusted_capture_peer(self.connection):
                self.send_json(403, {"error": "proxy identity peer is unavailable"})
                return
            if self.path.endswith("/capability"):
                self.send_json(200, {"version": 1, "capability": "proxy-host-identity.v1"})
                return
            try:
                self.send_json(200, self.server.service.proxy_host_identity())
            except (OSError, ValueError, RuntimeError, TypeError, subprocess.SubprocessError):
                self.send_json(409, {"code": "PROXY_LAYOUT_MIGRATION_REQUIRED", "message": "The proxy needs an explicit host identity layout migration before coherent capture. Existing data was preserved."})
            return
        if self.path == "/v1/core-operation/maintenance":
            if not trusted_capture_peer(self.connection):
                self.send_json(403, {"error": "core operation peer is unavailable"})
                return
            self.send_json(200, self.server.service.core_operation_maintenance(status_read=True, direction=self.headers.get("X-Orbis-Direction") == "1"))
            return
        if self.path == "/v1/retained-restore/maintenance":
            if not trusted_capture_peer(self.connection):
                self.send_json(403, {"error": "retained restore peer is unavailable"})
                return
            try:
                result = self.server.service.restore_maintenance()
            except HOST.AUTHORITY.LAYOUT.LayoutError:
                result = {"state": "recovery"}
            except (OSError, ValueError, RuntimeError, TypeError):
                result = {"state": "checking"}
            self.send_json(200, result)
            return
        if self.path == "/v1/retained-restore/capability":
            self.send_json(200, {"version": 1, "capability": "retained-restore-transaction.v1"})
            return
        if self.path == "/v1/controller-capture-authority/capability":
            self.send_json(200, {"version": 1, "capability": "controller-capture-authority.v1"})
            return
        if self.path == "/v1/controller-capture-fence/capability":
            self.send_json(200, {"version": 1, "capability": "controller-capture-fence.v1"})
            return
        if self.path == "/v1/controller-publication/capability":
            self.send_json(200, {"version": 1, "capability": "controller-publication.v1"})
            return
        if self.path == "/v1/controller-config/capability":
            self.send_json(200, {"version": 1, "capability": "controller-config.v1"})
            return
        if self.path == "/v1/discovery/status":
            self.send_json(200, self.server.service.discovery.policy_status())
            return
        if self.path == "/v1/discovery/interfaces":
            self.send_json(200, self.server.service.discovery.inventory())
            return
        if self.path == "/v1/drives":
            self.send_json(200, self.server.service.drives.read())
            return
        if self.path == "/v1/sensors":
            self.send_json(200, SENSORS.read())
            return
        if self.path == "/v1/processes":
            self.send_json(200, PROCESSES.read())
            return
        if self.path == "/v1/telemetry":
            self.send_json(200, TELEMETRY.read())
            return
        if self.path == "/v1/status":
            try:
                self.send_json(200, self.server.service.status())
            except (OSError, ValueError, RuntimeError):
                self.send_json(503, {"error": "host status is unavailable"})
            return
        if self.path == "/v1/restart":
            try:
                self.send_json(200, self.server.service.restart_status())
            except (OSError, ValueError, RuntimeError):
                self.send_json(503, {"error": "server restart status is unavailable"})
            return
        if self.path == "/v1/packages":
            try:
                self.send_json(200, PACKAGES.inventory())
            except ValueError as error:
                tools = PACKAGES.setup_tools()
                self.send_json(200, {"available": False, "operatingSystem": PACKAGES.system_name(), "reason": str(error),
                                     **({"setupPackages": tools[1]} if tools else {})})
            except (OSError, RuntimeError, SystemError):
                self.send_json(503, {"error": "host package inventory is unavailable"})
            return
        if self.path == "/v1/packages/job":
            try:
                self.send_json(200, self.server.service.package_job_status())
            except (OSError, ValueError, RuntimeError, subprocess.SubprocessError):
                self.send_json(503, {"error": "host package job status is unavailable"})
            return
        parsed = urlsplit(self.path)
        if parsed.path != "/v1/packages/changelog" or parsed.fragment:
            self.send_json(404, {"error": "not found"})
            return
        try:
            parameters = parse_qs(parsed.query, keep_blank_values=True)
            if set(parameters) != {"name"} or len(parameters["name"]) != 1:
                raise ValueError("choose one package name")
            self.send_json(200, PACKAGES.changelog(parameters["name"][0]))
        except ValueError as error:
            self.send_json(409, {"error": str(error)})
        except (OSError, RuntimeError, SystemError):
            self.send_json(503, {"error": "package changelog is unavailable"})

    def do_POST(self) -> None:
        if getattr(self.server.service, 'credentials_only', False) is True:
            return CredentialHandler.do_POST(self)
        if self.path == '/v1/ingress/attest':
            self.close_connection = True
            if not trusted_capture_peer(self.connection):
                self.send_json(403, {'error': 'Ingress attestation is unavailable.'})
                return
            lengths = self.headers.get_all('Content-Length', [])
            if (self.headers.get_all('Host', []) != ['orbis']
                    or self.headers.get_all('Content-Type', []) != ['application/json']
                    or any(name in self.headers for name in ('Transfer-Encoding', 'Content-Encoding'))
                    or len(lengths) != 1 or not re.fullmatch(r'[1-9][0-9]{0,2}', lengths[0])
                    or int(lengths[0]) > 256):
                self.send_json(400, {'error': 'Invalid ingress attestation request.'})
                return
            try:
                self.connection.settimeout(2)
                length = int(lengths[0])
                body = self.rfile.read(length)
                if len(body) != length:
                    raise ValueError('Incomplete ingress attestation request.')
                request = DISCOVERY.unique_json(body)
                service = self.server.service
                verified = DISCOVERY.ingress_attest_connection(service.root, service.context, request)
            except (OSError, ValueError, TypeError):
                verified = False
            self.send_json(200, {'version': 1, 'verified': verified})
            return
        if self.path == '/v1/tailscale/enroll-apps':
            self.close_connection = True
            authority = load_script('orbis-host-controller-handoff.py', 'orbis_tailscale_enrollment_peer')
            if not authority.root_operator(self.connection):
                self.send_json(403, {'error': 'Tailscale app enrollment requires a local root operator.'})
                return
            lengths = self.headers.get_all('Content-Length', [])
            if (self.headers.get_all('Host', []) != ['localhost']
                    or self.headers.get_all('Content-Type', []) != ['application/json']
                    or any(name in self.headers for name in ('Transfer-Encoding', 'Content-Encoding'))
                    or len(lengths) != 1 or not re.fullmatch(r'[1-9][0-9]{0,2}', lengths[0])
                    or int(lengths[0]) > 128):
                self.send_json(400, {'error': 'Invalid Tailscale app enrollment request.'})
                return
            try:
                self.connection.settimeout(2)
                data = DISCOVERY.unique_json(self.rfile.read(int(lengths[0])))
                manager = self.server.service.tailscale_enrollment
                if data != {'installation': manager.installation}:
                    raise ValueError('Tailscale enrollment targets a different Orbis installation')
                self.send_json(200, manager.reconcile(requested=True))
            except (OSError, ValueError, TypeError):
                self.send_json(409, {'error': 'The selected installation could not be verified for Tailscale app enrollment.'})
            return
        if self.path in CONTROLLER_HANDOFF_POSTS:
            self.controller_handoff_route(action=CONTROLLER_HANDOFF_POSTS[self.path])
            return
        if self.path == '/v1/app-storage/observe':
            self.close_connection = True
            try:
                retention = self.headers.get_all('X-Orbis-App-Storage-Retention', [])
                if (not trusted_capture_peer(self.connection) or self.headers.get_all('Host', []) != ['orbis']
                        or self.headers.get('Transfer-Encoding') is not None or self.headers.get('Content-Encoding') is not None
                        or self.headers.get_all('Content-Type', []) != ['application/json']
                        or retention not in ([], ['origin-v1'])):
                    raise ValueError('Invalid storage observation framing')
                lengths = self.headers.get_all('Content-Length', [])
                if len(lengths) != 1 or not re.fullmatch(r'[1-9][0-9]{0,3}', lengths[0]) or int(lengths[0]) > 1024:
                    raise ValueError('Invalid storage observation length')
                deadline, body = time.monotonic() + 5, bytearray()
                while len(body) < int(lengths[0]):
                    remaining = deadline - time.monotonic()
                    if remaining <= 0:
                        raise ValueError('Storage observation body deadline expired')
                    self.connection.settimeout(remaining)
                    block = self.rfile.read1(min(1024, int(lengths[0]) - len(body)))
                    if not block:
                        raise ValueError('Incomplete storage observation body')
                    body.extend(block)
                module = load_script('orbis-host-app-storage.py', 'orbis_app_storage_for_request')
                request = module.PEER._json(bytes(body))
                if retention:
                    result = module.observe(self.server.service, self.connection, request, origin_retention=True)
                else:
                    result = module.observe(self.server.service, self.connection, request)
                self.send_json(200, result)
            except (OSError, ValueError, RuntimeError, TypeError, subprocess.SubprocessError):
                self.send_json(409, {'error': 'The app storage binding could not be verified.'})
            return
        if self.path in _BROWSER_KEY_ROUTES:
            self.close_connection = True
            try:
                if not trusted_capture_peer(self.connection):
                    self.send_json(403, {'error': 'Recovery handoff is unavailable.'})
                    return
                lengths = self.headers.get_all('Content-Length', [])
                if (len(lengths) != 1 or not re.fullmatch(r'[1-9][0-9]{0,3}', lengths[0]) or int(lengths[0]) > 1024
                        or self.headers.get_all('Content-Type', []) != ['application/json']
                        or any(name in self.headers for name in ('Transfer-Encoding', 'Content-Encoding'))):
                    self.send_json(400, {'error': 'Invalid recovery handoff.'})
                    return
                self.connection.settimeout(2)
                body = self.rfile.read(int(lengths[0]))
                if len(body) != int(lengths[0]):
                    raise ValueError('Recovery handoff body is incomplete.')
                self.send_json(200, sentinel_browser_key(self.path, body))
            except (OSError, ValueError, RuntimeError):
                self.send_json(409, {'error': 'Recovery handoff could not be completed.'})
            return
        if self.path.startswith('/v1/credentials'):
            self.credential_route('POST')
            return
        if self.path.startswith('/v1/selected-captures/'):
            self.close_connection = True
            started = False
            try:
                self.connection.settimeout(30)
                if not trusted_capture_peer(self.connection):
                    self.send_json(403, {'error': 'Selected capture is unavailable.'})
                    return
                match = re.fullmatch(r'/v1/selected-captures/(review|capability|([a-f0-9-]{36})/(bind|receipt|artifact|status))', self.path)
                length = self.headers.get('Content-Length', '')
                if (not match or self.headers.get('Transfer-Encoding') is not None
                        or self.headers.get('Content-Encoding') is not None
                        or len(self.headers.get_all('Content-Length', [])) != 1
                        or len(self.headers.get_all('Content-Type', [])) != 1
                        or self.headers.get('Content-Type') != 'application/json'
                        or not length.isascii() or not length.isdecimal() or not 1 <= int(length) <= BODY_LIMIT):
                    raise ValueError('Invalid selected capture request')
                request = CONTROLLER_IDENTITY.metadata(self.rfile.read(int(length)), byte_limit=BODY_LIMIT)
                module, manager = core_capture_admission(self.server.service)
                selected = module.W.SELECTED.SelectedCapture(self.server.service, manager.capture, module.H)
                operation = match[3] or match[1]
                if operation == 'capability':
                    if request != {}:
                        raise ValueError('Invalid selected capability request')
                    self.send_json(200, module.W.SELECTED.CAPABILITY)
                elif operation in {'review', 'bind'}:
                    with self.server.service.lock:
                        self.server.service.require_idle_core()
                        with module.H.host_lock(self.server.service.root) as descriptor:
                            reader = module.C.TX.APPS.Docker(self.server.service.context)
                            reader.lock_fd = descriptor
                            if operation == 'review':
                                if not isinstance(request, dict) or set(request) != {'appUrns'}:
                                    raise ValueError('Invalid selected storage review request')
                                result = selected.review(reader, request['appUrns'])
                            else:
                                result = selected.bind(reader, match[2], request)
                    self.send_json(200, result)
                elif operation == 'status':
                    if request != {}:
                        raise ValueError('Invalid selected status request')
                    self.send_json(200, selected.status(match[2]))
                elif operation == 'receipt':
                    if request != {}:
                        raise ValueError('Invalid selected receipt request')
                    receipt = selected.receipt(match[2])
                    self.send_json(200, {'version': 1, 'receiptSha256': module.W.SELECTED.digest(receipt), 'receipt': receipt})
                else:
                    if not isinstance(request, dict) or set(request) != {'receiptSha256'}:
                        raise ValueError('Invalid selected artifact request')
                    descriptor, receipt = selected.artifact(match[2], request['receiptSha256'])
                    try:
                        before = os.fstat(descriptor)
                        self.send_response(200)
                        self.send_header('Content-Type', 'application/octet-stream')
                        self.send_header('Content-Length', str(before.st_size))
                        self.send_header('Cache-Control', 'no-store')
                        self.end_headers()
                        started = True
                        digest, received = hashlib.sha256(), 0
                        while True:
                            body = os.read(descriptor, 65536)
                            if not body:
                                break
                            received += len(body)
                            if received > before.st_size:
                                raise ValueError('Selected artifact changed')
                            digest.update(body)
                            self.wfile.write(body)
                        if (received != before.st_size or digest.hexdigest() != receipt['artifact']['sha256']
                                or capture_stat(before) != capture_stat(os.fstat(descriptor))):
                            raise ValueError('Selected artifact changed')
                    finally:
                        os.close(descriptor)
            except (ValueError, OSError, RuntimeError):
                if not started:
                    self.send_json(409, {'error': 'Selected app storage needs review or recovery. No omitted app was stopped.'})
            return
        if self.path.startswith('/v1/core-captures/'):
            self.close_connection = True
            started = False
            try:
                self.connection.settimeout(15)
                if not trusted_capture_peer(self.connection):
                    started = True
                    self.send_json(403, {'error': 'Capture transfer is unavailable.'})
                    return
                match = re.fullmatch(r'/v1/core-captures/([a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12})/(status|checkpoint|completion|continuation|prepare|prepare-sentinel|prepare-reserved|prepare-reserved-sentinel|admit|preparation|reconcile-preparation|restart-retirement|sentinel-publication|sentinel-file|abort-intent(?:/status)?|abort-(?:prepare|status|finish)|abort-empty-(?:prepare|status|finish)|abort-(?:unused|setup|refused)-(?:settle|status))', self.path)
                length = self.headers.get('Content-Length', '')
                if (not match or self.headers.get('Transfer-Encoding') is not None
                        or self.headers.get('Content-Encoding') is not None
                        or len(self.headers.get_all('Content-Length', [])) != 1
                        or len(self.headers.get_all('Content-Type', [])) != 1
                        or self.headers.get('Content-Type') != 'application/json'
                        or not length.isascii() or not length.isdecimal() or not 1 <= int(length) <= 1024):
                    raise ValueError('Invalid capture transfer request')
                request = CONTROLLER_IDENTITY.metadata(self.rfile.read(int(length)), byte_limit=1024)
                if match[2].startswith('abort-'):
                    operation = match[2]
                    fields = ({'preparationSha256'} if operation.startswith('abort-intent') else
                              {'preparationSha256', 'decisionSha256', 'terminalSha256'} |
                              ({'approvalSha256', 'continuationSha256'} if operation.endswith('-finish') else set()))
                    if (not isinstance(request, dict) or set(request) != fields
                            or any(type(value) is not str or not re.fullmatch(r'[a-f0-9]{64}', value)
                                   for value in request.values())):
                        raise ValueError('Invalid fixed capture cancellation request')
                    if operation == 'abort-intent':
                        _, manager = core_capture_admission(self.server.service)
                        result = manager.abort_reserved(match[1], request)
                    elif operation == 'abort-intent/status':
                        result = core_capture_abort(self.server.service, 'complete').intent_status(match[1], request)
                    else:
                        parts = operation.split('-')
                        kind = parts[1] if len(parts) == 3 else 'complete'
                        handler = core_capture_abort(self.server.service, kind)
                        result = getattr(handler, parts[-1])(match[1], request)
                    started = True
                    self.send_json(200, result)
                elif match[2] == 'restart-retirement':
                    if (not isinstance(request, dict) or set(request) != {'pointReservationSha256'}
                            or type(request['pointReservationSha256']) is not str
                            or not re.fullmatch(r'[a-f0-9]{64}', request['pointReservationSha256'])):
                        raise ValueError('Invalid capture retirement observation')
                    result = core_capture_restart_retirement(self.server.service).observe(match[1], request['pointReservationSha256'])
                    started = True
                    self.send_json(200, result)
                elif match[2] in {'preparation', 'reconcile-preparation'}:
                    if (not isinstance(request, dict) or set(request) != {'pointReservationSha256'}
                            or type(request['pointReservationSha256']) is not str
                            or not re.fullmatch(r'[a-f0-9]{64}', request['pointReservationSha256'])):
                        raise ValueError('Invalid reserved preparation observation')
                    _, manager = core_capture_admission(self.server.service)
                    operation = manager.observe_reserved if match[2] == 'preparation' else manager.reconcile_reserved
                    result = operation(match[1], request)
                    started = True
                    self.send_json(200, result)
                elif match[2] in {'prepare', 'prepare-sentinel', 'prepare-reserved', 'prepare-reserved-sentinel', 'admit'}:
                    if match[2] != 'admit' and request != {}:
                        raise ValueError('Invalid capture preparation request')
                    if match[2] == 'admit' and (set(request) != {'preparationSha256', 'sourceHoldSha256'}
                            or any(type(value) is not str or not re.fullmatch(r'[a-f0-9]{64}', value) for value in request.values())):
                        raise ValueError('Invalid capture admission request')
                    _, manager = core_capture_admission(self.server.service)
                    if match[2] in {'prepare-sentinel', 'prepare-reserved-sentinel'}:
                        if not sentinel_start_available(self.server.service):
                            raise ValueError('Independent snapshot publication is not configured')
                        prepare = manager.prepare_reserved if match[2] == 'prepare-reserved-sentinel' else manager.prepare_bound
                        result = prepare(match[1], publication='sentinel.v1')
                    elif match[2] == 'prepare-reserved':
                        result = manager.prepare_reserved(match[1])
                    else:
                        result = manager.prepare_bound(match[1]) if match[2] == 'prepare' else manager.admit(match[1], request)
                    started = True
                    self.send_json(200, result)
                elif match[2] in {'sentinel-publication', 'sentinel-file'}:
                    _, reader = core_capture_sentinel_reader(self.server.service)
                    if match[2] == 'sentinel-publication':
                        result = reader.status(match[1], request)
                        started = True
                        self.send_json(200, result)
                    else:
                        with reader.open_file(match[1], request) as stream:
                            self.connection.settimeout(30)
                            started = True
                            self.send_response(200)
                            self.send_header('Content-Type', 'application/octet-stream')
                            self.send_header('Content-Length', str(stream.bytes))
                            self.send_header('Cache-Control', 'no-store')
                            self.end_headers()
                            while block := stream.read(65536):
                                self.wfile.write(block)
                            self.wfile.flush()
                elif match[2] in {'completion', 'continuation'}:
                    completion = core_capture_completion(self.server.service)
                    operation = completion.status if match[2] == 'completion' else completion.finish
                    result = operation(match[1], request)
                    started = True
                    self.send_json(200, result)
                elif match[2] == 'status':
                    reader = core_capture_reader(self.server.service)
                    result = reader.status(match[1], request)
                    started = True
                    self.send_json(200, result)
                else:
                    reader = core_capture_reader(self.server.service)
                    with reader.open_checkpoint(match[1], request) as checkpoint:
                        self.connection.settimeout(30)
                        started = True
                        self.send_response(200)
                        self.send_header('Content-Type', 'application/octet-stream')
                        self.send_header('Content-Length', str(checkpoint.bytes))
                        self.send_header('Cache-Control', 'no-store')
                        self.end_headers()
                        while block := checkpoint.read(65536):
                            self.wfile.write(block)
                        self.wfile.flush()
            except (OSError, ValueError, RuntimeError, TypeError, KeyError, subprocess.SubprocessError):
                if not started:
                    self.send_json(409, {'error': 'The captured checkpoint could not be verified.'})
            return
        if self.path.startswith('/v1/backup-volumes/'):
            self.close_connection = True
            try:
                self.connection.settimeout(15)
                if not trusted_capture_peer(self.connection):
                    self.send_json(403, {'error': 'App storage capture is unavailable.'})
                    return
                match = re.fullmatch(r'/v1/backup-volumes/([a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12})/(prepare|inventory|verify)', self.path)
                length = self.headers.get('Content-Length', '')
                if (not match or self.headers.get('Transfer-Encoding') is not None or self.headers.get('Content-Type') != 'application/json'
                        or not length.isascii() or not length.isdecimal() or not 1 <= int(length) <= 4096):
                    raise ValueError('invalid volume capture request')
                request = CONTROLLER_IDENTITY.metadata(self.rfile.read(int(length)), byte_limit=4096)
                self.connection.settimeout(330)
                body = self.server.service.capture_volumes(match[2], match[1], request)
                self.send_response(200)
                self.send_header('Content-Type', 'application/json')
                self.send_header('Content-Length', str(len(body)))
                self.send_header('Cache-Control', 'no-store')
                self.end_headers()
                self.wfile.write(body)
                self.wfile.flush()
            except (OSError, ValueError, RuntimeError, TypeError, KeyError, subprocess.SubprocessError):
                self.send_json(409, {'error': 'App storage capture needs recovery. Existing app data has not been changed.'})
            return
        if self.path.startswith('/v1/core-live-restoration/'):
            self.close_connection = True
            if not trusted_capture_peer(self.connection):
                self.send_json(403, {'error': 'Restore access is unavailable.'})
                return
            try:
                self.connection.settimeout(15)
                action = self.path.removeprefix('/v1/core-live-restoration/')
                length = self.headers.get('Content-Length', '')
                if (action not in {'admit', 'begin', 'status', 'wait', 'abort'} or self.headers.get('Transfer-Encoding') is not None
                        or self.headers.get('Content-Encoding') is not None or self.headers.get('Content-Type') != 'application/json'
                        or not length.isascii() or not length.isdecimal() or not 1 <= int(length) <= 16384
                        or len(self.headers.get_all('Content-Length', [])) != 1 or len(self.headers.get_all('Content-Type', [])) != 1):
                    raise ValueError('Restore request is invalid.')
                body = self.rfile.read(int(length))
                if len(body) != int(length):
                    raise ValueError('Restore request is truncated.')
                request = CONTROLLER_IDENTITY.metadata(body, byte_limit=16384)
                self.connection.settimeout(330)
                result = getattr(self.server.service.core_live_restorations(), action)(request, privileged_peer=True)
                self.send_json(200, result)
            except (OSError, ValueError, RuntimeError, TypeError, KeyError, subprocess.SubprocessError):
                self.send_json(409, {'error': 'Restore needs attention. Recovery information has been kept.'})
            return
        if self.path.startswith('/v1/core-restoration-review/'):
            self.close_connection = True
            try:
                self.connection.settimeout(15)
                if not trusted_capture_peer(self.connection):
                    raise ValueError('restoration review peer is unavailable')
                action = self.path.removeprefix('/v1/core-restoration-review/')
                length = self.headers.get('Content-Length', '')
                if (action not in {'review', 'status'} or self.headers.get('Transfer-Encoding') is not None
                        or self.headers.get('Content-Encoding') is not None
                        or self.headers.get('Content-Type') != 'application/json'
                        or not length.isascii() or not length.isdecimal() or not 1 <= int(length) <= 16384
                        or len(self.headers.get_all('Content-Length', [])) != 1
                        or len(self.headers.get_all('Content-Type', [])) != 1):
                    raise ValueError('restoration review request is invalid')
                body = self.rfile.read(int(length))
                if len(body) != int(length):
                    raise ValueError('restoration review request was truncated')
                request = CONTROLLER_IDENTITY.metadata(body, byte_limit=16384)
                self.connection.settimeout(330)
                result = getattr(self.server.service.core_restoration_reviews(), action)(request, privileged_peer=True)
                self.send_json(200, result)
            except (OSError, ValueError, RuntimeError, TypeError, KeyError, subprocess.SubprocessError):
                self.send_json(409, {'error': 'Restoration review needs protected review. Your saved data is unchanged.'})
            return
        if self.path.startswith('/v1/core-clean-target-reconciliation/'):
            self.close_connection = True
            try:
                self.connection.settimeout(15)
                if not trusted_capture_peer(self.connection):
                    raise ValueError('reconciliation peer is unavailable')
                action = self.path.removeprefix('/v1/core-clean-target-reconciliation/')
                length = self.headers.get('Content-Length', '')
                if (action not in {'prepare', 'status', 'wait'} or self.headers.get('Transfer-Encoding') is not None
                        or self.headers.get('Content-Encoding') is not None
                        or self.headers.get('Content-Type') != 'application/json'
                        or not length.isascii() or not length.isdecimal() or not 1 <= int(length) <= 16384
                        or len(self.headers.get_all('Content-Length', [])) != 1
                        or len(self.headers.get_all('Content-Type', [])) != 1):
                    raise ValueError('reconciliation request is invalid')
                body = self.rfile.read(int(length))
                if len(body) != int(length):
                    raise ValueError('reconciliation request was truncated')
                request = CONTROLLER_IDENTITY.metadata(body, byte_limit=16384)
                if action == 'wait':
                    self.connection.settimeout(1900)
                coordinator = self.server.service.core_clean_target_reconciliations()
                result = getattr(coordinator, action)(request, privileged_peer=True)
                self.send_json(202 if action == 'prepare' else 200, result)
            except (OSError, ValueError, RuntimeError, TypeError, KeyError, subprocess.SubprocessError):
                self.send_json(409, {'error': 'Reconciliation needs protected review. Your saved data is unchanged.'})
            return
        if self.path.startswith('/v1/core-restore-runtime/'):
            self.close_connection = True
            try:
                self.connection.settimeout(15)
                if not trusted_capture_peer(self.connection):
                    raise ValueError('runtime enrollment peer is unavailable')
                action = self.path.removeprefix('/v1/core-restore-runtime/')
                length = self.headers.get('Content-Length', '')
                if (action not in {'prepare', 'status', 'wait'} or self.headers.get('Transfer-Encoding') is not None
                        or self.headers.get('Content-Encoding') is not None
                        or self.headers.get('Content-Type') != 'application/json'
                        or not length.isascii() or not length.isdecimal() or not 1 <= int(length) <= 16384
                        or len(self.headers.get_all('Content-Length', [])) != 1
                        or len(self.headers.get_all('Content-Type', [])) != 1):
                    raise ValueError('runtime enrollment request is invalid')
                body = self.rfile.read(int(length))
                if len(body) != int(length):
                    raise ValueError('runtime enrollment request was truncated')
                request = CONTROLLER_IDENTITY.metadata(body, byte_limit=16384)
                if action == 'wait':
                    self.connection.settimeout(1900)
                coordinator = self.server.service.core_runtime_enrollments()
                result = getattr(coordinator, action)(request, privileged_peer=True)
                self.send_json(202 if action == 'prepare' else 200, result)
            except (OSError, ValueError, RuntimeError, TypeError, KeyError, subprocess.SubprocessError):
                self.send_json(409, {'error': 'Restore support needs review. Your saved data is unchanged.'})
            return
        if self.path.startswith('/v1/core-clean-target-preparation/'):
            self.close_connection = True
            try:
                self.connection.settimeout(15)
                if not trusted_capture_peer(self.connection):
                    raise ValueError('preparation peer is unavailable')
                action = self.path.removeprefix('/v1/core-clean-target-preparation/')
                length = self.headers.get('Content-Length', '')
                if (action not in {'prepare', 'status', 'wait'} or self.headers.get('Transfer-Encoding') is not None
                        or self.headers.get('Content-Type') != 'application/json'
                        or not length.isascii() or not length.isdecimal() or not 1 <= int(length) <= 16384):
                    raise ValueError('preparation request is invalid')
                body = self.rfile.read(int(length))
                if len(body) != int(length):
                    raise ValueError('preparation request was truncated')
                request = CONTROLLER_IDENTITY.metadata(body, byte_limit=16384)
                if action == 'wait':
                    self.connection.settimeout(1900)
                coordinator = self.server.service.core_clean_target_preparations()
                result = getattr(coordinator, action)(request, privileged_peer=True)
                self.send_json(202 if action == 'prepare' else 200, result)
            except (OSError, ValueError, RuntimeError, TypeError, KeyError, subprocess.SubprocessError):
                self.send_json(409, {'error': 'Restore preparation could not finish. Your saved data is unchanged.'})
            return
        if self.path.startswith('/v1/core-bootstrap-source-inspection/'):
            self.close_connection = True
            try:
                self.connection.settimeout(15)
                if not trusted_capture_peer(self.connection):
                    raise ValueError('bootstrap inspection peer is unavailable')
                action = self.path.removeprefix('/v1/core-bootstrap-source-inspection/')
                length = self.headers.get('Content-Length', '')
                if (action not in {'prepare', 'approve', 'status'} or self.headers.get('Transfer-Encoding') is not None
                        or self.headers.get('Content-Type') != 'application/json'
                        or not length.isascii() or not length.isdecimal() or not 1 <= int(length) <= 16384):
                    raise ValueError('bootstrap inspection request is invalid')
                body = self.rfile.read(int(length))
                if len(body) != int(length):
                    raise ValueError('bootstrap inspection request was truncated')
                request = CONTROLLER_IDENTITY.metadata(body, byte_limit=16384)
                self.connection.settimeout(1900)
                service = self.server.service
                coordinator = service.core_bootstrap_source_inspections()
                result = getattr(coordinator, action)(request, privileged_peer=True)
                self.send_json(200, result)
            except (OSError, ValueError, RuntimeError, TypeError, KeyError, subprocess.SubprocessError):
                self.send_json(409, {'error': 'The capture check could not finish. Your saved captures are unchanged.'})
            return
        if (self.path.startswith('/v1/core-portable-enrollment/') or self.path.startswith('/v1/core-restore-inspection/')
                or self.path.startswith('/v1/core-local-restore-inspection/')):
            self.close_connection = True
            try:
                self.connection.settimeout(15)
                if not trusted_capture_peer(self.connection):
                    raise ValueError('core portable peer is unavailable')
                local_inspection = self.path.startswith('/v1/core-local-restore-inspection/')
                inspection = local_inspection or self.path.startswith('/v1/core-restore-inspection/')
                prefix = ('/v1/core-local-restore-inspection/' if local_inspection else
                          '/v1/core-restore-inspection/' if inspection else '/v1/core-portable-enrollment/')
                action = self.path.removeprefix(prefix)
                length = self.headers.get('Content-Length', '')
                if (action not in ({'prepare', 'approve', 'status'} if inspection else {'prepare', 'approve', 'status', 'reconcile'})
                        or self.headers.get('Transfer-Encoding') is not None
                        or self.headers.get('Content-Type') != 'application/json'
                        or not length.isascii() or not length.isdecimal() or not 1 <= int(length) <= 16384):
                    raise ValueError('core portable request is invalid')
                body = self.rfile.read(int(length))
                if len(body) != int(length):
                    raise ValueError('core portable request was truncated')
                request = CONTROLLER_IDENTITY.metadata(body, byte_limit=16384)
                self.connection.settimeout(1900)
                service = self.server.service
                with service.lock, HOST.host_lock(service.root):
                    manager = (service.core_local_restore_inspections(action, request) if local_inspection else
                               service.core_restore_inspections() if inspection else service.core_portable_enrollments())
                    if action == 'prepare':
                        result = manager.prepare(request, privileged_peer=True)
                    elif action == 'approve':
                        result = manager.approve(request, privileged_peer=True)
                    elif inspection:
                        result = manager.status(request, privileged_peer=True)
                    else:
                        result = manager.status(request, privileged_peer=True, reconcile=action == 'reconcile')
                self.send_json(200, result)
            except (OSError, ValueError, RuntimeError, TypeError, KeyError, subprocess.SubprocessError):
                self.send_json(409, {'error': 'Core import needs authenticated destination approval or protected reconciliation. Existing points were preserved.'})
            return
        if self.path.startswith("/v1/portable-capture/") or self.path in {"/v1/portable-restore/prepare", "/v1/portable-restore/approve"}:
            try:
                if not trusted_capture_peer(self.connection):
                    raise ValueError("portable operation peer is unavailable")
                length = self.headers.get("Content-Length", "")
                if self.headers.get("Transfer-Encoding") is not None or not length.isascii() or not length.isdecimal() or not 1 <= int(length) <= 1024 * 1024:
                    raise ValueError("portable request exceeds its bound")
                body = self.rfile.read(int(length))
                if len(body) != int(length):
                    raise ValueError("portable request was truncated")
                request = CONTROLLER_IDENTITY.metadata(body, byte_limit=1024 * 1024)
                service = self.server.service
                match = re.fullmatch(r"/v1/portable-capture/([a-f0-9-]{36})/mounts", self.path)
                if match:
                    result = service.capture_portable_mount_policy(match[1], request)
                else:
                    if self.path not in {"/v1/portable-restore/prepare", "/v1/portable-restore/approve"}:
                        raise ValueError("portable route is invalid")
                    with service.lock, HOST.host_lock(service.root):
                        manager = service.portable_enrollments()
                        result = manager.prepare(request) if self.path.endswith("/prepare") else manager.approve(request, privileged_peer=True)
                self.send_json(200, result)
            except (OSError, ValueError, RuntimeError, TypeError, subprocess.SubprocessError):
                self.send_json(409, {"error": "Portable review requires the protected capsule driver, destination storage review and a fresh critical approval."})
            return
        if self.path.startswith("/v3/controller-capture-authority/"):
            self.close_connection = True
            try:
                self.connection.settimeout(15)
                if not trusted_capture_peer(self.connection):
                    raise ValueError("app runtime authority peer is unavailable")
                match = re.fullmatch(r"/v3/controller-capture-authority/([a-f0-9-]{36})/(prepare|app-runtime|recover|finalize)", self.path)
                length = self.headers.get("Content-Length", "")
                if (not match or self.headers.get("Transfer-Encoding") is not None or not length.isascii() or not length.isdecimal()):
                    raise ValueError("app runtime authority request is invalid")
                point, action = match.groups()
                if action == "finalize":
                    if self.headers.get("Content-Type") != "application/x-tar":
                        raise ValueError("app runtime authority upload is invalid")
                    result = self.server.service.finalize_controller_capture_authority(
                        point, self.headers.get("X-Orbis-Capture-Token"), self.rfile, int(length), proxy_policy=True, app_policy=True)
                else:
                    if self.headers.get("Content-Type") != "application/json" or not 1 <= int(length) <= 4096:
                        raise ValueError("app runtime authority binding is invalid")
                    request = CONTROLLER_IDENTITY.metadata(self.rfile.read(int(length)), byte_limit=4096)
                    if action == "app-runtime":
                        body = self.server.service.controller_app_runtime_bytes(point, request)
                        self.send_response(200)
                        self.send_header("Content-Type", "application/json")
                        self.send_header("Content-Length", str(len(body)))
                        self.send_header("Cache-Control", "no-store")
                        self.end_headers()
                        self.wfile.write(body)
                        self.wfile.flush()
                        return
                    result = (self.server.service.prepare_controller_app_runtime(point, request) if action == "prepare"
                              else self.server.service.recover_controller_capture_authority(point, request, proxy_policy=True, app_policy=True))
                self.send_json(200, result)
            except (OSError, ValueError, RuntimeError, TypeError, subprocess.SubprocessError):
                self.send_json(409, {"error": "App runtime authority requires protected capture review or recovery."})
            return
        if self.path.startswith("/v2/controller-capture-authority/"):
            self.close_connection = True
            try:
                self.connection.settimeout(15)
                if not trusted_capture_peer(self.connection):
                    raise ValueError("controller capture authority peer is unavailable")
                match = re.fullmatch(r"/v2/controller-capture-authority/([a-f0-9-]{36})/(prepare|recover|finalize)", self.path)
                length = self.headers.get("Content-Length", "")
                if (not match or self.headers.get("Transfer-Encoding") is not None or not length.isascii() or not length.isdecimal()):
                    raise ValueError("controller proxy authority request is invalid")
                point, action = match.groups()
                if action == "finalize":
                    if self.headers.get("Content-Type") != "application/x-tar":
                        raise ValueError("controller proxy authority upload is invalid")
                    result = self.server.service.finalize_controller_capture_authority(
                        point, self.headers.get("X-Orbis-Capture-Token"), self.rfile, int(length), proxy_policy=True)
                else:
                    if self.headers.get("Content-Type") != "application/json" or not 1 <= int(length) <= 4096:
                        raise ValueError("controller proxy authority binding is invalid")
                    request = CONTROLLER_IDENTITY.metadata(self.rfile.read(int(length)), byte_limit=4096)
                    result = (self.server.service.prepare_controller_proxy_identity(point, request) if action == "prepare"
                              else self.server.service.recover_controller_capture_authority(point, request, proxy_policy=True))
                self.send_json(200, result)
            except (OSError, ValueError, RuntimeError, TypeError, subprocess.SubprocessError):
                self.send_json(409, {"error": "Controller proxy authority requires protected layout review or recovery."})
            return
        if self.path.startswith("/v1/retained-restore/"):
            try:
                if not trusted_capture_peer(self.connection):
                    raise ValueError("retained restore peer is unavailable")
                length = self.headers.get("Content-Length", "")
                if (self.headers.get("Content-Type") != "application/json" or self.headers.get("Transfer-Encoding") is not None
                        or not length.isascii() or not length.isdecimal() or not 0 < int(length) <= 8192):
                    raise ValueError("retained restore request body is invalid")
                data = CONTROLLER_IDENTITY.metadata(self.rfile.read(int(length)), byte_limit=8192)
                manager = self.server.service.retained_restores()
                if self.path == "/v1/retained-restore/review":
                    self.send_json(200, self.server.service.review_retained_restore(data))
                elif self.path == "/v1/retained-restore/absence":
                    self.send_json(200, self.server.service.absent_retained_restore(data))
                elif self.path == "/v1/retained-restore/begin":
                    self.send_json(200, self.server.service.begin_retained_restore(data))
                else:
                    match = re.fullmatch(r"/v1/retained-restore/([a-f0-9-]{36})/(phase|phase-complete|phase-status|image-preflight|prepare|activate|recover|status|terminal-proof|terminal-finalize|candidate-resume|candidate-app-result|normal-bootstrap|normal-bootstrap-complete|normal-bootstrap-status)", self.path)
                    if not match:
                        raise ValueError("retained restore route is invalid")
                    identifier, action = match.groups()
                    if action == "phase":
                        self.send_json(200, manager.redeem_phase(identifier, data))
                    elif action == "phase-complete":
                        self.send_json(200, manager.complete_phase(identifier, data))
                    elif action == "image-preflight":
                        self.send_json(200, manager.image_preflight(identifier, data))
                    elif action == "phase-status":
                        self.send_json(200, manager.phase_status(identifier, data))
                    elif action == "terminal-finalize":
                        if set(data) != {"token", "proofSha256"}:
                            raise ValueError("terminal finalization binding is invalid")
                        self.send_json(200, manager.terminal_finalize(identifier, data["token"], data["proofSha256"]))
                    elif action == "normal-bootstrap":
                        if set(data) != {"token", "terminalProofSha256"}:
                            raise ValueError("normal bootstrap proof binding is invalid")
                        self.send_json(200, manager.normal_bootstrap(identifier, data["token"], data["terminalProofSha256"]))
                    elif action == "normal-bootstrap-status":
                        if set(data) != {"token", "terminalProofSha256"}:
                            raise ValueError("normal bootstrap status binding is invalid")
                        self.send_json(200, manager.normal_bootstrap_status(identifier, data["token"], data["terminalProofSha256"]))
                    elif action == "normal-bootstrap-complete":
                        if set(data) != {"token", "terminalProofSha256", "bootstrapLeaseId"}:
                            raise ValueError("normal bootstrap readiness binding is invalid")
                        self.send_json(200, manager.normal_bootstrap_complete(identifier, data["token"], data["terminalProofSha256"], data["bootstrapLeaseId"]))
                    elif set(data) != {"token"}:
                        raise ValueError("retained restore capability is invalid")
                    elif action == "candidate-app-result":
                        self.send_json(200, manager.candidate_app_result(identifier, data["token"]))
                    elif action == "candidate-resume":
                        self.send_json(200, manager.candidate_resume(identifier, data["token"]))
                    elif action == "terminal-proof":
                        self.send_json(200, manager.terminal_proof(identifier, data["token"]))
                    elif action == "status":
                        self.send_json(200, manager.status(identifier, data["token"]))
                    else:
                        result, launch = self.server.service.launch_retained_restore(action, identifier, data["token"])
                        try:
                            self.send_json(202, result)
                        finally:
                            launch()
            except (OSError, ValueError, RuntimeError, TypeError, subprocess.SubprocessError):
                self.send_json(409, {"error": "Retained restore requires a protected review or recovery."})
            return
        if self.path.startswith("/v1/controller-capture-authority/"):
            self.close_connection = True
            try:
                self.connection.settimeout(15)
                if not trusted_capture_peer(self.connection):
                    raise ValueError("controller capture authority peer is unavailable")
                recovery = re.fullmatch(r"/v1/controller-capture-authority/([a-f0-9-]{36})/recover", self.path)
                if recovery:
                    length = self.headers.get("Content-Length", "")
                    if (self.headers.get("Content-Type") != "application/json" or self.headers.get("Transfer-Encoding") is not None
                            or not length.isascii() or not length.isdecimal() or not 1 <= int(length) <= 4096):
                        raise ValueError("controller capture authority recovery is invalid")
                    data = CONTROLLER_IDENTITY.metadata(self.rfile.read(int(length)), byte_limit=4096)
                    result = self.server.service.recover_controller_capture_authority(recovery[1], data)
                else:
                    match = re.fullmatch(r"/v1/controller-capture-authority/([a-f0-9-]{36})/finalize", self.path)
                    length = self.headers.get("Content-Length", "")
                    if (not match or self.headers.get("Content-Type") != "application/x-tar"
                            or self.headers.get("Transfer-Encoding") is not None or not length.isascii() or not length.isdecimal()):
                        raise ValueError("controller capture authority upload is invalid")
                    self.connection.settimeout(15)
                    result = self.server.service.finalize_controller_capture_authority(
                        match[1], self.headers.get("X-Orbis-Capture-Token"), self.rfile, int(length))
                self.send_json(200, result)
            except (OSError, ValueError, RuntimeError, TypeError, subprocess.SubprocessError):
                self.send_json(409, {"error": "Controller capture authority could not be verified."})
            return
        if self.path.startswith("/v1/controller-capture-fence/"):
            try:
                data = self.body(1024)
                action = self.path.removeprefix("/v1/controller-capture-fence/")
                if action == "acquire":
                    result = self.server.service.acquire_capture_fence(data)
                elif action in {"renew", "release", "reconcile"} and set(data) in (
                        {"token"}, {"token", "pointId", "controllerId", "imageId", "configurationSetSha256", "preparationSha256"}):
                    expected = {key: value for key, value in data.items() if key != "token"} if len(data) > 1 else None
                    result = self.server.service.maintain_capture_fence(action, data["token"], expected)
                else:
                    raise ValueError("invalid fence action")
                self.send_json(200, result)
            except (OSError, ValueError, RuntimeError, TypeError, subprocess.SubprocessError):
                self.send_json(409, {"error": "Controller capture fence is unavailable or requires explicit reconciliation."})
            return
        if self.path == "/v1/controller-publication/prepare":
            try:
                def disconnected():
                    if select.select([self.connection], [], [], 0)[0]:
                        return self.connection.recv(1, socket.MSG_PEEK | socket.MSG_DONTWAIT) == b""
                    return False
                result = self.server.service.prepare_controller_publication(self.body(1024), disconnected)
                if len(json.dumps(result, separators=(",", ":")).encode()) > CONTROLLER_IDENTITY.PROOF_WIRE_BYTES:
                    raise ValueError("controller publication response exceeds its limit")
                self.send_json(200, result)
            except (OSError, ValueError, RuntimeError, TypeError, subprocess.SubprocessError):
                self.send_json(409, {"error": "Controller publication preparation is unavailable. Verify enrollment and retry before capturing."})
            return
        if self.path == "/v1/controller-config/capture":
            try:
                data = self.body()
                if not {"pointId", "controllerId", "imageId"} <= set(data) <= {"pointId", "controllerId", "imageId", "fenceToken"}:
                    raise ValueError("controller capture fields are invalid")
                result = self.server.service.capture_controller_config(data["pointId"], data["controllerId"], data["imageId"], data.get("fenceToken"))
                self.send_json(200, result)
            except (OSError, ValueError, RuntimeError, TypeError, subprocess.SubprocessError):
                self.send_json(409, {"error": "Controller configuration capture is unavailable. Verify enrollment, file protection and current operations."})
            return
        if self.path in {"/v1/discovery/scan", "/v1/discovery/advertise", "/v1/discovery/disable", "/v1/discovery/policy", "/v1/discovery/configure", "/v1/discovery/configure-address", "/v1/discovery/suspend"}:
            try:
                data = self.body()
                discovery = self.server.service.discovery
                def mutate():
                    if self.path.endswith("/disable"):
                        if data:
                            raise ValueError("Stop nearby visibility without additional fields")
                        result = discovery.set_policy(False)
                    elif self.path.endswith("/suspend"):
                        if data:
                            raise ValueError("Suspend nearby discovery without fields")
                        discovery.disable(stop_scan=False)
                        result = discovery.policy_status()
                    elif self.path.endswith("/configure-address"):
                        if set(data) != {"interface", "port"}:
                            raise ValueError("Provide one private LAN interface and configured port")
                        result = discovery.configure_address(data["interface"], data["port"])
                    elif self.path.endswith("/configure"):
                        if set(data) != {"interface", "origin", "address"}:
                            raise ValueError("Provide one configured private HTTPS endpoint")
                        result = discovery.configure(data["interface"], data["origin"], data["address"])
                    elif self.path.endswith("/policy"):
                        if set(data) not in ({"enabled"}, {"enabled", "configuration"}):
                            raise ValueError("Choose one discovery policy")
                        result = discovery.set_policy(data["enabled"], data.get("configuration"))
                    elif self.path.endswith("/scan"):
                        if set(data) != {"interface"}:
                            raise ValueError("Choose one private LAN interface")
                        result = discovery.scan(data["interface"])
                    else:
                        if set(data) != {"interface", "origin", "address", "leaseSeconds"}:
                            raise ValueError("Confirm one nearby visibility lease")
                        if type(data["leaseSeconds"]) is not int or not 30 <= data["leaseSeconds"] <= 300:
                            raise ValueError("Invalid visibility lease")
                        result = discovery.configure(data["interface"], data["origin"], data["address"])
                    return result
                result = self.server.service.run_capture_mutation(mutate)
                self.send_json(200, result)
            except (ValueError, OSError, RuntimeError, subprocess.SubprocessError):
                self.send_json(200, {"available": False, "reason": "Nearby discovery is unavailable; enter an address manually"})
            return
        if self.path in {"/v1/drives/tools/plan", "/v1/drives/tools/apply"}:
            if not trusted_capture_peer(self.connection):
                self.send_json(403, {"error": "A trusted Orbis host connection is required."})
                return
            try:
                data = self.body(1024)
                if self.path.endswith("/plan"):
                    if data:
                        raise ValueError("The smartmontools review does not accept options.")
                    self.send_json(200, self.server.service.smart_tools_plan())
                else:
                    if set(data) != {"planId"}:
                        raise ValueError("Confirm one reviewed smartmontools installation.")
                    self.send_json(202, self.server.service.smart_tools_apply(data["planId"]))
            except (OSError, ValueError, RuntimeError, subprocess.SubprocessError) as error:
                self.send_json(409, {"error": str(error) if isinstance(error, ValueError) else "Could not prepare the smartmontools installation."})
            return
        if self.path == "/v1/recovery/settings":
            if not trusted_capture_peer(self.connection):
                self.send_json(403, {"error": "A trusted Orbis host connection is required."})
                return
            try:
                self.send_json(200, self.server.service.recovery_settings(self.body(65536)))
            except (OSError, ValueError, RuntimeError, subprocess.SubprocessError):
                self.send_json(409, {"error": "Refresh your managed apps and try again."})
            return
        if self.path == "/v1/recovery/control":
            if not trusted_capture_peer(self.connection):
                self.send_json(403, {"error": "A trusted Orbis host connection is required."})
                return
            try:
                data = self.body(1024)
                if set(data) == {"action", "jobId"} and data["action"] == "interrupt":
                    result, launch = self.server.service.interrupt_update(data["jobId"])
                elif set(data) == {"action"} and isinstance(data["action"], str):
                    result, launch = self.server.service.recovery_control(data["action"])
                else:
                    raise ValueError("Choose one recovery action.")
            except (OSError, ValueError, RuntimeError, subprocess.SubprocessError):
                self.send_json(409, {"error": "This server is not ready for maintenance."})
                return
            try:
                self.send_json(202, result)
            finally:
                launch()
            return
        if self.path not in {"/v1/channel", "/v1/plan", "/v1/download", "/v1/apply", "/v1/recover", "/v1/packages/plan", "/v1/packages/apply", "/v1/packages/refresh", "/v1/packages/setup", "/v1/restart/plan", "/v1/restart/apply", "/v1/drives/test", "/v1/tailscale/setup"}:
            self.send_json(404, {"error": "not found"})
            return
        try:
            data = self.body()
            if self.path == "/v1/tailscale/setup":
                if data:
                    raise ValueError("Private access setup takes no options.")
                self.send_json(202, self.server.service.start_tailnet_setup())
            elif self.path == "/v1/drives/test":
                if set(data) != {"id", "kind"}:
                    raise ValueError("Choose one drive and self-test.")
                self.server.service.require_restart_clear()
                self.send_json(202, self.server.service.drives.start_test(data["id"], data["kind"]))
            elif self.path == "/v1/channel":
                if not {"channel", "revision"}.issubset(data) or set(data) - {"channel", "revision", "acknowledgeNightly"} or not isinstance(data["channel"], str) or not isinstance(data["revision"], str) or type(data.get("acknowledgeNightly", False)) is not bool:
                    raise ValueError("confirm one release channel and its displayed revision")
                self.send_json(200, self.server.service.select_channel(data["channel"], data["revision"], data.get("acknowledgeNightly", False)))
            elif self.path == "/v1/plan":
                installer = data.pop("installer", False)
                if type(installer) is not bool or (installer and not trusted_capture_peer(self.connection)):
                    return self.send_json(403, {"error": "Use the installer on the Orbis server."})
                if not isinstance(data.get("tag"), str) or set(data) - {"tag", "returnToStable"} or type(data.get("returnToStable", False)) is not bool:
                    raise ValueError("request must contain one release tag")
                self.send_json(200, self.server.service.plan(data["tag"], data.get("returnToStable", False), installer=installer))
            elif self.path in {"/v1/download", "/v1/apply"}:
                if set(data) != {"planId"} or not isinstance(data["planId"], str):
                    raise ValueError("request must contain one plan ID")
                if self.path == "/v1/download":
                    return self.send_json(200, self.server.service.download(data["planId"]))
                result, launch = self.server.service.apply(data["planId"])
                try:
                    self.send_json(202, result)
                finally:
                    launch()
            elif self.path == "/v1/recover":
                if set(data) != {"jobId"} or not isinstance(data["jobId"], str):
                    raise ValueError("request must contain one job ID")
                result, launch = self.server.service.recover(data["jobId"])
                try:
                    self.send_json(202, result)
                finally:
                    launch()
            elif self.path == "/v1/packages/setup":
                if data:
                    raise ValueError("update tool setup does not accept options")
                self.send_json(202, self.server.service.package_setup())
            elif self.path == "/v1/packages/refresh":
                if data:
                    raise ValueError("package list refresh does not accept options")
                self.send_json(202, self.server.service.package_refresh())
            elif self.path == "/v1/packages/plan":
                if set(data) != {"names"} or not isinstance(data["names"], list):
                    raise ValueError("request must contain a package name list")
                self.send_json(200, self.server.service.package_plan(data["names"]))
            elif self.path == "/v1/packages/apply":
                if set(data) != {"planId"} or not isinstance(data["planId"], str):
                    raise ValueError("request must contain one package plan ID")
                self.send_json(202, self.server.service.package_apply(data["planId"]))
            elif self.path == "/v1/restart/plan":
                if data:
                    raise ValueError("restart review does not accept options")
                self.send_json(200, self.server.service.restart_plan())
            else:
                if set(data) != {"planId"} or not isinstance(data["planId"], str):
                    raise ValueError("request must contain one reviewed restart plan ID")
                result, launch = self.server.service.restart_apply(data["planId"])
                try:
                    self.send_json(202, result)
                finally:
                    launch()
        except (OSError, ValueError, RuntimeError, json.JSONDecodeError) as error:
            self.send_json(409, {"error": str(error) if isinstance(error, ValueError) else "host operation could not start"})


class CredentialHandler(Handler):
    """Only credential RPCs and read-only health exist in this listener role."""
    def do_GET(self):
        self.close_connection = True
        if self.path == '/v1/status':
            try:
                self.send_json(200, self.server.service.credential_status())
            except Exception:
                self.send_json(503, {'error': 'Account security service health is unavailable.'})
        elif self.path.startswith('/v1/credentials/'):
            self.credential_route('GET')
        else:
            self.send_json(404, {'error': 'Host administration is disabled.'})

    def do_POST(self):
        self.close_connection = True
        if self.path.startswith('/v1/credentials/'):
            self.credential_route('POST')
        else:
            self.send_json(404, {'error': 'Host administration is disabled.'})


def serve(socket_path: Path, service: HostService) -> None:
    parent = socket_path.parent.resolve(strict=True)
    if not parent.is_dir() or stat.S_IMODE(parent.stat().st_mode) & 0o022:
        raise ValueError("host socket parent must not be writable by other users")
    if socket_path.exists() or socket_path.is_symlink():
        existing = socket_path.lstat()
        if not stat.S_ISSOCK(existing.st_mode) or existing.st_uid != os.getuid():
            raise ValueError("host socket path is occupied by another file")
        probe = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        try:
            probe.settimeout(0.5)
            probe.connect(str(socket_path))
        except ConnectionRefusedError:
            socket_path.unlink()
        else:
            raise ValueError("another Orbis host service is already listening")
        finally:
            probe.close()
    old_umask = os.umask(0o177)
    try:
        server = UnixHTTPServer(str(socket_path), CredentialHandler if service.credentials_only else Handler)
    finally:
        os.umask(old_umask)
    server.service = service
    recovery_stop = threading.Event()
    recovery_thread = None
    tailscale_thread = None
    enrollment_thread = None
    local_recovery_thread = None
    try:
        os.chmod(socket_path, 0o600)
        if not service.credentials_only:
            threading.Thread(target=prioritize_boot, args=(service.root, service.context),
                             name='orbis-boot-priority', daemon=True).start()
            service.resume_pending_retained_restore()
            socket_recovery = load_script("orbis-host-docker-socket-recovery.py", "orbis_docker_socket_recovery")
            docker_runtime = load_script("orbis-host-retained-restore-runtime.py", "orbis_socket_recovery_proc")
            docker = socket_recovery.LocalDocker(service, docker_runtime.DockerRestoreRuntime.socket_in_root)
            recovery = socket_recovery.Recovery(service, docker, package_locks, read_capture_job, write_private, boot_id)
            service.repair_update_proxy = lambda runtime: recovery.repair_update_proxy(recovery_stop, runtime)
            recovery_thread = threading.Thread(
                target=socket_recovery.supervise, name="orbis-docker-socket-recovery", daemon=True,
                args=(recovery, recovery_stop, lambda result: print(f"Orbis Docker socket recovery: {result}", file=sys.stderr)))
            recovery_thread.start()
            tailscale_thread = threading.Thread(target=service.tailscale_tcp.supervise, name="orbis-tailscale-apps",
                                                args=(service.root, service.context, recovery_stop), daemon=True)
            tailscale_thread.start()
            enrollment_thread = threading.Thread(target=service.tailscale_enrollment.supervise,
                                                  name="orbis-tailscale-enrollment", args=(recovery_stop,), daemon=True)
            enrollment_thread.start()
            local_recovery_thread = threading.Thread(target=service.supervise_completed_recovery,
                                                      name="orbis-local-recovery-setup",
                                                      args=(recovery_stop,), daemon=True)
            local_recovery_thread.start()
            threading.Thread(target=service.supervise_legacy_queue, name="orbis-legacy-queue",
                             args=(recovery_stop,), daemon=True).start()
            threading.Thread(target=service.supervise_console, name="orbis-sentinel-console",
                             args=(recovery_stop,), daemon=True).start()
        try:
            server.serve_forever(poll_interval=0.5)
        except KeyboardInterrupt:
            pass
    finally:
        recovery_stop.set()
        if recovery_thread is not None and recovery_thread.ident is not None:
            recovery_thread.join(timeout=2)
        if tailscale_thread is not None and tailscale_thread.ident is not None:
            tailscale_thread.join(timeout=3)
        if enrollment_thread is not None and enrollment_thread.ident is not None:
            enrollment_thread.join(timeout=2)
        if local_recovery_thread is not None and local_recovery_thread.ident is not None:
            local_recovery_thread.join(timeout=2)
        if not service.credentials_only:
            service.discovery.disable()
            service.tailscale_probes.close()
        server.server_close()
        if getattr(service, 'credential_service', None) is not None:
            service.credential_service.close()
        socket_path.unlink(missing_ok=True)


def _console_request(job_id=None, *, restart=False):
    """Use only the installed, root-owned local service. No browser credentials."""
    connection = http.client.HTTPConnection("localhost", timeout=10)
    try:
        connection.sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        connection.sock.settimeout(10)
        connection.sock.connect("/run/orbis/host.sock")
        if not trusted_capture_peer(connection.sock):
            raise ValueError("Could not verify Orbis Host.")
        if restart:
            connection.request("POST", "/v1/recovery/control", json.dumps({"action": "restart-orbis"}), {"Content-Type": "application/json"})
        elif job_id is None:
            connection.request("GET", "/v2/core-operation/progress")
        else:
            connection.request("POST", "/v1/recover", json.dumps({"jobId": job_id}), {"Content-Type": "application/json"})
        response = connection.getresponse()
        body = response.read(16385)
        if len(body) > 16384 or response.status != (202 if restart or job_id is not None else 200):
            raise ValueError("Orbis Host could not confirm this operation. Check its service log before retrying.")
        data = json.loads(body)
        if restart:
            if not isinstance(data, dict) or data.get("state") != "accepted" or not data.get("jobId"):
                raise ValueError("Dashboard restart was not confirmed.")
            return
        if job_id is None:
            return component_runner().progress_protocol().validate_progress(data)["job"]
        if data != {"jobId": job_id, "state": "recovering"}:
            raise ValueError("Recovery was not confirmed. Check status before retrying.")
    finally:
        connection.close()


def sentinel_console():
    if os.geteuid() != 0 or not sys.stdin.isatty():
        raise ValueError("Open Sentinel from an administrator terminal on the Orbis host.")
    print("\n  Orbis Sentinel   /   Update recovery\n")
    while True:
        job = _console_request()
        if job is not None:
            phase = job["phase"] or job["state"]
            version = POLICY.display_version(POLICY.parse_version(job["targetTag"]))
            print(f'  Orbis {version}    {job["state"]}    {phase.replace("-", " ")}')
        if job is None or job["state"] not in ("queued", "running", "recovering", "interrupted"):
            print("  Restart just the Orbis dashboard. Apps and their data stay in place.")
            if input("  Type restart to continue, or press Enter to leave: ").strip() == "restart":
                _console_request(restart=True)
                print("  Restart requested. Run orbis doctor to check dashboard health.")
            return 0
        if job["state"] == "interrupted":
            print("  Recover the verified release. A previous version is restored only with a safe rollback point.")
            print("  To stop Orbis instead, leave this menu and run orbis shutdown.")
            if input("  Type recover to continue, or press Enter to leave: ").strip() == "recover":
                _console_request(job["id"])
                print("  Recovery requested. Run this command again to check progress.")
            return 0
        print("  If the update is stuck, stop it before recovery. Unsaved changes can be lost.")
        answer = input("  Type stop to interrupt this update, Enter to refresh, or q to leave: ").strip().lower()
        if answer == "stop":
            if _console_request() != job:
                print("  The update changed. Check its status again.")
                return 1
            cli = load_script("orbis-host-cli.py", "orbis_interrupt_cli")
            stopped = cli.stop_update_workers(job["id"])
            # Host verifies worker exit and the protected journal before recovery.
            cli.host_info()
            print("  Update worker stopped." if stopped else "  No active update worker found.")
            print("  Run orbis recovery again to review the result, or orbis shutdown to stop Orbis.")
            return 0
        if answer != "":
            return 0


def main() -> int:
    if len(sys.argv) == 4 and sys.argv[1] == '--sentinel-enroll':
        try:
            root, context = Path(sys.argv[2]), sys.argv[3]

            def review_installation(operation, publication, origin):
                admission = load_script('orbis-host-recovery-admission.py', 'orbis_enrollment_admission')
                service = HostService(root, context, Path('/var/lib/orbis/snapshots'), Path('/var/lib/orbis/state'),
                                      recover_interrupted_job=False)
                try:
                    reviewed = admission.Admission(service).review_bootstrap(
                        operation, publication['operationId'], publication['receiptSha256'], origin)
                except (OSError, ValueError, RuntimeError, subprocess.SubprocessError) as error:
                    raise _sentinel_installer().SentinelInstallError(
                        'Recovery needs a verified installation in maintenance with Orbis and Host stopped.') from error
                return reviewed['planSha256']

            _sentinel_installer().enroll_recovery(sentinel_recovery_access(), root, context, review_installation)
            return 0
        except (OSError, ValueError, RuntimeError, KeyError, TypeError, AttributeError, EOFError, subprocess.SubprocessError) as error:
            print(str(error) if isinstance(error, _sentinel_installer().SentinelInstallError)
                  else 'Recovery setup stopped. Check the existing installation before retrying.', file=sys.stderr)
            return 2
    if sys.argv[1:] == ["--sentinel"]:
        try:
            return sentinel_console()
        except (EOFError, KeyboardInterrupt):
            return 1
        except (ValueError, OSError, http.client.HTTPException):
            print("Sentinel could not confirm the operation. Check orbis-host.service and refresh status before retrying.", file=sys.stderr)
            print("Keep your installation. Recovery guide: https://github.com/twentylines/orbis/blob/main/UPDATES.md", file=sys.stderr)
            return 2
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--root", required=True, type=Path)
    parser.add_argument("--docker-context", required=True)
    parser.add_argument("--socket", required=True, type=Path)
    parser.add_argument("--snapshots", required=True, type=Path)
    parser.add_argument("--state-dir", required=True, type=Path)
    parser.add_argument("--credentials-only", action='store_true')
    args = parser.parse_args()
    observer = observer_thread = None
    try:
        if not args.credentials_only and os.environ.get('LISTEN_PID') == str(os.getpid()):
            module = load_script('orbis-host-sentinel-observer.py', 'orbis_sentinel_observer_for_service')
            observer = module.activated_observer(lambda: service.sentinel_observer_progress(),
                capture_provider=lambda point: service.sentinel_capture_progress(point),
                component_provider=lambda: module.observe_component(service.root, service.context),
                handoff_provider=module.HandoffObservation(lambda: service.controller_handoffs(
                    load_script('orbis-host-controller-handoff.py', 'orbis_controller_handoff'))))
        service = HostService(args.root, args.docker_context, args.snapshots, args.state_dir,
                              credentials_only=True) if args.credentials_only else HostService(args.root, args.docker_context, args.snapshots, args.state_dir)
        if observer is not None:
            observer_thread = threading.Thread(target=observer.serve_forever, name='orbis-progress-observer', daemon=True)
            observer_thread.start()
        serve(args.socket, service)
        return 0
    except (OSError, ValueError, RuntimeError) as error:
        print(f"Orbis host service failed: {error}", file=sys.stderr)
        return 2
    finally:
        if observer is not None:
            if observer_thread is not None and observer_thread.ident is not None:
                observer.shutdown()
                observer_thread.join(timeout=3)
            observer.server_close()


if __name__ == "__main__":
    sys.exit(main())
