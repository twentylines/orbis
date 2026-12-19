#!/usr/bin/env python3
"""Download and verify the installer attached to this exact Orbis release."""

import argparse
import ast
import fcntl
import hashlib
import io
import json
import os
import platform
import re
import shutil
import stat
import subprocess
import sys
import tarfile
import tempfile
from contextlib import contextmanager
from pathlib import Path
from types import ModuleType
from urllib.error import HTTPError
from urllib.parse import urlsplit
from urllib.request import Request, urlopen


EXPECTED_RELEASE = None
INSTALLER = None
CHANNEL_CATALOG = None
INSTALLER_SOURCE_CUSTODY = 1
INSTALLER_REUSABLE_SELECTION = 1
CHANNEL_METADATA_URL = "https://twentylines.github.io/orbis/channels.json"
INSTALLER_BASE_URL = "https://twentylines.github.io/orbis/installer/"
ARCHIVE = "orbis-installer.tar.gz"
MANIFEST = "orbis-installer-manifest.json"
CORE_MANIFEST = "release-manifest.json"
QUALIFIED_CORE_MANIFEST = "qualified-release-manifest.json"
QUALIFIED_CORE_BASE = "4.12.0"
SOURCE_SELECTION = "installer-source-selection.json"
SOURCE_LAUNCHER = "installer-source-launcher.py"
SOURCE_EXECUTION = "installer-source-execution.json"
SOURCE_COPIES = "host-copy-custody"
SELECTION_LOCK_ARGUMENT = "--installer-selection-lock-fd"
OWNER = 0
ALLOWED = re.compile(r"scripts/(?:orbis-[a-z-]+|install-orbis|migration-preflight)\.py|scripts/(?:orbis-host-maintenance-responder|orbis-controller-bootstrap-profile)\.mjs|packaging/systemd/orbis-host\.service")
REQUIRED = {"scripts/install-orbis.py", "scripts/orbis-install.py", "scripts/orbis-install-prerequisites.py", "scripts/orbis-install-ui.py", "scripts/orbis-install-new.py", "scripts/orbis-install-replace.py", "scripts/orbis-install-fresh.py", "scripts/orbis-host-service-enable.py", "scripts/orbis-host-discovery.py", "scripts/orbis-release-check.py", "packaging/systemd/orbis-host.service", "scripts/orbis-proxy-identity.py", "scripts/orbis-host-maintenance-responder.mjs"}

REQUIRED |= {
    "scripts/orbis-host-controller-update.py",
    "scripts/orbis-controller-bootstrap-profile.py",
    "scripts/orbis-controller-bootstrap-profile.mjs",
    "scripts/orbis-reset-authority.py",
    "scripts/orbis-host-layout.py",
    "scripts/orbis-host-credential-fence.py",
    "scripts/orbis-host-credential-peer.py",
    "scripts/orbis-host-credential-service.py",
    "scripts/orbis-host-recovery-admission.py", "scripts/orbis-host-recovery-source.py",
    "scripts/orbis-proxy-adoption.py",
    "scripts/orbis-host-app-create-intent.py",
    "scripts/orbis-host-app-inet-diag.py",
    "scripts/orbis-host-app-port-observer.py",
    "scripts/orbis-host-app-port-policy.py",
    "scripts/orbis-host-retained-app-driver.py",
    "scripts/orbis-host-retained-app-effects.py",
    "scripts/orbis-host-time-machine-capabilities.py",
    "scripts/orbis-host-volume-capture.py",
    "scripts/orbis-host-volume-engine.py",
    "scripts/orbis-host-volume-inventory.py",
    "scripts/orbis-host-volume-service.py",
    "scripts/orbis-app-volume-authority.py",
}

LEGACY_REQUIRED = frozenset(REQUIRED)
REQUIRED |= {
    "scripts/orbis-host-controller-handoff.py",
    "scripts/orbis-host-core-restoration-review.py",
    "scripts/orbis-host-core-restoration.py",
    "scripts/orbis-host-core-live-restoration.py",
    "scripts/orbis-host-core-live-import.py",
    "scripts/orbis-host-core-reconciliation-service.py",
    "scripts/orbis-host-core-preparation-service.py",
    "scripts/orbis-host-core-local-inspection-service.py",
    "scripts/orbis-release-policy.py", "scripts/orbis-host-service.py", "scripts/orbis-host-service-setup.py", "scripts/orbis-host-sentinel-observer.py",
    "scripts/orbis-host-observer-profile.py",
    "scripts/orbis-host-time-machine-core.py", "scripts/orbis-host-core-storage-map.py", "scripts/orbis-host-core-checkpoint.py",
    "scripts/orbis-host-core-capture-reader.py", "scripts/orbis-host-core-capture-service.py", "scripts/orbis-host-core-capture-worker.py",
    "scripts/orbis-host-sentinel-capture.py",
    "scripts/orbis-host-sentinel-publication.py",
    "scripts/orbis-host-sentinel-auto-publication.py",
    "scripts/orbis-host-sentinel-reader.py",
    "scripts/orbis-host-core-capture-lease.py", "scripts/orbis-host-core-capture-reservation.py", "scripts/orbis-host-core-capture-reserved.py",
    "scripts/orbis-host-core-capture-supervisor.py", "scripts/orbis-host-core-capture-completion.py", "scripts/orbis-host-core-capture-retirement.py",
    "scripts/orbis-host-core-capture-namespace.py",
    "scripts/orbis-host-core-capture-restart-retirement.py",
    "scripts/orbis-host-core-capture-failed-recovery.py",
    "scripts/orbis-host-core-capture-abort.py", "scripts/orbis-host-core-capture-empty-abort.py", "scripts/orbis-host-core-capture-unused-abort.py",
}

REQUIRED |= {"scripts/orbis-sentinel-install.py"}
REQUIRED_V5 = REQUIRED | {"scripts/orbis-host-docker-socket-recovery.py",
    "scripts/orbis-host-upgrade-launcher.py", "scripts/orbis-host-upgrade-supervision.py",
    "scripts/orbis-host-upgrade-target.py", "scripts/orbis-host-service-setup.py",
    "scripts/orbis-host-service.py", "scripts/orbis-host-service-upgrade.py"}
SOURCE_CUSTODY_REQUIRED = frozenset({'scripts/install-orbis.py', 'scripts/orbis-install.py',
    'scripts/orbis-host-service-setup.py', 'scripts/orbis-host-service.py', 'scripts/orbis-host-service-upgrade.py',
    'scripts/orbis-sentinel-install.py', 'packaging/systemd/orbis-host.service'})
FILE_LIMITS = {"orbis.installer-bundle.v1": 66, "orbis.installer-bundle.v2": 66,
               "orbis.installer-bundle.v3": 128, "orbis.installer-bundle.v4": 128,
               "orbis.installer-bundle.v5": 160, "orbis.installer-bundle.v6": 160}


def require_supported_host():
    if sys.platform != "linux" or os.geteuid() != 0 or sys.version_info < (3, 10):
        raise ValueError("Run this installer as root on Linux with Python 3.10 or newer")
    if sys.maxsize < 2**63 - 1 or platform.machine().lower() not in {"aarch64", "arm64", "x86_64", "amd64"}:
        raise ValueError("Orbis requires 64-bit ARM64 or AMD64 Linux. 32-bit Raspberry Pi OS is unsupported; use a 64-bit Raspberry Pi OS or Ubuntu installation")


# The launcher must validate and show the choices before the installer bundle is available.
def release_channel(tag):
    if not isinstance(tag, str) or len(tag) > 80 or not re.fullmatch(r"v(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)(?:-(?:beta|rc)\.(?:0|[1-9][0-9]*))?", tag) or any(int(number) > 9_007_199_254_740_991 for number in re.findall(r"[0-9]+", tag)):
        raise ValueError("The selected release tag is invalid")
    return "nightly" if "-" in tag else "stable"


def requires_release_publisher(tag):
    release_channel(tag)
    base = tag[1:].partition("-")[0]
    return tuple(map(int, base.split("."))) >= (0, 9, 14)


def display_release(tag):
    release_channel(tag)
    base, separator, suffix = tag[1:].partition("-")
    if not separator:
        return base
    stage, _, iteration = suffix.partition(".")
    if stage == "rc":
        return f"{base} GC" if iteration == "1" else f"{base} GC.{iteration}"
    return f"{base} {stage} {iteration}"


def terminal_choice(reader, writer, question, options, default=0):
    """Read a small keyboard menu from the controlling terminal, even with piped stdin."""
    import select
    import termios
    import tty
    import textwrap

    if (not reader.isatty() or not writer.isatty() or os.environ.get("TERM", "dumb") in {"", "dumb", "unknown"}
            or os.environ.get("CI") or "NO_COLOR" in os.environ):
        return None
    fd = reader.fileno()
    width, height = os.get_terminal_size(fd)
    if width < max(38, max(len(label) for _, label in options) + 13) or height < len(options) + 5:
        return None
    writer.write("\n" + textwrap.fill(question, width=width-2) + "\n")
    writer.flush()
    original = termios.tcgetattr(fd)
    selected = default
    try:
        tty.setcbreak(fd)
        writer.write("\033[?25l")
        while True:
            for index, (key, label) in enumerate(options):
                prefix = "  > " if index == selected else "    "
                line = prefix + key + "   " + label
                if index == selected and "NO_COLOR" not in os.environ and "--no-color" not in sys.argv:
                    line = "\033[1;36m" + line + "\033[0m"
                writer.write("\r\033[2K" + line + "\n")
            writer.write("\r\033[2K  Up/Down   Enter   Esc to cancel")
            writer.flush()
            key = os.read(fd, 1)
            if key == b"\x1b":
                for _ in range(2):
                    if not select.select([fd], [], [], 0.12)[0]:
                        break
                    key += os.read(fd, 1)
            if key in (b"", b"\x1b", b"\x04"):
                raise ValueError("Installation cancelled")
            if key in (b"\r", b"\n"):
                break
            if key in (b"\x1b[A", b"\x1bOA", b"k", b"\x1b[D"):
                selected = (selected - 1) % len(options)
            elif key in (b"\x1b[B", b"\x1bOB", b"j", b"\x1b[C"):
                selected = (selected + 1) % len(options)
            else:
                for index, (shortcut, _) in enumerate(options):
                    if key.lower() == shortcut.encode():
                        selected = index
            writer.write(f"\033[{len(options)}A")
        writer.write("\r\033[2K  Selected  " + options[selected][1])
        return options[selected][0]
    finally:
        termios.tcsetattr(fd, termios.TCSADRAIN, original)
        writer.write("\033[?25h\n")
        writer.flush()


def terminal_answer(reader, writer, question):
    menu = None
    if question.endswith("Channel [1/2]: "):
        _, first, second, warning, _ = question.splitlines()
        menu = terminal_choice(reader, writer, "Orbis  /  Update channel. " + warning,
                               [("1", first[5:]), ("2", second[5:])], 1 if first.endswith("not available yet") else 0)
    elif question == "Replacement choice [1]: ":
        menu = terminal_choice(reader, writer, "Choose how to replace Runtipi",
                               [("1", "Keep accounts and apps"), ("2", "Fresh accounts, keep apps")])
    elif question.endswith(("[y/N]: ", "[Y/n]: ")):
        menu = terminal_choice(reader, writer, question[:-7].strip(), [("y", "Yes"), ("n", "No")],
                               1 if "[y/N]" in question else 0)
    if menu is not None:
        return menu
    writer.write(question)
    writer.flush()
    answer = reader.readline()
    if not answer:
        raise ValueError("Installation cancelled")
    return answer


def select_channel(catalog, requested=None, ask=None):
    if not isinstance(catalog, dict) or set(catalog) != {"schema", "channels"} or catalog["schema"] != "orbis.installer-channels.v1":
        raise ValueError("The published installer channel list is invalid")
    channels = catalog["channels"]
    if not isinstance(channels, dict) or set(channels) != {"stable", "nightly"}:
        raise ValueError("The published installer channel list is invalid")
    for name, record in channels.items():
        if record is None:
            continue
        if not isinstance(record, dict) or set(record) != {"tag", "commit", "launcherSha256"}:
            raise ValueError("The published installer release identity is invalid")
        kind = release_channel(record["tag"])
        if (name == "stable" and kind != "stable") or not re.fullmatch(r"[0-9a-f]{40}", str(record["commit"])) or not re.fullmatch(r"[0-9a-f]{64}", str(record["launcherSha256"])):
            raise ValueError("The published installer release identity is invalid")
    prompted = requested is None
    if prompted:
        if ask is None:
            raise ValueError("Choose --channel stable or --channel nightly for unattended installation")
        labels = [f"  {index}. {name.title()} — {display_release(channels[name]['tag']) if channels[name] else 'not available yet'}" for index, name in enumerate(("stable", "nightly"), 1)]
        prompt = "Choose an update channel. This does not enable automatic updates.\n" + "\n".join(labels) + "\nNightly can contain incomplete features or regressions.\nChannel [1/2]: "
        choices = {"1": "stable", "2": "nightly", "stable": "stable", "nightly": "nightly"}
        while True:
            requested = choices.get(ask(prompt).strip().lower())
            if requested is None:
                print("Enter 1 for Stable or 2 for Nightly.", file=sys.stderr)
                continue
            if channels[requested] is None:
                print(f"{requested.title()} is not available yet. Choose an available channel.", file=sys.stderr)
                continue
            break
    if requested not in channels:
        raise ValueError("Choose Stable or Nightly")
    if channels[requested] is None:
        raise ValueError(f"{requested.title()} is not available yet. No other channel was selected")
    return requested, channels[requested], prompted


def select_verified_channel_launcher(catalog, requested=None, ask=None, fetch_launcher=None):
    fetch_launcher = fetch_launcher or (lambda record: fetch(
        f"https://github.com/twentylines/orbis/releases/download/{record['tag']}/install-orbis.py",
        1024 * 1024,
    ))
    while True:
        channel, record, prompted = select_channel(catalog, requested, ask)
        try:
            data = fetch_launcher(record)
            identity = verify_selected_launcher(data, record)
            return channel, record, prompted, data, identity
        except (OSError, ValueError) as error:
            if not prompted or ask is None:
                raise
            print(f"Could not load the {channel.title()} installer: {error}. Choose a channel to retry.", file=sys.stderr)
            requested = None



def verify_selected_launcher(data, record):
    if sha(data) != record["launcherSha256"]:
        raise ValueError("The selected installer does not match its published channel")
    values = [node.value for node in ast.parse(data).body if isinstance(node, ast.Assign) and any(isinstance(target, ast.Name) and target.id == "EXPECTED_RELEASE" for target in node.targets)]
    if len(values) != 1:
        raise ValueError("The selected installer has no unique release identity")
    identity = ast.literal_eval(values[0])
    if not isinstance(identity, dict) or set(identity) != {"tag", "commit", "manifestSha256"} or any(identity.get(key) != record[key] for key in ("tag", "commit")) or not re.fullmatch(r"[0-9a-f]{64}", str(identity.get("manifestSha256"))):
        raise ValueError("The selected installer has a different release identity")
    return identity


def sha(data):
    return hashlib.sha256(data).hexdigest()


def fetch(url, limit):
    request = Request(url, headers={"User-Agent": "Orbis-installer/1"})
    with urlopen(request, timeout=30) as response:
        if urlsplit(response.geturl()).scheme != "https":
            raise ValueError("Installer downloads require HTTPS")
        data = response.read(limit + 1)
        if len(data) > limit:
            raise ValueError("Installer download exceeds its size limit")
        return data


def fetch_release_manifest(base, download=None):
    download = download or fetch
    try:
        return download(base + CORE_MANIFEST, 16 * 1024)
    except HTTPError as error:
        if error.code != 404:
            raise
        error.close()
    body = download(base + QUALIFIED_CORE_MANIFEST, 16 * 1024)
    release = json.loads(body)
    if not isinstance(release, dict) or release.get("runtipiCompatibility") != QUALIFIED_CORE_BASE:
        raise ValueError("Qualified Core manifest has the wrong compatibility base")
    return body


def verify_files_manifest(value, required=None):
    schema = value.get('schema')
    if not isinstance(schema, str) or schema not in FILE_LIMITS:
        raise ValueError('Installer format is unsupported')
    if required is None:
        if schema in {'orbis.installer-bundle.v1', 'orbis.installer-bundle.v2'}:
            required = LEGACY_REQUIRED
        elif schema in {'orbis.installer-bundle.v5', 'orbis.installer-bundle.v6'}:
            required = REQUIRED_V5
        else:
            required = REQUIRED
    if type(value.get("archiveBytes")) is not int or not 0 < value["archiveBytes"] <= 8 * 1024 * 1024:
        raise ValueError("Installer archive size is invalid")
    if not re.fullmatch(r"[0-9a-f]{64}", str(value.get("archiveSha256", ""))):
        raise ValueError("Installer package hash is invalid")
    files = value.get("files")
    if not isinstance(required, (set, frozenset)) or not required or not isinstance(files, dict) or not required.issubset(files) or not 1 <= len(files) <= FILE_LIMITS[schema]:
        raise ValueError("Installer file list is incomplete")
    total = 0
    for name, record in files.items():
        if not ALLOWED.fullmatch(name) or not isinstance(record, dict) or type(record.get("size")) is not int or not 0 <= record["size"] <= 1024 * 1024 or not re.fullmatch(r"[0-9a-f]{64}", str(record.get("sha256", ""))):
            raise ValueError("Installer file list contains an unsupported file")
        total += record["size"]
    if total > 8 * 1024 * 1024:
        raise ValueError("Installer files exceed their total size limit")


def source_requirements(template, schema):
    """Read the embedded reader's closed requirement sets without executing it."""
    import ast
    names = {'REQUIRED', 'LEGACY_REQUIRED', 'REQUIRED_V5'}
    values = {}
    def evaluate(node):
        if isinstance(node, ast.Set):
            value = ast.literal_eval(node)
        elif isinstance(node, ast.Name) and node.id in values:
            value = set(values[node.id])
        elif isinstance(node, ast.BinOp) and isinstance(node.op, ast.BitOr):
            value = evaluate(node.left) | evaluate(node.right)
        elif (isinstance(node, ast.Call) and isinstance(node.func, ast.Name) and node.func.id == 'frozenset'
              and len(node.args) == 1 and not node.keywords):
            value = evaluate(node.args[0])
        else:
            raise ValueError('Unsupported embedded installer requirement declaration')
        if type(value) is not set or not value or any(type(name) is not str or not ALLOWED.fullmatch(name) for name in value):
            raise ValueError('Invalid embedded installer requirements')
        return value
    for node in ast.parse(template).body:
        if isinstance(node, ast.Assign) and any(isinstance(item, ast.Name) and item.id in names for item in node.targets):
            if len(node.targets) != 1 or not isinstance(node.targets[0], ast.Name) or node.targets[0].id in values:
                raise ValueError('Ambiguous embedded installer requirements')
            values[node.targets[0].id] = evaluate(node.value)
        elif isinstance(node, (ast.AnnAssign, ast.AugAssign)) and isinstance(node.target, ast.Name) and node.target.id in names:
            if not isinstance(node, ast.AugAssign) or not isinstance(node.op, ast.BitOr) or node.target.id not in values:
                raise ValueError('Ambiguous embedded installer requirements')
            values[node.target.id] |= evaluate(node.value)
    selected = ('LEGACY_REQUIRED' if schema in {'orbis.installer-bundle.v1', 'orbis.installer-bundle.v2'} else
                'REQUIRED_V5' if schema in {'orbis.installer-bundle.v5', 'orbis.installer-bundle.v6'} else 'REQUIRED')
    required = values.get(selected)
    if (schema not in FILE_LIMITS or required is None
            or len(required) > FILE_LIMITS[schema]):
        raise ValueError('Embedded installer requirements do not preserve their format contract')
    return required


def verify_source_package(data, identity, archive, *, mode='release'):
    """Validate source custody against its own reader and fixed source inputs.

    This grants no execution or publisher authority. The caller separately
    authenticates source publication or holds an actual executed selection.
    Default download/manifest verification keeps its current requirements.
    """
    if mode not in ('release', 'modular'):
        raise ValueError('Unsupported source selection mode')
    verify = verify_manifest if mode == 'release' else verify_installer_manifest
    initial = verify(data, identity, required=SOURCE_CUSTODY_REQUIRED)
    files = verify_files(archive, initial)
    required = source_requirements(files['scripts/install-orbis.py'], initial['schema'])
    manifest = verify(data, identity, required=required | SOURCE_CUSTODY_REQUIRED)
    return manifest, files


def verify_manifest(data, identity, *, required=None):
    if not isinstance(identity, dict) or not re.fullmatch(r"v[0-9]+\.[0-9]+\.[0-9]+(?:[-.][0-9A-Za-z.-]+)?", str(identity.get("tag", ""))) or not re.fullmatch(r"[0-9a-f]{40}", str(identity.get("commit", ""))):
        raise ValueError("Use the installer published with an Orbis release")
    if sha(data) != identity.get("manifestSha256"):
        raise ValueError("Installer manifest does not match this release launcher")
    value = json.loads(data)
    if (not isinstance(value, dict) or not isinstance(value.get("schema"), str)
            or value["schema"] not in {"orbis.installer-bundle.v1", "orbis.installer-bundle.v3", "orbis.installer-bundle.v5"}
            or "installerCommit" in value or any(value.get(key) != identity[key] for key in ("tag", "commit"))
            or value.get("archive") != ARCHIVE):
        raise ValueError("Installer package has a different release identity")
    if not re.fullmatch(r"[0-9a-f]{64}", str(value.get("releaseManifestSha256", ""))):
        raise ValueError("Installer package hash is invalid")
    verify_files_manifest(value, required)
    return value


def verify_installer_manifest(data, identity, *, required=None):
    if not isinstance(identity, dict) or set(identity) != {"commit", "manifestSha256"} or not re.fullmatch(r"[0-9a-f]{40}", str(identity.get("commit", ""))) or not re.fullmatch(r"[0-9a-f]{64}", str(identity.get("manifestSha256", ""))):
        raise ValueError("The published installer identity is invalid")
    if sha(data) != identity["manifestSha256"]:
        raise ValueError("Installer manifest does not match this installer launcher")
    value = json.loads(data)
    if (not isinstance(value, dict) or not isinstance(value.get("schema"), str)
            or value["schema"] not in {"orbis.installer-bundle.v2", "orbis.installer-bundle.v4", "orbis.installer-bundle.v6"}
            or any(field in value for field in ("tag", "commit", "releaseManifestSha256"))
            or value.get("installerCommit") != identity["commit"] or value.get("archive") != ARCHIVE):
        raise ValueError("Installer package has a different source identity")
    verify_files_manifest(value, required)
    return value


def verify_files(data, manifest):
    if not isinstance(manifest, dict) or not isinstance(manifest.get('files'), dict):
        raise ValueError('Installer file list is invalid')
    verify_files_manifest(manifest, set(manifest['files']))
    if len(data) != manifest["archiveBytes"] or sha(data) != manifest["archiveSha256"]:
        raise ValueError("Installer archive does not match its manifest")
    result = {}
    with tarfile.open(fileobj=io.BytesIO(data), mode="r:gz") as archive:
        for entry in archive:
            if not ALLOWED.fullmatch(entry.name) or entry.name not in manifest["files"] or entry.name in result or not entry.isreg() or entry.issparse():
                raise ValueError("Installer archive contains an unexpected or unsafe entry")
            record = manifest["files"][entry.name]
            if entry.size != record["size"]:
                raise ValueError("Installer file size does not match its manifest")
            with archive.extractfile(entry) as stream:
                content = stream.read(record["size"] + 1)
            if len(content) != record["size"] or sha(content) != record["sha256"]:
                raise ValueError("Installer file hash does not match its manifest")
            result[entry.name] = content
    if set(result) != set(manifest["files"]):
        raise ValueError("Installer archive is missing required files")
    return result


def private_directory(path):
    if not path.is_absolute() or path != path.resolve(strict=False):
        raise ValueError("Installer working directory must be an absolute path without symlinks")
    for parent in reversed([path, *path.parents]):
        if not parent.exists():
            parent.mkdir(mode=0o700)
        details = parent.lstat()
        if not stat.S_ISDIR(details.st_mode) or details.st_uid != 0 or stat.S_IMODE(details.st_mode) & 0o022:
            raise ValueError("Installer working directory has an unsafe parent")
    details = path.lstat()
    if not stat.S_ISDIR(details.st_mode) or details.st_uid != 0 or stat.S_IMODE(details.st_mode) & 0o077:
        raise ValueError("Installer working directory must be private and root-owned")
    return path



def _receipt_bytes(value):
    return (json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=True) + "\n").encode("ascii")


def _render_installer(mode, identity, template):
    if mode == "release":
        marker = b"EXPECTED_RELEASE = " + b"None"
        if template.count(marker) != 1:
            raise ValueError("The verified installer archive cannot bind its release launcher")
        ordered = {key: identity[key] for key in ("tag", "commit", "manifestSha256")}
        launcher = template.replace(marker, ("EXPECTED_RELEASE = " + repr(ordered)).encode())
    elif mode == "modular":
        marker = b"INSTALLER = " + b"None"
        if template.count(marker) != 1:
            raise ValueError("The verified installer archive cannot bind its modular launcher")
        ordered = {key: identity[key] for key in ("commit", "manifestSha256")}
        launcher = template.replace(marker, ("INSTALLER = " + repr(ordered)).encode())
    else:
        raise ValueError("The verified installer selection mode is invalid")
    return launcher


def _selection_proofs(*, mode, identity, channel, release, manifest, archive, files):
    launcher = _render_installer(mode, identity, files["scripts/install-orbis.py"])
    proofs = {SOURCE_LAUNCHER: launcher, "release-manifest.json": release, MANIFEST: manifest, ARCHIVE: archive}
    selection = _receipt_bytes({
        "schema": "orbis.installer-source-selection.v1", "mode": mode, "installer": identity, "channel": channel,
        "proofs": {name: {"bytes": len(body), "sha256": sha(body)} for name, body in proofs.items()},
    })
    return proofs, selection


def stage_verified_installer(destination, *, mode, identity, channel, release, manifest, archive, files):
    """Persist publisher-selected bytes as private custody before executing scripts."""
    proofs, selection = _selection_proofs(mode=mode, identity=identity, channel=channel, release=release,
                                         manifest=manifest, archive=archive, files=files)
    # Extraction files are limited to verified bundle membership. The source
    # selection is last, so an incomplete copy cannot look ready to the child.
    directories = {destination}
    if _custody_template(files["scripts/install-orbis.py"]):
        copies = destination / SOURCE_COPIES
        copies.mkdir(mode=0o700)
        os.chmod(copies, 0o700)
        directories.add(copies)
    for name, body in {**files, **proofs, SOURCE_SELECTION: selection}.items():
        target = destination / name
        target.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        directories.update(parent for parent in target.parents if parent.is_relative_to(destination))
        fd = os.open(target, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC, 0o600)
        with os.fdopen(fd, "wb") as output:
            os.fchmod(output.fileno(), 0o600)
            output.write(body)
            output.flush()
            os.fsync(output.fileno())
    for folder in sorted(directories, key=lambda directory: len(directory.parts), reverse=True):
        fd = os.open(folder, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC)
        try:
            os.fchmod(fd, 0o700)
            os.fsync(fd)
        finally:
            os.close(fd)
    return sha(selection)


def _template_supports(template, capability):
    return any(
        isinstance(node, ast.Assign) and len(node.targets) == 1
        and isinstance(node.targets[0], ast.Name) and node.targets[0].id == capability
        and isinstance(node.value, ast.Constant) and type(node.value.value) is int and node.value.value == 1
        for node in ast.parse(template).body
    )


def _custody_template(template):
    return _template_supports(template, "INSTALLER_SOURCE_CUSTODY")


def _held_private_file(directory, name, maximum):
    flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC
    fd = os.open(name, flags, dir_fd=directory)
    try:
        info = os.fstat(fd)
        if (not stat.S_ISREG(info.st_mode) or info.st_uid != OWNER or stat.S_IMODE(info.st_mode) != 0o600
                or info.st_nlink != 1 or not 0 < info.st_size <= maximum):
            raise ValueError("Installer proof file is unsafe")
        body = os.pread(fd, maximum + 1, 0)
        if len(body) != info.st_size or _identity(os.fstat(fd)) != _identity(info):
            raise ValueError("Installer proof changed while reading")
        return fd, body, info
    except BaseException:
        os.close(fd)
        raise


def _identity(info):
    return info.st_dev, info.st_ino, info.st_uid, info.st_gid, info.st_mode, info.st_nlink, info.st_size, info.st_mtime_ns, info.st_ctime_ns


def _guided_arguments(destination, channel, remaining, selection=None):
    arguments = [sys.executable, str(destination / "scripts/orbis-install.py"),
        "--manifest", str(destination / "release-manifest.json"), "--state-dir", str(destination / "transactions"),
        "--channel", channel]
    if selection is not None:
        arguments.extend(("--installer-custody-sha256", selection))
    return [*arguments, *remaining]


def _exec_guided(destination, channel, remaining, selection=None):
    status = "Checking this host…" if "--inspect" in remaining else f"Recovery files: {destination}"
    print(f"Verified installer. {status}", file=sys.stderr, flush=True)
    os.execv(sys.executable, _guided_arguments(destination, channel, remaining, selection))


@contextmanager
def _held_installer_continuation(destination, channel, remaining, selection):
    directory = os.open(destination, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC)
    launcher = None
    try:
        manifest_fd, record, _ = _held_private_file(directory, SOURCE_SELECTION, 16384)
        os.close(manifest_fd)
        if sha(record) != selection:
            raise ValueError("Installer selection changed before second stage")
        launcher, body, info = _held_private_file(directory, SOURCE_LAUNCHER, 1024 * 1024)
        proof = json.loads(record)["proofs"][SOURCE_LAUNCHER]
        if (proof != {"bytes": len(body), "sha256": sha(body)}
                or _identity(os.stat(SOURCE_LAUNCHER, dir_fd=directory, follow_symlinks=False)) != _identity(info)):
            raise ValueError("Selected installer launcher changed before execution")
        yield launcher, [sys.executable, "-I", "-B", f"/proc/self/fd/{launcher}",
            "--continue-verified-installer", str(destination), selection, channel, *remaining]
    finally:
        if launcher is not None:
            os.close(launcher)
        os.close(directory)


def _exec_verified_installer(destination, channel, remaining, selection, files, *, lock=None):
    if not _custody_template(files["scripts/install-orbis.py"]):
        return _exec_guided(destination, channel, remaining)
    with _held_installer_continuation(destination, channel, remaining, selection) as (launcher, arguments):
        os.set_inheritable(launcher, True)
        if lock is not None:
            os.set_inheritable(lock, True)
            arguments.insert(8, f"{SELECTION_LOCK_ARGUMENT}={lock}")
        os.execv(sys.executable, arguments)


def _inspect_verified_host(destination, channel, remaining, selection, files):
    if _custody_template(files["scripts/install-orbis.py"]):
        with _held_installer_continuation(destination, channel, remaining, selection) as (launcher, arguments):
            return subprocess.run(arguments, pass_fds=(launcher,), check=False).returncode
    return subprocess.run(_guided_arguments(destination, channel, remaining), check=False).returncode


def _discard_installer_workspace(destination, created):
    try:
        if not os.path.samestat(created, destination.lstat()):
            raise OSError("The installer staging directory changed")
        shutil.rmtree(destination)
    except FileNotFoundError:
        pass
    except OSError:
        print("The temporary installer staging directory needs cleanup.", file=sys.stderr)


def _private_selection_directory(name, *, parent=None):
    fd = os.open(name, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC, dir_fd=parent)
    info = os.fstat(fd)
    if info.st_uid != OWNER or stat.S_IMODE(info.st_mode) != 0o700:
        os.close(fd)
        raise ValueError("Installer selection directory must be private")
    return fd


@contextmanager
def _directory_descriptor(name, *, parent=None):
    fd = _private_selection_directory(name, parent=parent)
    try:
        yield fd
    finally:
        os.close(fd)


def _lock_selection(fd):
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError as error:
        raise ValueError("This verified installer is already running") from error


def _reuse_verified_installer(parent, remaining, **inputs):
    _, selection = _selection_proofs(**inputs)
    identifier = sha(selection)
    slot = parent / ("release-" + identifier)
    try:
        slot.mkdir(mode=0o700)
        new_slot = True
    except FileExistsError:
        new_slot = False
    lock = _private_selection_directory(slot)
    staged = None
    created = None
    held = False
    destination = slot / "selection"
    try:
        _lock_selection(lock)
        held = True
        if not os.path.samestat(os.fstat(lock), slot.lstat()):
            raise ValueError("Installer selection lock directory changed")
        if not os.path.lexists(destination):
            staged = Path(tempfile.mkdtemp(prefix=".stage-", dir=slot))
            created = staged.lstat()
            if stage_verified_installer(staged, **inputs) != identifier:
                raise ValueError("Staged installer selection changed")
            staged.rename(destination)
            staged = destination
            os.fsync(lock)
            if new_slot:
                with _directory_descriptor(parent) as parent_fd:
                    os.fsync(parent_fd)
        with _directory_descriptor(destination) as selected:
            if not os.path.samestat(os.fstat(selected), destination.lstat()):
                raise ValueError("Installer selection directory changed")
        _exec_verified_installer(destination, inputs["channel"], remaining, identifier, inputs["files"], lock=lock)
        staged = None
    finally:
        try:
            if staged is not None:
                _discard_installer_workspace(staged, created)
            # A descriptor opened before staging can retain a stale
            # directory listing on Btrfs. Reopen under the held lock.
            if held and new_slot and os.path.samestat(os.fstat(lock), slot.lstat()):
                with _directory_descriptor(".", parent=lock) as current:
                    if not os.listdir(current) and os.path.samestat(os.fstat(lock), slot.lstat()):
                        slot.rmdir()
        finally:
            os.close(lock)


def _verify_installer_publisher(parent, identity, release, manifest, archive, files):
    def verified_module(name):
        filename = "scripts/" + name + ".py"
        module = ModuleType(name.replace("-", "_"))
        module.__file__ = filename
        # Only source already matched to the running release launcher's exact
        # archive and manifest digest can load this next verification layer.
        exec(compile(files[filename], filename, "exec"), module.__dict__)
        return module

    policy = verified_module("orbis-release-policy")
    bootstrap = verified_module("orbis-sentinel-install")
    assets = {"install-orbis.py": _render_installer("release", identity, files["scripts/install-orbis.py"]),
              MANIFEST: manifest, ARCHIVE: archive, "release-manifest.json": release}
    with tempfile.TemporaryDirectory(prefix="core-publisher-", dir=parent) as temporary:
        work = Path(temporary)
        cache = work / "verifier"
        cache.mkdir(mode=0o700)
        try:
            policy.prepare_component_proof(work, cache, bootstrap, fetch, assets, identity["commit"])
        except policy.PublisherVerificationError as error:
            raise ValueError(f"{error} Try again before installing.") from None
        except (AttributeError, KeyError, OSError, TypeError, ValueError, subprocess.SubprocessError):
            raise ValueError("Orbis could not verify the publisher of this release. Try again before installing.") from None


def _stage_and_run_installer(parent, prefix, *, mode, identity, channel, release, manifest, archive, files, remaining):
    if mode == "release" and requires_release_publisher(identity["tag"]):
        _verify_installer_publisher(parent, identity, release, manifest, archive, files)
    if (mode == "release" and "--inspect" not in remaining
            and _template_supports(files["scripts/install-orbis.py"], "INSTALLER_REUSABLE_SELECTION")):
        return _reuse_verified_installer(parent, remaining, mode=mode, identity=identity, channel=channel,
                                         release=release, manifest=manifest, archive=archive, files=files)
    # Inspect has no installer transaction. A successful installation exec
    # replaces this process and leaves the selected proofs for recovery.
    destination = Path(tempfile.mkdtemp(prefix=prefix, dir=parent))
    created = destination.lstat()
    transferred = False
    try:
        selection = stage_verified_installer(destination, mode=mode, identity=identity, channel=channel,
            release=release, manifest=manifest, archive=archive, files=files)
        if "--inspect" in remaining:
            raise SystemExit(_inspect_verified_host(destination, channel, remaining, selection, files))
        _exec_verified_installer(destination, channel, remaining, selection, files)
        transferred = True
    finally:
        if not transferred:
            _discard_installer_workspace(destination, created)


def _verify_extracted_sources(directory, files):
    tree = {}
    for name, body in files.items():
        path = Path(name)
        tree.setdefault(path.parent, {})[path.name] = body
        for folder in path.parents:
            if folder != Path("."):
                tree.setdefault(folder.parent, {})[folder.name] = None

    def check(fd, folder):
        expected = tree[folder]
        if folder != Path(".") and set(os.listdir(fd)) != expected.keys():
            raise ValueError("Installer source directory differs from the verified bundle")
        for name, body in expected.items():
            if body is None:
                with _directory_descriptor(name, parent=fd) as child:
                    check(child, folder / name)
            else:
                descriptor, actual, _ = _held_private_file(fd, name, len(body))
                os.close(descriptor)
                if actual != body:
                    raise ValueError("Installer source differs from the verified bundle")

    check(directory, Path("."))


def _write_execution_receipt(directory, execution, *, reusable):
    staged = f".{SOURCE_EXECUTION}.pending"
    if reusable:
        try:
            fd, existing, _ = _held_private_file(directory, SOURCE_EXECUTION, len(execution))
        except FileNotFoundError:
            pass
        else:
            os.close(fd)
            if existing != execution:
                raise ValueError("Retained installer execution does not match this selection")
            try:
                os.stat(staged, dir_fd=directory, follow_symlinks=False)
            except FileNotFoundError:
                return
            raise ValueError("Installer execution has conflicting retained state")
    name = staged if reusable else SOURCE_EXECUTION
    flags = os.O_RDWR | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC
    try:
        fd = os.open(name, flags | os.O_CREAT | os.O_EXCL, 0o600, dir_fd=directory)
    except FileExistsError:
        if not reusable:
            raise
        fd = os.open(name, flags, dir_fd=directory)
    else:
        os.fchmod(fd, 0o600)
    with os.fdopen(fd, "r+b") as output:
        before = os.fstat(fd)
        if (not stat.S_ISREG(before.st_mode) or before.st_uid != OWNER or stat.S_IMODE(before.st_mode) != 0o600
                or before.st_nlink != 1 or before.st_size > len(execution)):
            raise ValueError("Pending installer execution is untrusted")
        pending = output.read(len(execution) + 1)
        if (before.st_size != len(pending) or not execution.startswith(pending)
                or _identity(os.fstat(fd)) != _identity(before)):
            raise ValueError("Pending installer execution does not match this selection")
        output.write(execution[len(pending):])
        output.flush()
        os.fsync(fd)
        if _identity(os.fstat(fd)) != _identity(os.stat(name, dir_fd=directory, follow_symlinks=False)):
            raise ValueError("Installer execution changed before publication")
    if reusable:
        os.replace(staged, SOURCE_EXECUTION, src_dir_fd=directory, dst_dir_fd=directory)
    os.fsync(directory)


def _continue_verified_installer(arguments):
    if len(arguments) < 3:
        raise ValueError("Installer continuation is missing its private selection")
    location, selection, channel, *remaining = arguments
    match = re.fullmatch(r"/proc/self/fd/([0-9]+)", __file__)
    lock = None
    if remaining and remaining[0].startswith(SELECTION_LOCK_ARGUMENT + "="):
        lock_argument = remaining.pop(0).split("=", 1)[1]
        if not re.fullmatch(r"[0-9]{1,9}", lock_argument) or int(lock_argument) < 3:
            raise ValueError("Installer selection lock is invalid")
        lock = int(lock_argument)
    if (match is None or channel not in ("stable", "nightly") or not re.fullmatch(r"[a-f0-9]{64}", selection)
            or any(arg.split("=", 1)[0] in {"--manifest", "--state-dir", "--installer-custody-sha256",
                                            "--continue-verified-installer", "--channel", SELECTION_LOCK_ARGUMENT} for arg in remaining)):
        raise ValueError("Installer continuation is not bound to the selected launcher")
    running = int(match[1])
    destination = Path(location)
    if not destination.is_absolute() or not destination.is_dir() or destination.resolve(strict=True) != destination:
        raise ValueError("Installer selection directory is missing or changed")
    destination = private_directory(destination)
    if lock is not None:
        info = os.fstat(lock)
        if (lock == running or not os.get_inheritable(lock) or not stat.S_ISDIR(info.st_mode)
                or stat.S_IMODE(info.st_mode) != 0o700 or info.st_uid != OWNER
                or destination.name != "selection" or destination.parent.name != "release-" + selection
                or not os.path.samestat(info, destination.parent.lstat())):
            raise ValueError("Installer selection lock is not bound to this workspace")
        _lock_selection(lock)
    directory = os.open(destination, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC)
    held = []
    script_directory = driver_fd = None
    def read(name, maximum):
        fd, body, info = _held_private_file(directory, name, maximum)
        held.append((fd, name, info))
        return body, info

    def recheck():
        held_dir, named_dir = os.fstat(directory), destination.lstat()
        if (held_dir.st_dev, held_dir.st_ino, held_dir.st_uid, held_dir.st_mode) != (
                named_dir.st_dev, named_dir.st_ino, named_dir.st_uid, named_dir.st_mode):
            raise ValueError("Installer selection directory changed")
        for fd, name, info in held:
            if (_identity(os.fstat(fd)) != _identity(info)
                    or _identity(os.stat(name, dir_fd=directory, follow_symlinks=False)) != _identity(info)):
                raise ValueError("Installer proof changed before continuation")
        if (_identity(os.fstat(driver_fd)) != _identity(driver_info)
                or _identity((destination / "scripts/orbis-install.py").lstat()) != _identity(driver_info)
                or _identity(os.fstat(running)) != _identity(launcher_info)
                or os.pread(running, len(launcher) + 1, 0) != launcher):
            raise ValueError("Installer executable changed before continuation")

    try:
        record_body, _ = read(SOURCE_SELECTION, 16384)
        record = json.loads(record_body)
        mode, identity = record["mode"], record["installer"]
        if (sha(record_body) != selection or record["schema"] != "orbis.installer-source-selection.v1"
                or record["channel"] != channel or mode not in ("release", "modular")
                or identity != (EXPECTED_RELEASE if mode == "release" else INSTALLER)):
            raise ValueError("Installer selection identity changed")
        bundle, _ = read(MANIFEST, 64 * 1024)
        core, _ = read("release-manifest.json", 16 * 1024)
        archive, _ = read(ARCHIVE, 8 * 1024 * 1024)
        launcher, launcher_info = read(SOURCE_LAUNCHER, 1024 * 1024)
        if _identity(os.fstat(running)) != _identity(launcher_info) or os.pread(running, len(launcher) + 1, 0) != launcher:
            raise ValueError("Installer continuation was not executed from the held selected launcher")
        proofs = {SOURCE_LAUNCHER: launcher, "release-manifest.json": core, MANIFEST: bundle, ARCHIVE: archive}
        if record["proofs"] != {name: {"bytes": len(body), "sha256": sha(body)} for name, body in proofs.items()}:
            raise ValueError("Installer proof bytes changed before continuation")
        manifest = verify_manifest(bundle, identity) if mode == "release" else verify_installer_manifest(bundle, identity)
        if mode == "release" and sha(core) != manifest["releaseManifestSha256"]:
            raise ValueError("Selected core differs from the release-bound installer")
        files = verify_files(archive, manifest)
        if launcher != _render_installer(mode, identity, files["scripts/install-orbis.py"]):
            raise ValueError("Held launcher does not match the verified embedded template")
        script_directory = os.open("scripts", os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC, dir_fd=directory)
        driver_fd, driver, driver_info = _held_private_file(script_directory, "orbis-install.py", 1024 * 1024)
        if driver != files["scripts/orbis-install.py"]:
            raise ValueError("Guided installer differs from the verified bundle")
        if lock is not None:
            if mode != "release" or not _template_supports(files["scripts/install-orbis.py"], "INSTALLER_REUSABLE_SELECTION"):
                raise ValueError("Installer selection cannot be reused")
            _verify_extracted_sources(directory, files)
        recheck()
        execution = _receipt_bytes({"schema": "orbis.installer-source-execution.v1", "selectionSha256": selection,
                                    "launcherSha256": sha(launcher), "channel": channel})
        _write_execution_receipt(directory, execution, reusable=lock is not None)
        recheck()
        os.set_inheritable(running, False)
        if lock is not None:
            os.environ["PYTHONDONTWRITEBYTECODE"] = "1"
        _exec_guided(destination, channel, remaining, selection)
    finally:
        if driver_fd is not None:
            os.close(driver_fd)
        if script_directory is not None:
            os.close(script_directory)
        for fd, _, _ in reversed(held):
            os.close(fd)
        os.close(directory)


def _exec_channel_launcher(parent, data, channel, remaining):
    with tempfile.TemporaryFile(dir=parent) as launcher:
        launcher.write(data)
        launcher.flush()
        launcher.seek(0)
        descriptor = launcher.fileno()
        os.set_inheritable(descriptor, True)
        os.execv(sys.executable, [sys.executable, "-I", "-B", f"/proc/self/fd/{descriptor}",
                 "--work-dir", str(parent), "--channel", channel, *remaining])


def run_published_installer(args, remaining):
    if not isinstance(INSTALLER, dict) or set(INSTALLER) != {"commit", "manifestSha256"} or not re.fullmatch(r"[0-9a-f]{40}", str(INSTALLER.get("commit", ""))) or not re.fullmatch(r"[0-9a-f]{64}", str(INSTALLER.get("manifestSha256", ""))):
        raise ValueError("Download the installer from the published Orbis installer endpoint")
    catalog = json.loads(fetch(CHANNEL_METADATA_URL, 16 * 1024))
    terminal = writer = None
    try:
        if args.channel is None and "--yes" not in remaining:
            terminal = open("/dev/tty", "r", encoding="utf-8")
            writer = open("/dev/tty", "w", encoding="utf-8")

        def ask(question):
            return terminal_answer(terminal, writer, question)

        channel, record, prompted = select_channel(catalog, args.channel, ask if terminal else None)
    finally:
        if terminal:
            terminal.close()
        if writer:
            writer.close()
    if channel == "nightly" and "--accept-nightly" not in remaining and "--inspect" not in remaining:
        if "--yes" in remaining:
            raise ValueError("Unattended Nightly installation requires --accept-nightly")
        if prompted:
            remaining.append("--accept-nightly")
    if requires_release_publisher(record["tag"]):
        launcher_data = fetch(f"https://github.com/twentylines/orbis/releases/download/{record['tag']}/install-orbis.py",
                              1024 * 1024)
        verify_selected_launcher(launcher_data, record)
        _exec_channel_launcher(private_directory(args.work_dir), launcher_data, channel, remaining)
        return
    release_data = fetch_release_manifest(f"https://github.com/twentylines/orbis/releases/download/{record['tag']}/")
    release = json.loads(release_data)
    if not isinstance(release, dict) or any(release.get(key) != record[key] for key in ("tag", "commit")):
        raise ValueError("The selected release does not match its published channel")
    if release.get("schema") != "orbis.release.v1" or release.get("image") != "ghcr.io/twentylines/orbis" or release.get("installationProtocol") != "orbis.installation-state.v1" or not re.fullmatch(r"sha256:[0-9a-f]{64}", str(release.get("digest", ""))):
        raise ValueError("The selected release has an invalid installation manifest")
    base = INSTALLER_BASE_URL + INSTALLER["commit"] + "/"
    print(f"Downloading Orbis {display_release(record['tag'])} installer…", file=sys.stderr, flush=True)
    manifest_data = fetch(base + MANIFEST, 64 * 1024)
    manifest = verify_installer_manifest(manifest_data, INSTALLER)
    archive = fetch(base + ARCHIVE, manifest["archiveBytes"])
    files = verify_files(archive, manifest)
    parent = private_directory(args.work_dir)
    _stage_and_run_installer(parent, "installer-" + INSTALLER["commit"][:12] + "-", mode="modular",
        identity=INSTALLER, channel=channel, release=release_data, manifest=manifest_data, archive=archive,
        files=files, remaining=remaining)


def add_public_options(parser):
    parser.add_argument("--docker-context", default="default", help="use a local Docker context (default: default)")
    parser.add_argument("--root", type=Path, help="select an installation or recovery directory")
    parser.add_argument("--mode", choices=("keep", "fresh"), help="choose how to migrate detected Runtipi accounts")
    parser.add_argument("--backup-scope", choices=("controller", "full"), help="keep apps running or pause them for a full backup")
    output = parser.add_mutually_exclusive_group()
    output.add_argument("--inspect", action="store_true", help="write discovery JSON without changing the host")
    output.add_argument("--json", action="store_true", help="write one JSON object per operation event")
    output.add_argument("--demo", choices=("install", "recovery", "failure"), help="preview the CLI from a source checkout without touching Docker")
    parser.add_argument("--yes", action="store_true", help="run unattended with an explicit root and release channel")
    parser.add_argument("--accept-nightly", action="store_true", help="acknowledge Nightly risks and follow Nightly updates")
    parser.add_argument("--channel", choices=("stable", "nightly"), help="select the release channel")
    parser.add_argument("--host-writers-stopped", action="store_true", help="confirm native and remote writers are stopped for migration")
    parser.add_argument("--without-host-service", action="store_true", help="skip optional host administration; account security and Sentinel remain enabled")
    parser.add_argument("--tailscale", action="store_true", help="set up private Orbis access and install Tailscale on supported hosts if needed")
    parser.add_argument("--no-animation", action="store_true", help="show static installation progress")
    parser.add_argument("--no-color", action="store_true", help="disable terminal colours")
    parser.add_argument("--http-port", type=int, default=80, help="set the dashboard HTTP port")
    parser.add_argument("--https-port", type=int, default=443, help="set the dashboard HTTPS port")
    parser.add_argument("--server-ip", help="provide the server's LAN or VPN address")
    parser.add_argument("--approved-reset-plan-sha256", help="separately reviewed digest for installation in protected layout storage")


def show_installer_demo(args):
    import runpy
    renderer = Path(__file__).resolve().with_name("orbis-install-ui.py")
    if not renderer.is_file():
        raise ValueError("Run --demo from an Orbis source checkout")
    return runpy.run_path(str(renderer))["demo"](args.demo, color=not args.no_color, animation=not args.no_animation)


def main():
    if sys.argv[1:2] == ["--continue-verified-installer"]:
        require_supported_host()
        return _continue_verified_installer(sys.argv[2:])
    bootstrap = argparse.ArgumentParser(add_help=False, allow_abbrev=False)
    bootstrap.add_argument("--work-dir", type=Path, default=Path("/var/lib/orbis/installer"),
                           help="store verified installer and private recovery files here")
    parser = argparse.ArgumentParser(description=__doc__, parents=[bootstrap], allow_abbrev=False,
                                     epilog="For a piped install with options, use: curl -fsSL "
                                     "https://twentylines.github.io/orbis/install | sudo python3 - --inspect")
    add_public_options(parser)
    parser.add_argument("--verify-upgrade-source", action="store_true", help=argparse.SUPPRESS)
    args = parser.parse_args()
    if args.demo is not None:
        return show_installer_demo(args)
    bootstrap.add_argument("--channel", choices=("stable", "nightly"))
    _, remaining = bootstrap.parse_known_args()
    if args.inspect and args.channel is None:
        args.channel = "stable"
    require_supported_host()
    if any(arg.split("=", 1)[0] in {"--manifest", "--state-dir", "--installer-custody-sha256", "--continue-verified-installer",
                                   SELECTION_LOCK_ARGUMENT} for arg in remaining):
        raise ValueError("The release launcher supplies its own manifest and state directory")
    if EXPECTED_RELEASE is None and isinstance(INSTALLER, dict):
        run_published_installer(args, remaining)
        return
    if EXPECTED_RELEASE is None:
        if not isinstance(CHANNEL_CATALOG, dict):
            raise ValueError("Download the installer from the published Orbis installer endpoint")
        catalog = json.loads(fetch(CHANNEL_METADATA_URL, 16 * 1024))
        terminal = writer = None
        try:
            if args.channel is None and "--yes" not in remaining:
                terminal = open("/dev/tty", "r", encoding="utf-8")
                writer = open("/dev/tty", "w", encoding="utf-8")

            def ask(question):
                return terminal_answer(terminal, writer, question)

            channel, record, prompted, data, identity = select_verified_channel_launcher(catalog, args.channel, ask if terminal else None)
        finally:
            if terminal:
                terminal.close()
            if writer:
                writer.close()
        if channel == "nightly" and "--accept-nightly" not in remaining and "--inspect" not in remaining:
            if "--yes" in remaining:
                raise ValueError("Unattended Nightly installation requires --accept-nightly")
            if prompted:
                remaining.append("--accept-nightly")
        # Only the release-bound second stage needs durable source custody.
        # The selector itself can pass the checked launcher in an anonymous file.
        _exec_channel_launcher(private_directory(args.work_dir), data, channel, remaining)
        return
    if not isinstance(EXPECTED_RELEASE, dict):
        raise ValueError("Download the installer from a published Orbis release")
    identity = EXPECTED_RELEASE
    channel = args.channel or release_channel(identity.get("tag"))
    if channel == "stable" and release_channel(identity.get("tag")) != "stable":
        raise ValueError("This release is not available on Stable")
    base = f"https://github.com/twentylines/orbis/releases/download/{identity['tag']}/"
    print(f"Downloading Orbis {display_release(identity['tag'])} installer…", file=sys.stderr, flush=True)
    manifest_data = fetch(base + MANIFEST, 64 * 1024)
    manifest = verify_manifest(manifest_data, identity)
    release_data = fetch_release_manifest(base)
    if sha(release_data) != manifest["releaseManifestSha256"]:
        raise ValueError("Core image manifest does not match the installer release")
    release = json.loads(release_data)
    if any(release.get(key) != identity[key] for key in ("tag", "commit")):
        raise ValueError("Core image and installer have different source identities")
    archive = fetch(base + ARCHIVE, manifest["archiveBytes"])
    files = verify_files(archive, manifest)
    parent = private_directory(args.work_dir)
    _stage_and_run_installer(parent, identity["tag"] + "-", mode="release", identity=identity, channel=channel,
        release=release_data, manifest=manifest_data, archive=archive, files=files, remaining=remaining)


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, KeyError, TypeError, tarfile.TarError) as error:
        print(f"Orbis installer could not start: {error}", file=sys.stderr)
        sys.exit(2)
