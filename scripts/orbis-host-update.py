#!/usr/bin/env python3
"""Plan, apply, or recover a digest-pinned Orbis core update on a CLI v4 host.

Modern controller updates pause control services without an automatic data
backup. App containers, their data and the reverse proxy remain live.
Recovery can resume a verified stopped source before cutover. Later unbacked
interruptions require review. Historical backups retain verified restoration.
Only the explicit Docker context is used for runtime operations.
"""

import argparse
import importlib.util
import http.client
import json
import math
import os
import re
import shutil
import signal
import socket
import stat
import subprocess
import sys
import tempfile
import threading
import time
import uuid
from pathlib import Path
from urllib.parse import quote, urlencode


def load_script(name: str, module_name: str):
    spec = importlib.util.spec_from_file_location(module_name, Path(__file__).with_name(name))
    assert spec and spec.loader
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


HOST = load_script("orbis-host.py", "orbis_host_for_update")
CHECK = HOST.IDENTITY.PUBLICATION.CHECK
SNAPSHOT = load_script("orbis-snapshot.py", "orbis_snapshot_for_update")
CONTROLLER = load_script("orbis-host-controller-update.py", "orbis_controller_update")
REQUIRED_CORE_SERVICES = ("runtipi-reverse-proxy", "runtipi", "runtipi-db")
CORE_SERVICES = ("runtipi-reverse-proxy", "runtipi", "runtipi-queue", "runtipi-db")
JOURNAL_SCHEMA = "orbis.update.v1"
NO_BACKUP_JOURNAL_SCHEMA = "orbis.update-no-backup.v1"
TERMINAL_STAGES = {"complete", "rolled-back", "aborted"}
FAILURE_MESSAGES = {**SNAPSHOT.FAILURE_MESSAGES, "recovery-required": "This update has no automatic data backup. Preserve its state for local recovery review.", "source-bootstrap-preservation-unsupported": "The source controller cannot safely restart with its current network, cache and TLS state. Review the source bootstrap before updating.", "controller-preservation-unsupported": "This Orbis version cannot be installed with the current updater. Choose a newer version."}
FAILURE_MESSAGES["mount-table-changed"] = "Host storage mounts changed during the proxy check."
FAILURE_STAGES = {"preparing", "downloading", "pulled", "stopping", "stopped", "snapshotting", "snapshot-ready", "handoff-ready", "staged"}
PROGRESS_PHASES = {"restarting", "starting", "verifying"}
DOWNLOAD_SCHEMA = "orbis.download-progress.v1"
DOWNLOAD_LIMIT = 2**53 - 1
PULL_TIMEOUT = 30 * 60
PULL_LINE_LIMIT = 64 * 1024
PULL_STREAM_LIMIT = 32 * 1024 * 1024
PULL_LAYER_LIMIT = 4096
PULL_INSPECT_LIMIT = 1024 * 1024


def safe_download(record: dict | None) -> dict:
    value = record.get("download") if isinstance(record, dict) else None
    keys = {"schema", "phase", "currentBytes", "totalBytes", "totalKnown", "alreadyCached", "layersComplete", "layersTotal", "updatedAt"}
    if not isinstance(value, dict) or set(value) != keys or value.get("schema") != DOWNLOAD_SCHEMA:
        return {}
    if not isinstance(value.get("phase"), str) or value["phase"] not in {"downloading", "extracting", "complete"}:
        return {}
    for key in ("currentBytes", "layersComplete", "layersTotal"):
        if type(value[key]) is not int or not 0 <= value[key] <= DOWNLOAD_LIMIT:
            return {}
    total = value["totalBytes"]
    if total is not None and (type(total) is not int or not value["currentBytes"] <= total <= DOWNLOAD_LIMIT):
        return {}
    if (type(value["totalKnown"]) is not bool or value["totalKnown"] != (total is not None)
            or type(value["alreadyCached"]) is not bool or value["layersComplete"] > value["layersTotal"]
            or value["layersTotal"] > PULL_LAYER_LIMIT
            or type(value["updatedAt"]) not in {int, float} or not math.isfinite(value["updatedAt"]) or value["updatedAt"] < 0
            or (value["alreadyCached"] and (value["phase"] != "complete" or value["currentBytes"] != 0 or total != 0))):
        return {}
    return {"download": dict(value)}


def image_layer_sizes(target, metadata=None):
    """Compressed layer sizes are hints only. Image admission remains independent."""
    identity = HOST.IDENTITY.PUBLICATION
    arch = {"x86_64": "amd64", "aarch64": "arm64"}.get(os.uname().machine)
    if not arch or target.get("image") != CHECK.PLAN.IMAGE:
        return {}
    index, body, manifest, _ = identity.read_platform_manifest(target["digest"], {"os": "linux", "architecture": arch})
    layers = manifest["layers"]
    if type(layers) is not list or not 1 <= len(layers) <= identity.MAX_LAYERS:
        return {}
    types = identity.LAYER_TYPES[manifest["mediaType"]]
    sizes = {}
    for item in layers:
        layer = identity.descriptor(item, types, identity.MAX_LAYER_BYTES)
        sizes[layer["digest"][7:]] = layer["size"]
    if len({key[:12] for key in sizes}) != len(sizes) or sum(sizes.values()) > identity.MAX_IMAGE_BYTES:
        return {}
    if metadata is not None:
        # Some Engines include the config and manifest in their layer events.
        # Count only the descriptors actually announced for this exact image.
        kind = identity.OCI_CONFIG if manifest["mediaType"] == identity.OCI_MANIFEST else identity.DOCKER_CONFIG
        config = identity.descriptor(manifest.get("config"), {kind}, identity.METADATA_BYTES)
        metadata.update({config["digest"][7:]: config["size"], identity.digest(body)[7:]: len(body),
                         identity.digest(index)[7:]: len(index)})
    return sizes


class InvalidDownloadSample(ValueError):
    """An unusable layer counter, independent of image verification."""


class DownloadProgress:
    """Aggregate compressed download counters; extraction counters use different units."""
    def __init__(self, publish, *, clock=time.monotonic, wall_clock=time.time, expected_reference=None):
        self.publish, self.clock, self.wall_clock = publish, clock, wall_clock
        self.layers = {}
        self.last = None
        self.last_sample = float("-inf")
        self.finished = False
        self.up_to_date = False
        self.succeeded = False
        self.extracting = False
        self.expected_reference = expected_reference
        self.sizes = {}
        self.metadata = {}

    def read_sizes(self, target):
        try:
            self.sizes = image_layer_sizes(target, self.metadata)
        except (OSError, ValueError, KeyError, TypeError, http.client.HTTPException):
            # Registry metadata is optional. Never hold up a pull from a local mirror.
            pass

    def transfer_counts(self):
        # The Engine can announce more layers later. Only count a complete match
        # to the digest-bound manifest and exclude layers already on the host.
        observed = sum(layer["current"] for layer in self.layers.values())
        sizes = self.sizes
        if not sizes or len(self.layers) < len(sizes):
            return observed, None
        announced = {key[:12] for key in self.layers}
        extras = {key: size for key, size in self.metadata.items() if key[:12] in announced}
        expected = {key[:12]: (key, size) for key, size in (sizes | extras).items()}
        if len(expected) != len(sizes) + len(extras) or len(self.layers) != len(expected):
            return observed, None
        current = total = 0
        for identifier, layer in self.layers.items():
            digest, size = expected.pop(identifier[:12], ("", 0))
            if not digest.startswith(identifier):
                return observed, None
            if layer["cached"]:
                continue
            if layer["total"] not in (None, size) or layer["current"] > size:
                return observed, None
            # Small layers often close between progress samples. Only a confirmed
            # layer completion permits using its full compressed size.
            current += size if layer["downloaded"] else layer["current"]
            total += size
        return current, total

    def emit(self, *, force=False):
        now = self.clock()
        if not force and now - self.last_sample < 1:
            return
        self.last_sample = now
        layers = list(self.layers.values())
        current, total = self.transfer_counts()
        if self.finished:
            if (layers or self.up_to_date) and all(layer["downloaded"] and layer["total"] is not None for layer in layers):
                total = sum(layer["total"] for layer in layers)
            elif total != current:
                total = None
        if current > DOWNLOAD_LIMIT or (total is not None and total > DOWNLOAD_LIMIT):
            raise ValueError("Docker download counters exceed the supported limit")
        phase = "downloading"
        if self.finished:
            phase = "complete"
        elif self.extracting and all(layer["downloaded"] for layer in layers):
            phase = "extracting"
        value = {"schema": DOWNLOAD_SCHEMA, "phase": phase, "currentBytes": current, "totalBytes": total,
                 "totalKnown": total is not None, "alreadyCached": self.finished and (all(layer["cached"] for layer in layers) if layers else self.up_to_date),
                 "layersComplete": sum(layer["complete"] for layer in layers), "layersTotal": len(layers)}
        if value != self.last:
            self.publish({**value, "updatedAt": self.wall_clock()})
            self.last = value

    def event(self, value):
        if not isinstance(value, dict) or value.get("error") or value.get("errorDetail"):
            raise RuntimeError("Docker could not download the verified Orbis image")
        status = value.get("status", "")
        if not isinstance(status, str):
            raise ValueError("Docker returned invalid download progress")
        if status.startswith("Status: Downloaded newer image for ") or status.startswith("Status: Image is up to date for "):
            if self.expected_reference is not None and status.rsplit(" for ", 1)[-1] != self.expected_reference:
                raise ValueError("Docker completed a different image download")
            self.up_to_date = status.startswith("Status: Image is up to date for ")
            self.succeeded = True
            return True
        identifier = value.get("id")
        if status not in {"Pulling fs layer", "Waiting", "Downloading", "Verifying Checksum", "Download complete", "Extracting", "Pull complete", "Already exists"}:
            return False
        if not isinstance(identifier, str) or not re.fullmatch(r"[a-f0-9]{12,64}", identifier):
            raise ValueError("Docker returned an invalid download layer")
        if identifier not in self.layers:
            if len(self.layers) >= PULL_LAYER_LIMIT:
                raise ValueError("Docker download has too many layers")
            self.layers[identifier] = {"current": 0, "total": None, "downloaded": False, "complete": False, "cached": False}
        layer = self.layers[identifier]
        if status == "Already exists":
            if layer["current"]:
                raise InvalidDownloadSample("Docker returned conflicting cached download progress")
            layer.update(total=0, downloaded=True, complete=True, cached=True)
        elif status == "Downloading":
            detail = value.get("progressDetail")
            if not isinstance(detail, dict):
                raise InvalidDownloadSample("Docker returned invalid download counters")
            current, total = detail.get("current"), detail.get("total")
            if (type(current) is not int or not 0 <= current <= DOWNLOAD_LIMIT
                    or (total is not None and (type(total) is not int or not current <= total <= DOWNLOAD_LIMIT))
                    or layer["cached"]):
                raise InvalidDownloadSample("Docker returned invalid download counters")
            if total is None and layer["total"] is not None and current > layer["total"]:
                raise InvalidDownloadSample("Docker download exceeds its reported layer size")
            layer["current"] = max(layer["current"], current)
            if total is not None:
                layer["total"] = max(layer["total"] or 0, total, layer["current"])
        elif status in {"Download complete", "Extracting", "Pull complete"}:
            layer["downloaded"] = True
            if layer["total"] is not None:
                layer["current"] = layer["total"]
            if status == "Extracting":
                self.extracting = True
            if status == "Pull complete":
                layer["complete"] = True
        self.emit()
        return False

    def finish(self):
        if not self.succeeded:
            raise RuntimeError("Docker download ended without a complete result")
        # Docker's sampled progress may omit layer closure events. Keep their
        # observed counters; only the final pull result establishes completion.
        self.finished = True
        self.emit(force=True)


class DownloadConnection(http.client.HTTPConnection):
    def __init__(self, endpoint, context, root):
        super().__init__("localhost", timeout=30)
        self.endpoint, self.context, self.root = endpoint, context, root
        self.process = None
        self.transport = None

    def connect(self):
        if self.endpoint.startswith("unix://"):
            self.sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
            self.transport = self.sock
            self.sock.settimeout(self.timeout)
            self.sock.connect(self.endpoint.removeprefix("unix://"))
            return
        # Docker's own transport preserves SSH/TLS context authentication. Only
        # the bounded HTTP progress stream crosses this socket pair.
        self.sock, child = socket.socketpair()
        self.transport = self.sock
        self.sock.settimeout(self.timeout)
        try:
            self.process = subprocess.Popen(["docker", "--context", self.context, "system", "dial-stdio"],
                                            cwd=self.root, stdin=child, stdout=child, stderr=subprocess.DEVNULL,
                                            start_new_session=True)
        finally:
            child.close()

    def close_transport(self):
        super().close()
        if self.process is not None:
            process, self.process = self.process, None
            try:
                process.wait(timeout=1)
            except subprocess.TimeoutExpired:
                for signum in (signal.SIGTERM, signal.SIGKILL):
                    try:
                        os.killpg(process.pid, signum)
                    except ProcessLookupError:
                        pass
                    try:
                        process.wait(timeout=2)
                        break
                    except subprocess.TimeoutExpired:
                        continue


def verified_image_id(image, reference):
    if (not isinstance(image, dict) or not isinstance(image.get("RepoDigests"), list)
            or reference not in image["RepoDigests"]
            or not isinstance(image.get("Id"), str) or not re.fullmatch(r"sha256:[a-f0-9]{64}", image["Id"])):
        raise ValueError("The downloaded Orbis image does not match the verified reference")
    return image["Id"]


def pull_verified_image(context, target, root, publish, *, cancelled=None):
    """Read the Engine JSON stream without buffering the image pull's output."""
    try:
        inspected = subprocess.run(["docker", "--context", context, "context", "inspect", context,
                                    "--format", "{{json .Endpoints.docker.Host}}"], cwd=root,
                                   capture_output=True, text=True, timeout=20, check=False)
        if inspected.returncode or len(inspected.stdout) > 4096:
            raise ValueError("Docker context could not be inspected")
        endpoint = json.loads(inspected.stdout)
        if not isinstance(endpoint, str) or not endpoint or len(endpoint) > 4096 or "\0" in endpoint:
            raise ValueError("Docker returned an invalid context endpoint")
        connection = DownloadConnection(endpoint, context, root)
        deadline = time.monotonic() + PULL_TIMEOUT
        tracker = DownloadProgress(publish, expected_reference=f"{target['image']}@{target['digest']}")
        tracker.emit(force=True)
        if target.get("tag"):
            threading.Thread(target=tracker.read_sizes, args=(target,), daemon=True, name="orbis-layer-sizes").start()
        finished = threading.Event()
        def guard_deadline():
            while not finished.wait(0.1):
                if time.monotonic() >= deadline or (cancelled is not None and cancelled()):
                    transport = connection.transport
                    if transport is not None:
                        try:
                            transport.shutdown(socket.SHUT_RDWR)
                        except OSError:
                            continue
                        return
        guard = threading.Thread(target=guard_deadline, daemon=True)
        guard.start()
        try:
            query = urlencode({"fromImage": target["image"], "tag": target["digest"]})
            connection.request("POST", f"/images/create?{query}", body=b"")
            transport = connection.sock
            response = connection.getresponse()
            if response.status != 200:
                raise RuntimeError("Docker could not download the verified Orbis image")
            pending = bytearray()
            received, events, succeeded = 0, 0, False
            while True:
                if response.isclosed():
                    break
                remaining = deadline - time.monotonic()
                if remaining <= 0 or (cancelled is not None and cancelled()):
                    raise RuntimeError("Orbis image download was cancelled or timed out")
                transport.settimeout(min(30, remaining))
                block = response.read1(65536)
                if not block:
                    break
                received += len(block)
                if received > PULL_STREAM_LIMIT:
                    raise ValueError("Docker download progress exceeds its size limit")
                pending.extend(block)
                while b"\n" in pending:
                    line, _, rest = pending.partition(b"\n")
                    pending = bytearray(rest)
                    events += 1
                    if len(line) > PULL_LINE_LIMIT or events > 200000:
                        raise ValueError("Docker download progress exceeds its event limit")
                    if line.strip():
                        try:
                            succeeded = tracker.event(json.loads(line)) or succeeded
                        except InvalidDownloadSample:
                            # Keep reading for the exact pull result. Inspection below is mandatory.
                            continue
                if len(pending) > PULL_LINE_LIMIT:
                    raise ValueError("Docker download progress exceeds its line limit")
            if pending.strip() or not succeeded:
                raise RuntimeError("Docker download ended without a complete result")
            if response.length not in {None, 0}:
                raise RuntimeError("Docker download ended before the HTTP response was complete")
            connection.close_transport()
            if time.monotonic() >= deadline or (cancelled is not None and cancelled()):
                raise RuntimeError("Orbis image verification was cancelled or timed out")
            connection = DownloadConnection(endpoint, context, root)
            reference = f"{target['image']}@{target['digest']}"
            connection.request("GET", f"/images/{quote(reference, safe='')}/json")
            transport = connection.sock
            response = connection.getresponse()
            if response.status != 200:
                raise RuntimeError("Docker could not inspect the downloaded Orbis image")
            metadata = bytearray()
            while not response.isclosed():
                remaining = deadline - time.monotonic()
                if remaining <= 0 or (cancelled is not None and cancelled()):
                    raise RuntimeError("Orbis image verification was cancelled or timed out")
                transport.settimeout(min(30, remaining))
                block = response.read1(min(65536, PULL_INSPECT_LIMIT + 1 - len(metadata)))
                if not block:
                    break
                metadata.extend(block)
                if len(metadata) > PULL_INSPECT_LIMIT:
                    raise ValueError("Docker image inspection exceeds its size limit")
            if response.length not in {None, 0}:
                raise RuntimeError("Docker image inspection ended before the HTTP response was complete")
            image_id = verified_image_id(json.loads(metadata), reference)
            tracker.finish()
            return image_id
        finally:
            finished.set()
            connection.close_transport()
            guard.join(timeout=1)
    except (OSError, UnicodeError, json.JSONDecodeError, http.client.HTTPException, subprocess.SubprocessError) as error:
        raise RuntimeError("Docker could not finish downloading the verified Orbis image") from error


def unbacked_job(record):
    selected = record.get('schema') == NO_BACKUP_JOURNAL_SCHEMA
    checkpoint = record.get('checkpoint') or {}
    if not isinstance(checkpoint, dict):
        raise ValueError('The update checkpoint is invalid')
    if selected != (record.get('backupPolicy') == 'none') or selected != (checkpoint.get('backupPolicy') == 'none'):
        raise ValueError('The update backup policy changed')
    if selected and record.get('backupScope') != CONTROLLER.SCOPE:
        raise ValueError('A no-backup update requires protected controller replacement')
    return selected


def require_local_recovery(snapshot, record):
    error = CONTROLLER.NoBackupRecoveryRequired(FAILURE_MESSAGES['recovery-required'])
    if safe_failure(record):
        record['failureCode'] = 'recovery-required'
    else:
        record.update(failure_details(record.get('stage'), error))
    record['stage'] = 'recovery-required'
    write_journal(snapshot, record)
    raise error


def failure_details(stage: object, error: Exception) -> dict[str, str]:
    code = getattr(error, "code", None)
    if code == "mount-table-changed" and isinstance(error, ValueError):
        return {"failureStage": stage if isinstance(stage, str) and stage in FAILURE_STAGES else "unknown", "failureCode": code, "failureType": "MountTableChanged"}
    name = next((kind.__name__ for kind in (SNAPSHOT.SnapshotError, PermissionError, FileNotFoundError, OSError, ValueError, RuntimeError) if isinstance(error, kind)), "Exception")
    return {
        "failureStage": stage if isinstance(stage, str) and stage in FAILURE_STAGES else "unknown",
        "failureCode": code if isinstance(code, str) and code in FAILURE_MESSAGES else "update-step-failed",
        "failureType": name,
    }


def safe_failure(record: dict | None) -> dict[str, str]:
    if not record:
        return {}
    stage, code, name = (record.get(key) for key in ("failureStage", "failureCode", "failureType"))
    if (
        not isinstance(stage, str) or stage not in FAILURE_STAGES | {"unknown"}
        or not isinstance(code, str) or code not in FAILURE_MESSAGES.keys() | {"update-step-failed"}
        or not isinstance(name, str) or name not in {"MountTableChanged", "SnapshotError", "PermissionError", "FileNotFoundError", "OSError", "ValueError", "RuntimeError", "Exception"}
    ):
        return {}
    return {"failureStage": stage, "failureCode": code, "failureType": name}


def failure_message(record: dict | None) -> str:
    failure = safe_failure(record)
    return FAILURE_MESSAGES.get(failure.get("failureCode"), "The reviewed update could not finish.") if failure else ""


def journal_path(snapshot: Path) -> Path:
    return snapshot.with_name(f"{snapshot.name}.orbis-update.json")


def write_journal(snapshot: Path, record: dict[str, object]) -> None:
    target = journal_path(snapshot)
    descriptor, name = tempfile.mkstemp(prefix=f".{snapshot.name}.orbis-update-", dir=snapshot.parent)
    temporary = Path(name)
    try:
        os.fchmod(descriptor, 0o600)
        with os.fdopen(descriptor, "w", encoding="utf-8") as stream:
            json.dump(record, stream, indent=2)
            stream.write("\n")
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temporary, target)
        directory = os.open(snapshot.parent, os.O_RDONLY)
        try:
            os.fsync(directory)
        finally:
            os.close(directory)
    finally:
        temporary.unlink(missing_ok=True)


def retained_source(root, context, record, current=None, target=None):
    source = record.get("retainedSource")
    if source is None:
        return None
    P = HOST.IDENTITY.PUBLICATION
    if (not P.exact(source, {"schema", "descriptor", "descriptorDigest", "publication", "target"})
            or source["schema"] != "orbis.update-retained-source.v1"
            or source["descriptorDigest"] != P.digest(P.canonical(source["descriptor"]))
            or (current is not None and source["publication"] != P.release_identity(current))
            or (target is not None and source["target"] != P.release_identity(target))):
        raise ValueError("update retained source binding changed")
    with HOST.AUTHORITY.current(root, context, P.canonical(source["descriptor"])) as (descriptor, authority, proof):
        if source["publication"] != descriptor["publication"]:
            raise ValueError("update retained publication changed")
    return descriptor


def previous_reference(root, current, context, record):
    descriptor = retained_source(root, context, record, current)
    return descriptor["creationReference"] if descriptor else f"{current['image']}@{current['digest']}"


def restore_retained_enrollment(root, current, context, record):
    descriptor = retained_source(root, context, record, current)
    if descriptor is None:
        return
    # A release update changes only the generated override and enrollment. All
    # other files must still match the independently reviewed source generation.
    with HOST.AUTHORITY.installation_files(root, descriptor["files"]) as hashes:
        if any(hashes[name] != digest for name, digest in descriptor["files"].items() if name != "orbis-compose.yml"):
            raise ValueError("rollback configuration differs from the authorized retained source")
    content = HOST.AUTHORITY.override_content(current, descriptor["creationReference"]).encode()
    if HOST.IDENTITY.PUBLICATION.digest(content)[7:] != descriptor["files"]["orbis-compose.yml"]:
        raise ValueError("rollback retained override binding changed")
    HOST.AUTHORITY.atomic(root / "orbis-compose.yml", content)
    HOST.AUTHORITY.atomic(root / HOST.STATE_NAME, HOST.IDENTITY.PUBLICATION.canonical(descriptor))


def read_journal(snapshot: Path, root: Path, context: str, current: dict[str, str], target: dict[str, str]) -> dict[str, object]:
    file = journal_path(snapshot)
    try:
        descriptor = os.open(file, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    except OSError as error:
        raise ValueError("update journal is missing or is not a protected regular file") from error
    try:
        before = os.fstat(descriptor)
        if (not stat.S_ISREG(before.st_mode) or before.st_nlink != 1 or before.st_uid != os.geteuid()
                or stat.S_IMODE(before.st_mode) & 0o077 or not 1 <= before.st_size <= 1024 * 1024):
            raise ValueError("update journal is not protected")
        body = bytearray()
        while len(body) <= 1024 * 1024:
            block = os.read(descriptor, min(65536, 1024 * 1024 + 1 - len(body)))
            if not block:
                break
            body.extend(block)
        if (len(body) != before.st_size or HOST.AUTHORITY.seal(before) != HOST.AUTHORITY.seal(os.fstat(descriptor))
                or HOST.AUTHORITY.seal(before) != HOST.AUTHORITY.seal(file.lstat())):
            raise ValueError("update journal changed during recovery")
        record = json.loads(body, object_pairs_hook=HOST.IDENTITY.PUBLICATION.pairs)
    finally:
        os.close(descriptor)
    if not isinstance(record, dict) or record.get("schema") not in {JOURNAL_SCHEMA, NO_BACKUP_JOURNAL_SCHEMA}:
        raise ValueError("update journal has an unsupported schema")
    if (
        record.get("root") != str(root)
        or record.get("snapshot") != str(snapshot)
        or record.get("dockerContext") != context
        or record.get("previousDigest") != current["digest"]
        or record.get("targetDigest") != target["digest"]
    ):
        raise ValueError("update journal does not match this installation and release pair")
    unbacked_job(record)
    if HOST.PLAN.is_runtipi_412_upgrade(current, target):
        binding = record.get("runtipiBinding")
        validate_runtipi_binding(snapshot, target, binding.get("approvedReviewSha256") if isinstance(binding, dict) else None, binding)
        if record.get("backupScope") != CONTROLLER.SCOPE or unbacked_job(record):
            raise ValueError("The base upgrade requires its backed controller checkpoint")
    elif "runtipiBinding" in record:
        raise ValueError("Unexpected base upgrade authority")
    retained_source(root, context, record, current, target)
    if HOST.retained_state(root) and record.get("retainedSource") is None:
        raise ValueError("retained recovery requires its full protected source identity")
    return record


def docker_checked(context: str, arguments: list[str], root: Path, message: str) -> str:
    result = HOST.docker(context, arguments, root)
    if result.returncode:
        raise RuntimeError(message)
    return result.stdout.strip()


def inspect_json(root: Path, context: str, container: str, template: str) -> object:
    text = docker_checked(context, ["inspect", "--format", template, container], root, "Docker could not inspect a container")
    try:
        return json.loads(text)
    except json.JSONDecodeError as error:
        raise RuntimeError("Docker returned invalid container metadata") from error


def core_ownership(root: Path, context: str, allow_absent: bool = False) -> set[str]:
    existing = set(
        docker_checked(context, ["ps", "--all", "--format", "{{.Names}}"], root, "Docker could not list containers").splitlines()
    )
    if not allow_absent and "runtipi-queue" not in existing and "runtipi-queue" in configured_core(root, context):
        raise ValueError("the configured queue container is missing")
    if not allow_absent and any(service not in existing for service in REQUIRED_CORE_SERVICES):
        raise ValueError("an enrolled core container is missing")
    for service in CORE_SERVICES:
        if service not in existing:
            continue
        labels = inspect_json(root, context, service, "{{json .Config.Labels}}")
        if not isinstance(labels, dict) or labels.get("com.docker.compose.project") != "runtipi":
            raise ValueError("a core container does not belong to the Runtipi Compose project")
        working_dir = labels.get("com.docker.compose.project.working_dir")
        if not isinstance(working_dir, str) or Path(working_dir).resolve(strict=False) != root:
            raise ValueError("a core container belongs to another installation root")
        if labels.get("com.docker.compose.service") != service:
            raise ValueError("a core container has an unexpected Compose service")
    return existing


def require_quiet_apps(root: Path, context: str) -> None:
    ids = docker_checked(context, ["ps", "--format", "{{.ID}}"], root, "Docker could not list running containers").splitlines()
    for container in ids:
        labels = inspect_json(root, context, container, "{{json .Config.Labels}}")
        mounts = inspect_json(root, context, container, "{{json .Mounts}}")
        if not isinstance(labels, dict) or not isinstance(mounts, list):
            raise RuntimeError("Docker returned invalid container metadata")
        working_dir = labels.get("com.docker.compose.project.working_dir")
        is_our_core = (
            labels.get("com.docker.compose.project") == "runtipi"
            and isinstance(working_dir, str)
            and Path(working_dir).resolve(strict=False) == root
            and labels.get("com.docker.compose.service") in CORE_SERVICES
        )
        if is_our_core:
            continue
        if "runtipi.managed" in labels:
            raise ValueError("stop Runtipi-managed applications before updating the core")
        if isinstance(working_dir, str) and Path(working_dir).resolve(strict=False).is_relative_to(root):
            raise ValueError("another running Compose service uses this installation")
        if any(
            isinstance(mount, dict)
            and mount.get("Type") == "bind"
            and isinstance(mount.get("Source"), str)
            and Path(mount["Source"]).resolve(strict=False).is_relative_to(root)
            for mount in mounts
        ):
            raise ValueError("another running container is using installation files")


def verify_release(target: dict[str, str]) -> None:
    published = CHECK.check(target["tag"])
    expected_image = f"{target['image']}@{target['digest']}"
    if (
        published.get("commit") != target["commit"]
        or published.get("image") != expected_image
        or published.get("runtipiCompatibility") != target["runtipiCompatibility"]
        or ("installationProtocol" in target and published.get("installationProtocol") != target["installationProtocol"])
    ):
        raise ValueError("target manifest does not match the verified GitHub and GHCR release")


def controller_tools(context: str, lock_fd: int | None = None):
    tools = load_script("orbis-install-transaction.py", "orbis_controller_update_transaction")
    reader = tools.APPS.Docker(context)
    reader.lock_fd = lock_fd
    return tools, reader


def checkpoint_path(snapshot: Path) -> Path:
    return snapshot.with_name(snapshot.name + ".checkpoint.json")


def restore_core_policies(root: Path, context: str, checkpoint: dict) -> None:
    tools, reader = controller_tools(context, HOST.LOCK_DESCRIPTOR.get())
    core_ownership(root, context)
    for original in tools.ordered(checkpoint, starting=True):
        role = checkpoint["roles"][original["id"]]
        name = {"controller": "runtipi", "database": "runtipi-db", "queue": "runtipi-queue", "proxy": "runtipi-reverse-proxy"}[role]
        identifier = docker_checked(context, ["inspect", "--format", "{{.Id}}", name], root, "the updated core identity is unavailable")
        policy = tools.APPS.policy(original["restartPolicy"])
        flag = policy["Name"] + (f":{policy['MaximumRetryCount']}" if policy["Name"] == "on-failure" else "")
        reader.change(["update", "--restart", flag, identifier])


def backup_policy(target: dict[str, str], current: dict[str, str] | None = None) -> str:
    if current is not None and HOST.PLAN.is_runtipi_412_upgrade(current, target):
        return 'automatic'
    return 'none' if target.get('installationProtocol') == HOST.PLAN.INSTALLATION_PROTOCOL else 'automatic'


def update_plan(root: Path, current: dict[str, str], target: dict[str, str], context: str, snapshot: Path) -> dict[str, object]:
    if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.-]*", context):
        raise ValueError("Docker context name is invalid")
    if current["digest"] == target["digest"]:
        raise ValueError("current and target image digests are identical")
    cross_base = HOST.PLAN.is_runtipi_412_upgrade(current, target)
    policy = backup_policy(target, current)
    scoped = cross_base or policy == 'none'
    if policy == 'automatic' and shutil.which("rsync") is None:
        raise ValueError("rsync is required to restore a stopped installation snapshot")
    if journal_path(snapshot).exists() or journal_path(snapshot).is_symlink():
        raise ValueError("an update journal already exists for this snapshot destination")
    expected = HOST.installation_fingerprint(root, current, context)
    HOST.require_current_state(root, expected)
    candidate = HOST.PLAN.plan(root, current if cross_base else target)
    compatibility = HOST.PLAN.review_412(root, current, target) if cross_base else None
    current_image = HOST.controller_reference(root, current, context)
    if HOST.retained_state(root):
        HOST.resolve_current_identity(root, context, current)
    if candidate.get("configuredImage") != current_image:
        raise ValueError("the configured core image differs from the enrolled release")
    docker_checked(context, ["info", "--format", "{{.ID}}"], root, "the selected Docker context is unavailable")
    core_ownership(root, context)
    core = HOST.current_core(root, context)
    if core.get("image") != current_image or core.get("state") != "running" or core.get("health") != "healthy":
        raise ValueError("the enrolled Orbis core must be running and healthy")
    verify_release(target)
    if scoped:
        tools, reader = controller_tools(context)
        if cross_base:
            tools.verify_runtipi_configuration_staging(root, reader)
        checkpoint = tools.review(root, reader, snapshot, checkpoint_path(snapshot), scope=CONTROLLER.SCOPE, backup=cross_base)
        snapshot_bytes = checkpoint["storage"]["estimatedBytes"]
    else:
        HOST.require_unambiguous_core_compose(root, context)
        require_quiet_apps(root, context)
        snapshot_bytes = SNAPSHOT.preflight(root, snapshot)["bytes"]
    result = {
        "result": "ready-to-update",
        "root": str(root),
        "dockerContext": context,
        "previousTag": current["tag"],
        "targetTag": target["tag"],
        "targetImage": f"{target['image']}@{target['digest']}",
        "snapshot": str(snapshot),
        "snapshotBytes": snapshot_bytes,
        "backupPolicy": policy,
        "runningAppsMustBeStopped": not scoped,
    }
    if scoped:
        result["checkpoint"] = checkpoint
    if compatibility is not None:
        result["runtipiReviewSha256"] = tools.APPS.digest(compatibility)
    return result


def validate_runtipi_binding(snapshot, target, review_sha, binding):
    if (type(binding) is not dict or set(binding) !=
            {"operationId", "approvedReviewSha256", "sourceReceiptSha256", "targetReceiptSha256"}
            or any(not isinstance(value, str) for value in binding.values())
            or not all(re.fullmatch(r"[0-9a-f]{64}", binding[key]) for key in binding if key != "operationId")
            or binding["approvedReviewSha256"] != review_sha):
        raise ValueError("This base upgrade requires its coordinated configuration review")
    operation = uuid.UUID(binding["operationId"])
    if operation.version != 4 or str(operation) != binding["operationId"] or snapshot.name != f"orbis-{target['tag']}-{operation}":
        raise ValueError("The base upgrade review belongs to another operation")


def stop_core(root: Path, context: str, allow_absent: bool = False) -> None:
    existing = core_ownership(root, context, allow_absent=allow_absent)
    for service in CORE_SERVICES:
        if service not in existing:
            continue
        state = docker_checked(context, ["inspect", "--format", "{{.State.Status}}", service], root, "Docker could not inspect core state")
        if state == "running":
            docker_checked(context, ["stop", service], root, "Docker could not stop a core service")
    for service in CORE_SERVICES:
        if service not in existing:
            continue
        state = docker_checked(context, ["inspect", "--format", "{{.State.Status}}", service], root, "Docker could not inspect stopped core")
        if state not in {"exited", "created"}:
            raise RuntimeError("a core service is still writing to the installation")


def configured_core(root: Path, context: str) -> set[str]:
    names = docker_checked(context, HOST.compose_args(root) + ["config", "--services"], root, "Docker Compose could not list core services")
    services = set(names.splitlines())
    if not set(REQUIRED_CORE_SERVICES) <= services:
        raise ValueError("Docker Compose is missing a required core service")
    return services


def start_core(root: Path, context: str, force_recreate: bool = False) -> None:
    HOST.require_unambiguous_core_compose(root, context)
    configured = configured_core(root, context)
    services = [name for name in ("runtipi", "runtipi-db", "runtipi-queue", "runtipi-reverse-proxy") if name in configured]
    command = HOST.compose_args(root) + ["up", "--detach", "--no-build", "--wait", "--pull", "never"]
    if force_recreate:
        command.append("--force-recreate")
    command.extend(services)
    docker_checked(context, command, root, "Docker Compose could not start the core services")


def rollback(root: Path, current: dict[str, str], context: str, snapshot: Path, record: dict[str, object], *, controller_state_dir=Path("/var/lib/orbis/state")) -> None:
    if unbacked_job(record):
        require_local_recovery(snapshot, record)
    retained_source(root, context, record, current)
    scope = record.get('backupScope')
    original = record.get('rollbackStartedFrom', record['stage'])
    if scope != CONTROLLER.SCOPE and (scope != 'controller' or original not in {'stopping', 'stopped', 'snapshotting', 'snapshot-ready'}):
        HOST.require_unambiguous_core_compose(root, context)
    origin = record.setdefault("rollbackStartedFrom", record["stage"])
    record["stage"] = "rolling-back"
    write_journal(snapshot, record)
    if record.get("backupScope") == CONTROLLER.SCOPE:
        runtime = CONTROLLER.ControllerUpdate(HOST, root, context, snapshot, current, record['targetPublication'], controller_state_dir)
        protected = runtime.read()
        runtime.preserved(protected)
        if origin in {'preparing', 'downloading', 'pulled'}:
            raw = runtime.verify_source(protected)
            if not raw['State'].get('Running') or (raw['State'].get('Health') or {}).get('Status') != 'healthy':
                raise ValueError('Controller preparation changed the live source')
            record['stage'] = 'aborted'
            write_journal(snapshot, record)
            return
        tools, reader = controller_tools(context, HOST.LOCK_DESCRIPTOR.get())
        checkpoint = protected['checkpoint']
        checkpoint_journal = checkpoint_path(snapshot)
        if protected.get('sourceBootstrapEnablement') is not None and origin in {'stopping', 'stopped', 'snapshotting', 'snapshot-ready'}:
            if not os.path.lexists(checkpoint_journal):
                if origin != 'stopping':
                    raise ValueError('Source enablement requires its protected checkpoint journal')
                raw = runtime.verify_source(protected)
                if not raw['State'].get('Running') or (raw['State'].get('Health') or {}).get('Status') != 'healthy':
                    raise ValueError('The original controller is not healthy before checkpoint preparation')
                record['stage'] = 'aborted'
                write_journal(snapshot, record)
                return
            pending = tools.read_record(checkpoint_journal, root, reader)
            if pending['review'] != checkpoint:
                raise ValueError('Checkpoint recovery differs from protected controller authority')
            if pending['stage'] in {'prepared', 'quiescing', 'snapshotting'}:
                if runtime.validate_retirement(protected)['phase'] != 'held' or protected.get('candidateId'):
                    raise ValueError('Only the original stopped controller can complete an interrupted checkpoint')
                runtime.verify_source(protected)
                tools.complete_rollback_checkpoint(root, reader, checkpoint_journal, checkpoint)
        runtime.stop_for_rollback()
        original_verifier = None
        migration_args = None
        saved = None
        if checkpoint_journal.exists() or checkpoint_journal.is_symlink():
            saved = tools.read_record(checkpoint_journal, root, reader)
            if saved['review'] != checkpoint:
                raise ValueError('Checkpoint recovery differs from protected controller authority')
            if saved.get('runtipiConfiguration') is not None:
                migration_args = (root, reader, checkpoint_journal, current, record['targetPublication'], record['runtipiBinding'])
                if saved['stage'] != 'recovered':
                    tools.runtipi_configuration_recovery_state(*migration_args)
                def original_verifier():
                    tools.verify_restored_runtipi_configuration(*migration_args)
        if record.get("runtipiBinding") is not None and (
                origin in {"snapshot-ready", "staged"} and saved is None
                or origin == "staged" and migration_args is None):
            raise ValueError("The base upgrade rollback requires its protected configuration checkpoint")
        reconstructed = runtime.restore_reconstructed_checkpoint()
        if reconstructed and migration_args is not None:
            tools.verify_restored_runtipi_configuration(*migration_args, reconstructed=True)
        elif not reconstructed and saved is not None:
            if saved['stage'] != 'recovered':
                options = {} if original_verifier is None else {'before_originals_start': original_verifier}
                tools.recover(root, reader, checkpoint_journal, host_writers_stopped=True,
                              before_controller_start=runtime.verify_source_bootstrap, **options)
            elif original_verifier is not None:
                original_verifier()
        runtime.start_original()
        runtime.restore_policies(target=False)
        restore_retained_enrollment(root, current, context, record)
        HOST.write_state(root, HOST.installation_fingerprint(root, current, context))
        record['stage'] = 'rolled-back'
        write_journal(snapshot, record)
        return
    if record.get("backupScope") == "controller":
        tools, reader = controller_tools(context, HOST.LOCK_DESCRIPTOR.get())
        checkpoint = record["checkpoint"]
        tools.validate_review(checkpoint)
        if origin in {"stopping", "stopped", "snapshotting", "snapshot-ready"}:
            checkpoint_journal = checkpoint_path(snapshot)
            if not checkpoint_journal.exists() and not checkpoint_journal.is_symlink():
                # Checkpointing writes its journal before changing any service.
                expected = HOST.installation_fingerprint(root, current, context)
                HOST.require_current_state(root, expected)
                core_ownership(root, context)
                core = HOST.current_core(root, context)
                if core.get("image") != previous_reference(root, current, context, record) or core.get("state") != "running" or core.get("health") != "healthy":
                    raise RuntimeError("previous Orbis release is not healthy before service downtime")
                record["stage"] = "aborted"
                write_journal(snapshot, record)
                return
            if tools.read_record(checkpoint_journal, root, reader)["stage"] != "recovered":
                tools.recover(root, reader, checkpoint_journal, host_writers_stopped=True)
        else:
            existing = core_ownership(root, context, allow_absent=True)
            for name in CORE_SERVICES:
                if name in existing:
                    identifier = docker_checked(context, ["inspect", "--format", "{{.Id}}", name], root, "the core identity could not be inspected for recovery")
                    reader.change(["update", "--restart", "no", identifier])
            stop_core(root, context, allow_absent=True)
            manifest = tools.STORAGE.verified_manifest(snapshot)
            if manifest["plan"] != checkpoint["storage"]:
                raise ValueError("the control storage backup does not match this update")
            reviewed = tools.RESTORE.review(root, reader, snapshot)
            restore_journal = snapshot.with_name(snapshot.name + ".restore.json")
            if restore_journal.exists() and tools.RESTORE.private_json(restore_journal).get("stage") == "complete":
                restore_journal = snapshot.with_name(snapshot.name + f".restore-{uuid.uuid4()}.json")
            tools.RESTORE.restore(root, reader, reviewed, restore_journal, host_writers_stopped=True, recover=restore_journal.exists())
            restore_retained_enrollment(root, current, context, record)
            start_core(root, context, force_recreate=True)
            restore_core_policies(root, context, checkpoint)
        restore_retained_enrollment(root, current, context, record)
        expected = HOST.installation_fingerprint(root, current, context)
        HOST.require_current_state(root, expected)
        if record.get("retainedSource"):
            HOST.resolve_current_identity(root, context, current)
        core = HOST.current_core(root, context)
        if core.get("image") != previous_reference(root, current, context, record) or core.get("health") != "healthy":
            raise RuntimeError("previous Orbis release did not recover to a healthy state")
        record["stage"] = "rolled-back"
        write_journal(snapshot, record)
        return
    stop_core(root, context, allow_absent=True)
    require_quiet_apps(root, context)
    if SNAPSHOT.sidecar(snapshot).is_file():
        saved = SNAPSHOT.verify(snapshot, root)
        if saved.get("release") != current["tag"] or saved.get("dockerContext") != context:
            raise ValueError("snapshot was captured for another release or Docker context")
        result = subprocess.run(
            ["rsync", "-a", "--checksum", "--delete", "--numeric-ids", "--", f"{snapshot}/", f"{root}/"],
            capture_output=True,
            check=False,
        )
        if result.returncode:
            raise RuntimeError("verified snapshot restore failed; keep the stopped services and inspect locally")
        mode = saved.get("sourceRootMode")
        if not isinstance(mode, int) or not 0 <= mode <= 0o7777:
            raise ValueError("snapshot root mode is invalid")
        os.chmod(root, mode)
        actual = SNAPSHOT.fingerprint(root)
        if any(actual[key] != saved.get(key) for key in actual):
            raise RuntimeError("restored installation does not match the verified snapshot")
    restore_retained_enrollment(root, current, context, record)
    expected = HOST.installation_fingerprint(root, current, context)
    HOST.require_current_state(root, expected)
    start_core(root, context, force_recreate=True)
    if record.get("retainedSource"):
        HOST.resolve_current_identity(root, context, current)
    core = HOST.current_core(root, context)
    if core.get("image") != previous_reference(root, current, context, record) or core.get("health") != "healthy":
        raise RuntimeError("previous Orbis release did not recover to a healthy state")
    record["stage"] = "rolled-back"
    write_journal(snapshot, record)


def prepared_image_matches(context, target, root, prepared_image_id):
    if prepared_image_id is None:
        return False
    reference = f"{target['image']}@{target['digest']}"
    try:
        output = docker_checked(context, ["image", "inspect", "--format",
            '{"Id":{{json .Id}},"RepoDigests":{{json .RepoDigests}}}', reference], root,
            "The prepared Orbis image is no longer available")
        return verified_image_id(json.loads(output), reference) == prepared_image_id
    except (OSError, ValueError, RuntimeError, subprocess.SubprocessError):
        return False


def finish_staged_update(root, context, target, snapshot, record, scoped_runtime):
    def publish_progress(phase):
        if record["stage"] != "staged" or phase not in PROGRESS_PHASES:
            raise ValueError("update progress does not match the staged target")
        record["progressPhase"] = phase
        write_journal(snapshot, record)
    if record.get("backupScope") == CONTROLLER.SCOPE:
        scoped_runtime.start_target(progress=publish_progress)
    else:
        publish_progress("restarting")
        start_core(root, context)
        publish_progress("verifying")
    publish_healthy_target(root, context, target, record, scoped_runtime)


def publish_healthy_target(root, context, target, record, scoped_runtime):
    core = HOST.current_core(root, context)
    if core.get("image") != f"{target['image']}@{target['digest']}" or core.get("state") != "running" or core.get("health") != "healthy":
        raise RuntimeError("new Orbis core did not reach the verified image and healthy state")
    HOST.write_state(root, HOST.published_installation_fingerprint(root, target, context))
    if record.get("backupScope") == CONTROLLER.SCOPE:
        scoped_runtime.restore_policies(target=True)
        record["controllerCleanupRequired"] = scoped_runtime.commit()
    elif record.get("backupScope") == "controller":
        restore_core_policies(root, context, record["checkpoint"])


def recover_replacement(root, context, target, snapshot, record, runtime, protected):
    override = root / 'orbis-compose.yml'
    # A stopped worker cannot write failure details after systemd reaps it.
    interrupted = (record.get('stage') == 'staged' and not any(key in record for key in ('failureStage', 'failureCode', 'failureType')))
    recorded = (record.get('stage') == 'recovery-required' and record.get('failureStage') == 'staged'
                and record.get('failureCode') == 'recovery-required')
    if (not (interrupted or recorded) or record.get('progressPhase') != 'restarting' or record.get('targetPublication') != target
            or record.get('backupScope') != CONTROLLER.SCOPE or 'retainedSource' in record
            or protected['checkpoint']['journal'] != str(checkpoint_path(snapshot))
            or override.is_symlink() or override.read_text() != HOST.STAGE.staged_content(target)
            or not prepared_image_matches(context, target, root, protected.get('targetImageId'))):
        require_local_recovery(snapshot, record)
    runtime.resume_replacement(protected)
    publish_healthy_target(root, context, target, record, runtime)
    for key in ('failureStage', 'failureCode', 'failureType'):
        record.pop(key, None)


def can_resume_before_cutover(root, context, target, snapshot, record, runtime, protected):
    """Prove the original stopped source still owns the reviewed, unwritten handoff."""
    network = protected.get('coreNetwork') or {}
    override = root / 'orbis-compose.yml'
    checkpoint = record['checkpoint']
    if (record.get('targetPublication') != target or 'retainedSource' in record or 'progressPhase' in record
            or not CONTROLLER.unbacked(protected) or protected.get('checkpoint') != checkpoint
            or protected.get('phase') != 'prepared'
            or (protected.get('sourceRetirement') or {}).get('phase') != 'held'
            or network.get('goal') != 'source' or network.get('active') is not None
            or network.get('retirement') is not None
            or {'candidateId', 'candidateDefinition', 'noBackupHandoffSha256', 'unbackedWritesPossible'} & protected.keys()
            or override.is_symlink() or override.read_text() != HOST.STAGE.staged_content(target)
            or not prepared_image_matches(context, target, root, protected.get('targetImageId'))):
        return False

    proof = CONTROLLER.TOOLS.read_no_backup_handoff(checkpoint_path(snapshot), root, runtime.runtime.reader)
    return (proof['review'] == checkpoint and runtime.optional_container(protected['candidateName']) is None
            and runtime.read() == protected)


def apply_update(root: Path, current: dict[str, str], target: dict[str, str], context: str, snapshot: Path, *, expected_source=None, expected_backup_policy=None, runtipi_binding=None, controller_state_dir=Path("/var/lib/orbis/state"), lock_fds=None, prepared_image_id=None) -> dict[str, object]:
    lock_options = {} if lock_fds is None else {'inherited': lock_fds}
    with HOST.host_lock(root, **lock_options) as lock_fd:
        planned = update_plan(root, current, target, context, snapshot)
        review_sha = planned.get("runtipiReviewSha256")
        if review_sha is not None:
            validate_runtipi_binding(snapshot, target, review_sha, runtipi_binding)
        elif runtipi_binding is not None:
            raise ValueError("Unexpected base upgrade authority")
        policy = 'none' if planned.get('checkpoint', {}).get('backupPolicy') == 'none' else 'automatic'
        if expected_backup_policy is not None and expected_backup_policy != policy:
            raise ValueError('The update backup policy changed; review this update again')
        if expected_source is not None and HOST.retained_descriptor(root, context, current) != expected_source:
            raise ValueError("retained source changed after update approval")
        record = {
            "schema": JOURNAL_SCHEMA,
            "root": str(root),
            "snapshot": str(snapshot),
            "dockerContext": context,
            "previousDigest": current["digest"],
            "targetDigest": target["digest"],
            "stage": "preparing",
        }
        if runtipi_binding is not None:
            record["runtipiBinding"] = runtipi_binding
        if HOST.retained_state(root):
            descriptor = HOST.retained_descriptor(root, context, current)
            record["retainedSource"] = {"schema": "orbis.update-retained-source.v1", "descriptor": descriptor,
                "descriptorDigest": HOST.IDENTITY.PUBLICATION.digest(HOST.IDENTITY.PUBLICATION.canonical(descriptor)),
                "publication": HOST.IDENTITY.PUBLICATION.release_identity(current), "target": HOST.IDENTITY.PUBLICATION.release_identity(target)}
            retained_source(root, context, record, current, target)
        if "checkpoint" in planned:
            record.update(backupScope=CONTROLLER.SCOPE, checkpoint=planned["checkpoint"], targetPublication=target)
            if planned["checkpoint"].get('backupPolicy') == 'none':
                record.update(schema=NO_BACKUP_JOURNAL_SCHEMA, backupPolicy='none')
        write_journal(snapshot, record)
        scoped_runtime = None
        try:
            if not prepared_image_matches(context, target, root, prepared_image_id):
                record["stage"] = "downloading"
                write_journal(snapshot, record)

                def publish_download(progress):
                    record["download"] = progress
                    write_journal(snapshot, record)

                pull_verified_image(context, target, root, publish_download)
            record["stage"] = "pulled"
            write_journal(snapshot, record)
            if record.get("backupScope") == CONTROLLER.SCOPE:
                scoped_runtime = CONTROLLER.ControllerUpdate(HOST, root, context, snapshot, current, target, controller_state_dir)
                scoped_runtime.prepare(planned['checkpoint'])
            record["stage"] = "stopping"
            write_journal(snapshot, record)
            if unbacked_job(record):
                tools, reader = controller_tools(context, lock_fd)
                tools.quiesce_without_backup(root, reader, planned["checkpoint"], host_writers_stopped=True)
                record["stage"] = "handoff-ready"
                write_journal(snapshot, record)
            elif record.get("backupScope") in {"controller", CONTROLLER.SCOPE}:
                tools, reader = controller_tools(context, lock_fd)
                def publish_checkpoint(phase):
                    if phase not in {"stopping", "snapshotting", "snapshot-ready"}:
                        raise ValueError("checkpoint progress does not match the update")
                    record["stage"] = phase
                    write_journal(snapshot, record)
                tools.checkpoint(root, reader, planned["checkpoint"], host_writers_stopped=True, progress=publish_checkpoint)
            else:
                stop_core(root, context)
                require_quiet_apps(root, context)
                record["stage"] = "stopped"
                write_journal(snapshot, record)
                record["stage"] = "snapshotting"
                write_journal(snapshot, record)
                SNAPSHOT.capture(root, snapshot, current["tag"], context)
            if not unbacked_job(record):
                record["stage"] = "snapshot-ready"
                write_journal(snapshot, record)
            source = retained_source(root, context, record, current, target)
            if runtipi_binding is not None:
                args = (root, reader, checkpoint_path(snapshot), current, target, runtipi_binding)
                tools.prepare_runtipi_configuration(*args)
                tools.stage_runtipi_configuration(*args)
            elif source:
                if (root / "orbis-compose.yml").read_text() != HOST.AUTHORITY.override_content(current, source["creationReference"]):
                    raise ValueError("retained source override changed before update staging")
                HOST.AUTHORITY.atomic(root / "orbis-compose.yml", HOST.STAGE.staged_content(target).encode())
            else:
                HOST.STAGE.stage(root, target)
            record["stage"] = "staged"
            write_journal(snapshot, record)
            try:
                finish_staged_update(root, context, target, snapshot, record, scoped_runtime)
            except ValueError:
                # A transient observation can fail after quiescence. Check the
                # complete stopped inventory before one final attempt. Never
                # repeat a sealed handoff, creation, retirement or start.
                if not unbacked_job(record) or not can_resume_before_cutover(
                        root, context, target, snapshot, record, scoped_runtime, scoped_runtime.read()):
                    raise
                finish_staged_update(root, context, target, snapshot, record, scoped_runtime)
            record["stage"] = "complete"
            write_journal(snapshot, record)
            return {"result": "healthy", "releaseTag": target["tag"], "snapshot": str(snapshot), "journal": str(journal_path(snapshot))}
        except Exception as error:
            if scoped_runtime is not None:
                try:
                    protected = scoped_runtime.read()
                except FileNotFoundError:
                    protected = {}
                if protected.get('phase') == 'committed':
                    return {'result': 'healthy', 'releaseTag': target['tag'], 'snapshot': str(snapshot),
                            'controllerCleanupRequired': protected.get('cleanupRequired', True)}
            record.update(failure_details(record["stage"], error))
            if record["stage"] in {"preparing", "downloading", "pulled"}:
                record["stage"] = "aborted"
                write_journal(snapshot, record)
                if (scoped_runtime is not None
                        and isinstance(error, CONTROLLER.CapabilityError)):
                    try:
                        scoped_runtime.retire_rejected_probe()
                    except Exception:
                        # The original rejection remains authoritative; an unknown
                        # probe or interrupted cleanup needs its protected review.
                        pass
                raise RuntimeError("update stopped before service downtime") from error
            if unbacked_job(record):
                require_local_recovery(snapshot, record)
            try:
                rollback(root, current, context, snapshot, record, controller_state_dir=controller_state_dir)
            except Exception as rollback_error:
                record["stage"] = "rollback-failed"
                write_journal(snapshot, record)
                raise RuntimeError(f"update and automatic rollback failed; preserve {snapshot} and inspect the stopped installation") from rollback_error
            if record["stage"] == "aborted":
                raise RuntimeError("update stopped before service downtime") from error
            raise RuntimeError("update failed; the previous release was restored and is healthy") from error


def recover(root: Path, current: dict[str, str], target: dict[str, str], context: str, snapshot: Path, *, controller_state_dir=Path("/var/lib/orbis/state"), lock_fds=None) -> dict[str, object]:
    lock_options = {} if lock_fds is None else {'inherited': lock_fds}
    with HOST.host_lock(root, **lock_options):
        record = read_journal(snapshot, root, context, current, target)
        if unbacked_job(record):
            if record.get('stage') in TERMINAL_STAGES:
                raise ValueError("update transaction is already complete or recovered")
            runtime = CONTROLLER.ControllerUpdate(HOST, root, context, snapshot, current, target, controller_state_dir)
            try:
                protected = runtime.read()
            except FileNotFoundError:
                protected = None
            if protected is not None:
                if not CONTROLLER.unbacked(protected) or protected.get('checkpoint') != record['checkpoint']:
                    raise ValueError('The protected controller update policy changed')
                replacing = protected.get('phase') == 'replacing' and record.get('progressPhase') == 'restarting'
                if protected.get('phase') == 'committed' or record.get('stage') == 'recovery-required' or (replacing and record.get('stage') == 'staged'):
                    if protected.get('phase') == 'committed':
                        record['controllerCleanupRequired'] = runtime.commit()
                    elif replacing:
                        recover_replacement(root, context, target, snapshot, record, runtime, protected)
                    else:
                        if (record.get('failureStage') != 'staged' or record.get('failureCode') != 'recovery-required'
                                or not can_resume_before_cutover(root, context, target, snapshot, record, runtime, protected)):
                            require_local_recovery(snapshot, record)
                        for key in ('failureStage', 'failureCode', 'failureType'):
                            record.pop(key, None)
                        record['stage'] = 'staged'
                        finish_staged_update(root, context, target, snapshot, record, runtime)
                    record['stage'] = 'complete'
                    write_journal(snapshot, record)
                    return {'result': 'healthy', 'releaseTag': target['tag'], 'snapshot': str(snapshot),
                            'controllerCleanupRequired': record['controllerCleanupRequired'], 'backupCreated': False}
            if record.get('stage') not in {'preparing', 'downloading', 'pulled'}:
                require_local_recovery(snapshot, record)
        if record.get('backupScope') == CONTROLLER.SCOPE and not unbacked_job(record):
            runtime = CONTROLLER.ControllerUpdate(HOST, root, context, snapshot, current, target, controller_state_dir)
            try:
                protected = runtime.read()
            except FileNotFoundError:
                if record.get('stage') not in {'preparing', 'downloading', 'pulled'}:
                    raise
                protected = {}
            if protected.get('phase') == 'committed':
                record['controllerCleanupRequired'] = runtime.commit()
                record['stage'] = 'complete'
                write_journal(snapshot, record)
                return {'result': 'healthy', 'releaseTag': target['tag'], 'snapshot': str(snapshot),
                        'controllerCleanupRequired': record['controllerCleanupRequired']}
            if (record.get('stage') == 'aborted' and record.get('failureCode') == CONTROLLER.CapabilityError.code):
                try:
                    runtime.retire_rejected_probe()
                except Exception:
                    pass
        if record.get("stage") in TERMINAL_STAGES:
            raise ValueError("update transaction is already complete or recovered")
        if record.get("stage") in {"preparing", "downloading", "pulled"}:
            expected = HOST.installation_fingerprint(root, current, context)
            HOST.require_current_state(root, expected)
            core_ownership(root, context)
            core = HOST.current_core(root, context)
            if (
                core.get("image") != previous_reference(root, current, context, record)
                or core.get("state") != "running"
                or core.get("health") != "healthy"
            ):
                raise RuntimeError("previous release is not healthy before service downtime")
            record.setdefault("failureStage", record["stage"])
            record["stage"] = "aborted"
            write_journal(snapshot, record)
            return {"result": "aborted-before-downtime", "releaseTag": current["tag"]}
        try:
            rollback(root, current, context, snapshot, record, controller_state_dir=controller_state_dir)
        except Exception as error:
            record["stage"] = "rollback-failed"
            write_journal(snapshot, record)
            raise RuntimeError(f"recovery failed; preserve {snapshot} and inspect the stopped installation") from error
        if record["stage"] == "aborted":
            return {"result": "aborted-before-downtime", "releaseTag": current["tag"]}
        return {"result": "rolled-back", "releaseTag": current["tag"], "snapshot": str(snapshot)}


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=("plan", "apply", "recover"))
    parser.add_argument("root", type=Path, help="enrolled Orbis CLI v4.10.1 installation root")
    parser.add_argument("current_manifest", type=Path, help="currently enrolled release manifest")
    parser.add_argument("target_manifest", type=Path, help="new published Orbis release manifest")
    parser.add_argument("--docker-context", required=True, help="explicit Docker context name")
    parser.add_argument("--snapshot", type=Path, required=True, help="new snapshot directory outside the installation")
    parser.add_argument("--confirm-root", help="exact resolved installation root for apply and recover")
    args = parser.parse_args()
    try:
        root = args.root.expanduser().resolve(strict=True)
        expanded_snapshot = args.snapshot.expanduser()
        snapshot = expanded_snapshot.parent.resolve(strict=True) / expanded_snapshot.name
        current = HOST.PLAN.validate_manifest(json.loads(args.current_manifest.read_text(encoding="utf-8")))
        target = HOST.PLAN.validate_manifest(json.loads(args.target_manifest.read_text(encoding="utf-8")))
        if args.action == "plan":
            result = update_plan(root, current, target, args.docker_context, snapshot)
        else:
            HOST.require_confirmation(root, args.confirm_root)
            if args.action == "apply":
                result = apply_update(root, current, target, args.docker_context, snapshot)
            else:
                result = recover(root, current, target, args.docker_context, snapshot)
        print(json.dumps(result, indent=2))
        return 0
    except (OSError, ValueError, RuntimeError, json.JSONDecodeError) as error:
        print(f"Orbis host update failed: {error}", file=sys.stderr)
        return 2


if __name__ == "__main__":
    sys.exit(main())
