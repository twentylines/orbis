#!/usr/bin/env python3
"""Discover Runtipi and Orbis installations on an explicitly selected Docker host.

Docker metadata and protected supervisor ownership records are read. No
environment values, images, containers or installation files are changed. A discovered installation still needs a migration plan.
"""

import argparse
import hashlib
import importlib.util
import os
from pathlib import Path
import json
import posixpath
import re
import subprocess
import sys


SCHEMA = "orbis.installation-discovery.v1"
CORE_SERVICES = {"runtipi", "runtipi-db", "runtipi-queue", "runtipi-reverse-proxy"}
CORE_PORTS = {80, 443, 8080}
DATA_MOUNTS = {
    "/app-data", "/data/app-data", "/data/apps", "/data/state", "/data/media",
    "/data/repos", "/data/backups", "/data/user-config", "/data/traefik", "/data/logs",
}
IMAGE_BASES = {"ghcr.io/runtipi/runtipi": "runtipi", "ghcr.io/twentylines/orbis": "orbis"}
IDENTIFIER = re.compile(r"^[0-9a-f]{64}$")
CONTEXT = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$")
VERSION = re.compile(r"^v?\d+\.\d+\.\d+(?:[-.][A-Za-z0-9.-]+)?$")
APP_PART = re.compile(r"^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$")
# App activation passes its frozen Compose document on this descriptor.
FROZEN_APP_COMPOSE = "/proc/self/fd/3"
LIST_FORMAT = (
    '{"id":{{json .ID}},"name":{{json .Names}},"image":{{json .Image}},'
    '"project":{{json (.Label "com.docker.compose.project")}},'
    '"service":{{json (.Label "com.docker.compose.service")}},'
    '"workingDir":{{json (.Label "com.docker.compose.project.working_dir")}},'
    '"configFiles":{{json (.Label "com.docker.compose.project.config_files")}},'
    '"managed":{{json (.Label "runtipi.managed")}},"appUrn":{{json (.Label "runtipi.appurn")}},'
    '"state":{{json .State}},"publishedPorts":{{json .Ports}}}'
)
CORE_FORMAT = '{"id":{{json .Id}},"imageId":{{json .Image}},"mounts":{{json .Mounts}},"labels":{{json .Config.Labels}},"restartPolicy":{{json .HostConfig.RestartPolicy}}}'
IMAGE_FORMAT = '{"version":{{json (index .Config.Labels "org.opencontainers.image.version")}}}'
PORT_FORMAT = '{"id":{{json .Id}},"bindings":{{json .NetworkSettings.Ports}}}'


class InspectionError(RuntimeError):
    pass


def text(value: object, limit: int = 4096) -> str:
    if not isinstance(value, str) or len(value) > limit or any(ord(c) < 32 or ord(c) == 127 for c in value):
        raise InspectionError("Docker returned invalid installation metadata")
    return value


def path(value: object) -> str | None:
    if value in (None, ""):
        return None
    value = text(value)
    if not value.startswith("/") or value.startswith("//"):
        return None
    normalized = posixpath.normpath(value)
    return normalized if normalized != "/" else None


def beneath(value: str, root: str) -> bool:
    return value == root or value.startswith(root + "/")


def image_brand(reference: object) -> str | None:
    reference = text(reference)
    # A colon in the registry address is a port. Only the last path
    # component can carry an image tag.
    prefix, slash, image = reference.partition("@")[0].rpartition("/")
    return IMAGE_BASES.get(prefix + slash + image.partition(":")[0])


class DockerReader:
    def __init__(self, context: str):
        if not CONTEXT.fullmatch(context):
            raise ValueError("Docker context name is invalid")
        self.context = context

    def _read(self, arguments: list[str]) -> str:
        try:
            result = subprocess.run(
                ["docker", "--context", self.context, *arguments],
                text=True, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                timeout=20, check=False,
            )
        except (OSError, UnicodeError, subprocess.TimeoutExpired) as error:
            raise InspectionError("Docker could not be inspected; check the selected context and permissions") from error
        if result.returncode or len(result.stdout) > 8 * 1024 * 1024:
            raise InspectionError("Docker could not be inspected; check the selected context and permissions")
        return result.stdout.strip()

    def _object(self, arguments: list[str]) -> dict:
        try:
            result = json.loads(self._read(arguments))
        except (json.JSONDecodeError, UnicodeError) as error:
            raise InspectionError("Docker returned invalid inspection data") from error
        if not isinstance(result, dict):
            raise InspectionError("Docker returned invalid inspection data")
        return result

    def daemon(self) -> str:
        value = self._read(["info", "--format", "{{.ID}}"])
        if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9:_.-]{0,255}", value):
            raise InspectionError("Docker returned an invalid daemon identity")
        return value

    def socket(self) -> str | None:
        endpoint = self._object(["context", "inspect", self.context, "--format", '{"host":{{json .Endpoints.docker.Host}}}']).get("host")
        if not isinstance(endpoint, str) or not endpoint.startswith("unix://"):
            return None
        return path(endpoint.removeprefix("unix://"))

    def containers(self) -> list[dict]:
        try:
            rows = [json.loads(line) for line in self._read(["container", "ls", "--all", "--no-trunc", "--format", LIST_FORMAT]).splitlines()]
        except (json.JSONDecodeError, UnicodeError) as error:
            raise InspectionError("Docker returned invalid container inventory") from error
        if len(rows) > 4096:
            raise InspectionError("Docker container inventory exceeds the discovery limit")
        return rows

    def inspect_many(self, identifiers: list[str], template: str) -> dict[str, dict]:
        """Read one bounded inventory, without retaining it across reviews."""
        if (len(identifiers) > 4096 or any(not isinstance(value, str) or not IDENTIFIER.fullmatch(value) for value in identifiers)
                or len(set(identifiers)) != len(identifiers)):
            raise InspectionError("The inspection inventory contains invalid container identities")
        records = {}
        received = 0
        for offset in range(0, len(identifiers), 32):
            selected = identifiers[offset:offset + 32]
            try:
                body = self._read(["container", "inspect", "--format", template, *selected])
                received += len(body.encode("utf-8"))
                if received > 32 * 1024 * 1024:
                    raise InspectionError("The inspection inventory exceeds its total size limit")
                rows = [json.loads(line) for line in body.splitlines()]
            except (json.JSONDecodeError, UnicodeError) as error:
                raise InspectionError("Docker returned invalid inspection data") from error
            if (len(rows) != len(selected) or any(not isinstance(row, dict) or row.get("id") not in selected for row in rows)
                    or len({row["id"] for row in rows}) != len(selected)):
                raise InspectionError("Docker changed the requested inspection inventory")
            records.update((row["id"], row) for row in rows)
        return records

    def core(self, identifier: str) -> dict:
        return self._object(["container", "inspect", "--format", CORE_FORMAT, identifier])

    def internal_record(self, group: str, identifier: str) -> dict | None:
        if os.geteuid() != 0 or group not in {'controller-updates', 'core-overlays', 'retained-restores'}:
            return None
        pattern = r'[a-f0-9]{64}' if group == 'controller-updates' else r'[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}'
        if not re.fullmatch(pattern, identifier):
            return None
        self.protected_authority_inspected = True
        if not hasattr(self, '_discovery_authority'):
            spec = importlib.util.spec_from_file_location('orbis_authority_for_discovery', Path(__file__).with_name('orbis-host-retained-authority.py'))
            authority = importlib.util.module_from_spec(spec)
            spec.loader.exec_module(authority)
            self._discovery_authority = authority
        authority = self._discovery_authority
        filename = {'controller-updates': 'runtime.json', 'core-overlays': 'overlay.json', 'retained-restores': 'transaction.json'}[group]
        directory = Path('/var/lib/orbis/state') / group / identifier
        try:
            with authority.protected_directory(directory) as descriptor:
                with authority.protected_file(descriptor, filename, 16 * 1024 * 1024) as body:
                    return authority.P.metadata(body, byte_limit=16 * 1024 * 1024, string_limit=2 * 1024 * 1024)
        except (OSError, ValueError):
            # Missing or untrusted ownership never hides an ordinary installation.
            return None

    def image(self, identifier: str) -> dict:
        return self._object(["image", "inspect", "--format", IMAGE_FORMAT, identifier])

    def ports(self, identifier: str) -> dict:
        return self._object(["container", "inspect", "--format", PORT_FORMAT, identifier])


def validate_rows(rows: list[dict]) -> None:
    identifiers = set()
    names = set()
    for row in rows:
        if not isinstance(row, dict):
            raise InspectionError("Docker returned invalid container inventory")
        for key in ("id", "name", "image", "project", "service", "workingDir", "state", "publishedPorts", "managed", "appUrn"):
            text(row.get(key))
        text(row.get("configFiles", ""))
        if not IDENTIFIER.fullmatch(row["id"]) or row["id"] in identifiers or not row["name"] or row["name"] in names:
            raise InspectionError("Docker returned duplicate or invalid container identities")
        identifiers.add(row["id"])
        names.add(row["name"])


def validate_mounts(mounts: object) -> list[dict]:
    if not isinstance(mounts, list) or len(mounts) > 512:
        raise InspectionError("Docker returned invalid installation mounts")
    destinations = set()
    for mount in mounts:
        if not isinstance(mount, dict):
            raise InspectionError("Docker returned invalid installation mounts")
        destination = path(mount.get("Destination"))
        if destination is None or destination in destinations:
            raise InspectionError("Docker returned invalid or duplicate mount destinations")
        destinations.add(destination)
    return mounts


def storage_mounts(mounts: list[dict], root: str | None, app: bool = False) -> list[dict]:
    storage = []
    for mount in mounts:
        destination = path(mount["Destination"])
        if not app and destination not in DATA_MOUNTS:
            continue
        kind = text(mount.get("Type"), 32)
        entry = {"destination": destination, "type": kind}
        if kind == "bind":
            source = path(mount.get("Source"))
            if source is None:
                raise InspectionError("Docker returned invalid installation storage")
            entry["source"] = source
        elif kind == "volume":
            name = text(mount.get("Name"), 255)
            if not name:
                raise InspectionError("Docker returned an unnamed installation volume")
            entry["volume"] = name
        elif kind == "tmpfs":
            entry["volatile"] = True
        else:
            raise InspectionError("Docker returned unsupported installation storage")
        writable = mount.get("RW")
        if writable is not None and not isinstance(writable, bool):
            raise InspectionError("Docker returned invalid mount permissions")
        entry["readOnly"] = not writable if writable is not None else None
        entry["external"] = kind != "bind" or not root or not beneath(entry["source"], root)
        storage.append(entry)
    return sorted(storage, key=lambda entry: entry["destination"])


def summarize_mounts(mounts: object, working: str | None) -> tuple[str | None, str, list[dict]]:
    mounts = validate_mounts(mounts)
    anchors = {}
    for mount in mounts:
        destination = path(mount["Destination"])
        kind = text(mount.get("Type"), 32)
        if destination in {"/data/.env", "/data/docker-compose.yml"} and kind == "bind":
            source = path(mount.get("Source"))
            suffix = destination.removeprefix("/data/")
            if source and posixpath.basename(source) == suffix:
                anchors[destination] = posixpath.dirname(source)
    anchored = next(iter(anchors.values())) if len(anchors) == 2 and len(set(anchors.values())) == 1 else None
    if anchored == "/":
        anchored = None
    if len(anchors) == 2 and len(set(anchors.values())) != 1 or working and anchored and working != anchored:
        root, status = None, "conflicting-paths"
    elif anchored:
        root, status = anchored, "confirmed-by-mounts"
    else:
        root, status = working, "requires-path-verification"
    return root, status, storage_mounts(mounts, root)


def inspect_container(reader: DockerReader, row: dict, inventory: dict | None = None) -> dict:
    core = reader.core(row["id"]) if inventory is None else inventory[row["id"]]
    if core.get("id") != row["id"] or not re.fullmatch(r"sha256:[0-9a-f]{64}", str(core.get("imageId"))):
        raise InspectionError("A container changed during discovery; inspect again")
    return core


def published_ports(reader: DockerReader, rows: list[dict], *, wanted=None) -> list[dict]:
    wanted = CORE_PORTS if wanted is None else wanted
    ports = []
    active = [row for row in rows if row["state"] in {"running", "restarting", "paused"} and row["publishedPorts"]]
    batch = getattr(reader, 'inspect_many', None)
    records = batch([row['id'] for row in active], PORT_FORMAT) if callable(batch) else None
    for row in active:
        record = records[row['id']] if records is not None else reader.ports(row["id"])
        if 'bindings' not in record:
            raise InspectionError("Docker returned incomplete published ports")
        bindings = record["bindings"]
        if bindings is None:
            continue
        if not isinstance(bindings, dict):
            raise InspectionError("Docker returned invalid published ports")
        for protocol, values in bindings.items():
            if values is None:
                continue
            if not re.fullmatch(r"\d+/(?:tcp|udp|sctp)", protocol) or not isinstance(values, list):
                raise InspectionError("Docker returned invalid published ports")
            for value in values:
                if not isinstance(value, dict) or not re.fullmatch(r"\d{1,5}", str(value.get("HostPort", ""))):
                    raise InspectionError("Docker returned invalid published ports")
                number = int(value["HostPort"])
                if not 1 <= number <= 65535:
                    raise InspectionError("Docker returned invalid published ports")
                if number in wanted and protocol.endswith("/tcp"):
                    ports.append({"port": number, "container": row["name"], "containerId": row["id"]})
    return sorted({(value["port"], value["containerId"]): value for value in ports}.values(), key=lambda value: (value["port"], value["containerId"]))


def app_directory_evidence(row: dict, installation: dict) -> tuple[list[str], str | None]:
    if installation["rootStatus"] != "confirmed-by-mounts":
        return [], "Controller installation root is not confirmed by its mounts"
    mounts = [item for item in installation["storage"] if item["type"] == "bind" and item["destination"] == "/data/apps"]
    if not mounts:
        return [], "Controller has no confirmed apps bind mount"

    def mapped(directory):
        candidates = set()
        for mount in mounts:
            source = mount["source"]
            if directory and directory != source and beneath(directory, source):
                candidates.add(directory)
            if directory and directory != mount["destination"] and beneath(directory, mount["destination"]):
                relative = posixpath.relpath(directory, mount["destination"])
                parts = relative.split("/")
                # Older containers can lack appurn. Their Compose path must still
                # identify one app under the controller's actual apps bind.
                if row["appUrn"] and (len(parts) != 2 or row["appUrn"] != f"{parts[1]}:{parts[0]}"):
                    return set(), "App URN conflicts with the controller-local Compose directory"
                if len(parts) in {1, 2}:
                    candidates.add(posixpath.join(source, relative))
        return candidates, None

    working = path(row["workingDir"])
    directories, reason = mapped(working)
    if reason:
        return [], reason
    files = set()
    config_files = row.get("configFiles", "")
    if config_files == FROZEN_APP_COMPOSE:
        # Docker retains the descriptor label after the launching process exits.
        # Require the working directory to match this exact registered app.
        if directories and directories == set(registered_app_directories(row, installation)):
            return sorted(directories), None
        return [], "Frozen Compose working directory does not match the registered app"
    for filename in config_files.split(",") if config_files else []:
        filename = path(filename) or (path(posixpath.join(working, filename)) if working else None)
        if filename and posixpath.basename(filename) in {"docker-compose.generated.yml", "docker-compose.yml"}:
            found, reason = mapped(posixpath.dirname(filename))
            if reason:
                return [], reason
            files.update(found)
    if directories and files and directories != files:
        return [], "Compose working directory and config files identify different apps"
    if config_files and not files:
        return [], "Compose config files do not identify an app in this controller's apps bind mount"
    candidates = files or directories
    return sorted(candidates), None if candidates else "Compose paths do not identify an app in this controller's apps bind mount"


def app_directories(row: dict, installation: dict) -> list[str]:
    return app_directory_evidence(row, installation)[0]


def registered_app_identity(row: dict) -> tuple[str, str] | None:
    parts = row["appUrn"].split(":")
    if len(parts) != 2 or any(not APP_PART.fullmatch(part) for part in parts) or row["project"] != "_".join(parts):
        return None
    return parts[0], parts[1]


def registered_app_directories(row: dict, installation: dict) -> list[str]:
    identity = registered_app_identity(row)
    if identity is None or installation["rootStatus"] != "confirmed-by-mounts":
        return []
    app, store = identity
    return [posixpath.join(mount["source"], store, app) for mount in installation["storage"] if mount["type"] == "bind" and mount["destination"] == "/data/apps"]


def app_data_owners(row: dict, installations: list[dict], mounts: list[dict]) -> list[dict]:
    identity = registered_app_identity(row)
    if identity is None:
        return []
    app, store = identity
    owners = []
    for installation in installations:
        if not registered_app_directories(row, installation):
            continue
        data = [posixpath.join(item["source"], store, app) for item in installation["storage"] if item["type"] == "bind" and item["destination"] == "/app-data"]
        if any(mount.get("Type") == "bind" and path(mount.get("Source")) and beneath(path(mount["Source"]), source) for mount in mounts for source in data):
            owners.append(installation)
    return owners


def internal_descriptor(reader, row, core):
    name = row['name']
    if name == 'runtipi' or not hasattr(reader, 'internal_record'):
        return None
    key = r'([a-f0-9]{64})'
    uuid = r'([a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12})'
    role, record, expected_id, expected_image, labels = None, None, None, None, None
    match = re.fullmatch(r'orbis-controller-(probe|candidate|original|source-image|reconstructed)-' + key, name)
    bootstrap = re.fullmatch(r'orbis-bootstrap-(review|rollback)-' + key + r'(?:-[0-9]+)?', name)
    retained = re.fullmatch(r'orbis-retained-' + uuid + r'-(responder|candidate|coordinator|verifier|previous)', name)
    if match or bootstrap:
        kind, identifier = (match or bootstrap).groups()
        record = reader.internal_record('controller-updates', identifier)
        if not isinstance(record, dict) or record.get('schema') != 'orbis.controller-update-preserve-live-proxy.v1':
            return None
        source = record.get('source') or {}
        retirement = record.get('sourceRetirement') or {}
        role = kind if match else 'bootstrap-' + kind
        if role == 'probe':
            expected_id, expected_image = record.get('probeId'), record.get('targetImageId')
            labels = (record.get('probeBody') or {}).get('Labels')
        elif role == 'candidate':
            expected_id, expected_image = record.get('candidateId'), record.get('targetImageId')
            labels = (record.get('body') or {}).get('Labels')
        elif role == 'original':
            expected_id, expected_image = source.get('Id'), source.get('Image')
            labels = (source.get('Config') or {}).get('Labels')
        elif role == 'source-image':
            expected_id, expected_image = retirement.get('anchorId'), retirement.get('imageId')
            labels = (retirement.get('anchorBody') or {}).get('Labels')
        elif role == 'reconstructed':
            expected_id, expected_image = retirement.get('reconstructionId'), retirement.get('imageId')
            labels = (retirement.get('body') or {}).get('Labels')
        else:
            entry = (record.get('bootstrapProbes') or {}).get(kind) or {}
            if entry.get('name') != name:
                return None
            expected_id, expected_image = entry.get('id'), source.get('Image')
            labels = (entry.get('body') or {}).get('Labels')
    elif retained:
        identifier, role = retained.groups()
        groups = ['core-overlays', 'retained-restores'] if role == 'responder' else ['retained-restores']
        for group in groups:
            candidate = reader.internal_record(group, identifier)
            schemas = {'core-overlays': 'orbis.core-maintenance-overlay.v1', 'retained-restores': 'orbis.retained-restore-transaction.v1'}
            if isinstance(candidate, dict) and candidate.get('schema') == schemas[group] and candidate.get('id') == identifier:
                record = candidate
                break
        if not record:
            return None
        source = record.get('source') or {}
        field = {'responder': 'responderId', 'candidate': 'candidateId', 'coordinator': 'workerId', 'verifier': 'verifierId'}.get(role)
        if role == 'previous':
            expected_id, expected_image = source.get('controllerId'), source.get('imageId')
            labels = (source.get('container', {}).get('Config') or {}).get('Labels')
        else:
            expected_id = record.get(field)
            body = ((record.get('intents') or {}).get(role) or {}).get('body') or {}
            labels = body.get('Labels')
            expected_image = source.get('imageId') if role in {'responder', 'coordinator'} else record.get('target', {}).get('creationReference')
        role = 'retained-' + role
    else:
        return None
    if (record.get('context') != reader.context or path(record.get('root')) is None or expected_id != row['id']
            or expected_image != core['imageId'] or not isinstance(labels, dict) or not labels
            or not isinstance(core.get('labels'), dict)
            or any(core['labels'].get(key) != value for key, value in labels.items())):
        return None
    mounts = validate_mounts(core.get('mounts'))
    data = any(item.get('RW') is True and item.get('Type') in {'bind', 'volume'} for item in mounts)
    return {'container': {'id': row['id'], 'name': name, 'state': row['state']}, 'role': role,
            'root': record['root'], 'phase': record.get('phase'), 'protectedOwnership': True,
            'recoveryRequired': data, 'authority': 'protected-supervisor-record'}


def discover(reader: DockerReader, *, resolve_app_owners=None, resolve_registered_app_owners=None) -> dict:
    daemon = reader.daemon()
    rows = reader.containers()
    validate_rows(rows)
    installations, internal = [], []
    prefixes = ('orbis-controller-', 'orbis-bootstrap-', 'orbis-retained-')
    batch = getattr(reader, 'inspect_many', None)
    candidates = [row['id'] for row in rows if row['name'].startswith(prefixes)]
    internal_inventory = batch(candidates, CORE_FORMAT) if callable(batch) else None
    for row in rows:
        brand = image_brand(row["image"])
        core = None
        if row['name'].startswith(prefixes):
            core = inspect_container(reader, row, internal_inventory)
            descriptor = internal_descriptor(reader, row, core)
            if descriptor is not None:
                internal.append(descriptor)
                continue
        if brand is None and not (row["project"] == "runtipi" and row["service"] == "runtipi"):
            continue
        # An app can use a control-plane image without being the installed controller.
        if row["service"] and row["service"] != "runtipi":
            continue
        core = core or inspect_container(reader, row)
        root, root_status, storage = summarize_mounts(core.get("mounts"), path(row["workingDir"]))
        version = reader.image(core["imageId"]).get("version")
        version = version.removeprefix("v") if isinstance(version, str) and VERSION.fullmatch(version) else None
        if not version and ":" in row["image"].split("/")[-1] and "@" not in row["image"]:
            tag = row["image"].rsplit(":", 1)[1]
            version = tag.removeprefix("v") if VERSION.fullmatch(tag) else None
        ownership = row["project"] == "runtipi" and row["service"] == "runtipi"
        owned = {
            item["id"] for item in rows
            if ownership and root and item["project"] == row["project"] and item["service"] in CORE_SERVICES
            and path(item["workingDir"]) == root
        }
        reasons = []
        if brand is None:
            reasons.append("unrecognized-controller-image")
        if not ownership:
            reasons.append("compose-ownership-unverified")
        if not path(row["workingDir"]):
            reasons.append("compose-working-directory-unverified")
        if root_status != "confirmed-by-mounts":
            reasons.append("installation-root-unverified")
        if brand == "runtipi" and version not in {"4.10.1", "4.12.0"}:
            reasons.append("runtipi-version-requires-review")
        choices = []
        if brand == "runtipi":
            choices.append({"mode": "keep", "label": "Replace Runtipi and keep data"})
            if version != "4.12.0":
                choices.append({"mode": "fresh", "label": "Replace Runtipi and start fresh"})
        fingerprint = hashlib.sha256(json.dumps({"daemon": daemon, "container": row["id"], "image": core["imageId"], "root": root, "storage": storage}, sort_keys=True).encode()).hexdigest()
        installations.append({
            "id": fingerprint, "product": brand or "unrecognized", "version": version,
            "container": {"id": row["id"], "name": row["name"], "state": row["state"]},
            "installRoot": root, "rootStatus": root_status, "storage": storage,
            "reviewRequired": reasons, "ownedCoreContainers": sorted(owned), "apps": [],
            "choices": choices,
        })
    unassigned = []
    host_files_inspected = False
    controllers = {item["container"]["id"] for item in installations} | {item["container"]["id"] for item in internal}
    # Core services can carry runtipi.managed too. They have already been
    # classified by project, service and installation root, not by their name.
    core_ids = {identifier for item in installations for identifier in item["ownedCoreContainers"]}
    excluded = controllers | core_ids
    app_rows = [row for row in rows if row["id"] not in excluded and row["managed"].lower() == "true"]
    inspect_many = getattr(reader, "inspect_apps", None)
    inventory = inspect_many([row["id"] for row in app_rows]) if installations and app_rows and callable(inspect_many) else None
    for row in app_rows:
        owners = [item for item in installations if app_directories(row, item)]
        candidates = len(owners)
        core = None
        data_reason = None
        ownership_evidence = None
        if owners and row.get("configFiles") == FROZEN_APP_COMPOSE:
            data_reason = "Frozen Compose working directory matches, but no unique registered local app configuration was verified"
            if resolve_registered_app_owners is not None:
                owners = resolve_registered_app_owners(row, owners)
                host_files_inspected = True
                if len(owners) == 1:
                    ownership_evidence = "registered-app-and-frozen-compose"
            else:
                owners = []
        if not owners and registered_app_identity(row) and any(registered_app_directories(row, item) for item in installations):
            # A maintenance tool can launch a registered app using Compose files
            # elsewhere. Never infer that ownership from its labels alone.
            path_claims = any(
                app_directories({**row, "configFiles": ""}, item) or app_directories({**row, "workingDir": ""}, item)
                or app_directory_evidence(row, item)[1] in {
                    "App URN conflicts with the controller-local Compose directory",
                    "Compose working directory and config files identify different apps",
                }
                for item in installations
            )
            if not path_claims:
                core = inspect_container(reader, row, inventory)
                matched = app_data_owners(row, installations, validate_mounts(core.get("mounts")))
                if matched:
                    candidates = len(matched)
                    data_reason = "App identity and data bind match, but no unique registered local app configuration was verified"
                    if resolve_registered_app_owners is not None:
                        owners = resolve_registered_app_owners(row, matched)
                        host_files_inspected = True
                        if len(owners) == 1:
                            ownership_evidence = "registered-app-and-data-bind"
        if len(owners) > 1 and resolve_app_owners is not None:
            owners = resolve_app_owners(row, owners)
            host_files_inspected = True
        summary = {"container": {"id": row["id"], "name": row["name"], "state": row["state"]}, "appUrn": row["appUrn"] or None}
        if len(owners) != 1:
            summary["compose"] = {"project": row["project"], "service": row["service"], "workingDir": row["workingDir"], "configFiles": row.get("configFiles", "")}
            summary["ownershipReasons"] = (
                ["Ownership evidence matches multiple controllers; no unique local app configuration could establish ownership"] if candidates > 1
                else [data_reason] if data_reason
                else sorted({app_directory_evidence(row, item)[1] for item in installations}) if installations
                else ["No controller with a confirmed installation root was found"]
            )
            unassigned.append(summary)
            continue
        owner = owners[0]
        core = core or inspect_container(reader, row, inventory)
        if ownership_evidence:
            summary["ownershipEvidence"] = ownership_evidence
        summary["storage"] = storage_mounts(validate_mounts(core.get("mounts")), owner["installRoot"], app=True)
        owner["apps"].append(summary)
    for installation in installations:
        installation["apps"].sort(key=lambda value: value["container"]["id"])
    ports = published_ports(reader, rows)
    names = [{"container": row["name"], "containerId": row["id"]} for row in rows if row["name"] in CORE_SERVICES]
    for installation in installations:
        owned = set(installation.pop("ownedCoreContainers"))
        installation["nameConflicts"] = [value for value in names if value["containerId"] not in owned]
        installation["freshPortConflicts"] = [value for value in ports if value["containerId"] not in owned]
    after = reader.containers()
    validate_rows(after)
    if reader.daemon() != daemon or sorted(rows, key=lambda value: value["id"]) != sorted(after, key=lambda value: value["id"]):
        raise InspectionError("Docker changed during discovery; inspect again before choosing an installation")
    if len(installations) > 1:
        result = "select-installation"
    elif installations:
        result = {"runtipi": "runtipi-found", "orbis": "orbis-found"}.get(installations[0]["product"], "installation-requires-review")
    else:
        result = "installation-requires-review" if unassigned else "conflicts-found" if names or ports else "no-controller-found"
    return {
        "schema": SCHEMA, "readOnly": True, "result": result, "dockerContext": reader.context,
        "daemonFingerprint": hashlib.sha256(daemon.encode()).hexdigest(),
        "installations": sorted(installations, key=lambda item: (item["installRoot"] or "", item["id"])),
        "newInstallationConflicts": {"names": names, "ports": ports},
        "unassignedManagedContainers": sorted(unassigned, key=lambda item: item["container"]["id"]),
        "internalContainers": sorted(internal, key=lambda item: item["container"]["id"]),
        "recoveryTargets": sorted([item for item in internal if item["recoveryRequired"]], key=lambda item: item["container"]["id"]),
        "hostFilesInspected": host_files_inspected or bool(internal) or bool(getattr(reader, "protected_authority_inspected", False)), "nativeHostPortsInspected": False, "executionAllowed": False,
        "requiredNextStep": "review-installation-and-backup-plan",
    }


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--docker-context", required=True, help="Docker context on the host to inspect; never changes the selected context")
    args = parser.parse_args()
    try:
        print(json.dumps(discover(DockerReader(args.docker_context)), indent=2))
        return 0
    except (InspectionError, ValueError) as error:
        print(json.dumps({"schema": SCHEMA, "readOnly": True, "result": "inspection-failed", "message": str(error)}), file=sys.stderr)
        return 2


if __name__ == "__main__":
    sys.exit(main())
