#!/usr/bin/env python3
"""Review Linux package candidates and distribution changelogs.

Only the isolated package worker runs reviewed transactions.
"""

import importlib
import os
import platform
import re
import subprocess
import tempfile
from datetime import datetime, timezone
from pathlib import Path


PACKAGE_TOKEN = r"[a-z0-9][a-z0-9+.-]*(?::[a-z0-9][a-z0-9-]*)?"
PACKAGE_NAME = re.compile(rf"^{PACKAGE_TOKEN}$")
MAX_PACKAGES = 1000
MAX_CHANGELOG_BYTES = 48 * 1024
CHANGELOG_TIMEOUT_SECONDS = 20
MAX_PLAN_SELECTION = 250
MAX_SIMULATION_BYTES = 256 * 1024
SIMULATION_TIMEOUT_SECONDS = 35
READINESS_TIMEOUT_SECONDS = 15
# APT may print transient dependency annotations after the candidate description.
# ShortBreaks adds a bracketed list of package names, each followed by a space.
SIMULATED_INSTALL = re.compile(
    rf"^Inst ({PACKAGE_TOKEN})(?: \[([^\s\[\]]+)\])? \(([^\s()]+)(?: .*)?\)"
    rf"(?: \[{PACKAGE_TOKEN} on {PACKAGE_TOKEN}\])*(?: \[(?:{PACKAGE_TOKEN} )*\])?$"
)


def system_name(release=None):
    if release is None:
        try:
            release = platform.freedesktop_os_release()
        except OSError:
            return "Linux"
    # 64-bit Raspberry Pi OS publishes Debian's os-release on some images.
    if release.get("ID") in {"raspbian", "debian"} and (release["ID"] == "raspbian" or Path("/etc/rpi-issue").is_file()):
        return ("Raspberry Pi OS " + release.get("VERSION_ID", "")).strip()
    return release.get("PRETTY_NAME") or release.get("NAME") or release.get("ID", "Linux")


def require_apt_host() -> dict[str, str]:
    if platform.system() != "Linux":
        raise ValueError("host package inventory requires Linux")
    release = platform.freedesktop_os_release()
    if (release.get("ID"), release.get("VERSION_ID"), release.get("VERSION_CODENAME")) not in {
        ("raspbian", "12", "bookworm"), ("raspbian", "13", "trixie"),
        ("ubuntu", "22.04", "jammy"), ("ubuntu", "24.04", "noble"),
        ("ubuntu", "26.04", "resolute"), ("debian", "12", "bookworm"), ("debian", "13", "trixie"),
    }:
        raise ValueError("Manage operating system updates with the host package manager. Orbis updates remain available.")
    if not Path("/usr/bin/apt-get").is_file():
        raise ValueError("APT is not installed on this host")
    return release


def apt_module():
    try:
        return importlib.import_module("apt")
    except ImportError as error:
        raise ValueError("python3-apt is required for host package inventory") from error


def index_updated_at(directory: Path = Path("/var/lib/apt/lists")) -> str | None:
    if not directory.is_dir():
        return None
    candidates = [path.stat().st_mtime for path in directory.iterdir() if path.is_file() and path.name.endswith(("InRelease", "Release"))]
    if not candidates:
        return None
    return datetime.fromtimestamp(max(candidates), timezone.utc).isoformat()


def candidate_record(package) -> dict | None:
    if not package.is_installed or not package.is_upgradable or not package.installed or not package.candidate:
        return None
    version = package.candidate
    origins = list(version.origins)
    sources = [
        {
            "origin": origin.origin or None,
            "archive": origin.archive or None,
            "site": origin.site or None,
            "trusted": bool(origin.trusted),
        }
        for origin in origins[:3]
    ]
    security = bool(getattr(version, "is_security_update", False)) or any(
        origin.archive and origin.archive.endswith("-security") for origin in origins
    )
    name = package.fullname if ":" in package.fullname else package.name
    return {
        "name": name,
        "installedVersion": package.installed.version,
        "candidateVersion": version.version,
        "downloadBytes": version.size if isinstance(version.size, int) and version.size >= 0 else None,
        "security": security,
        "sources": sources,
    }


def inventory_from_cache(
    cache, release: dict[str, str], *, checked_at: str, indexes_at: str | None, reboot_required: bool,
    ready_operations: list[dict] | None = None, native_architecture: str = "",
) -> dict:
    records = [record for package in cache if (record := candidate_record(package)) is not None]
    readiness = {"readiness": "unavailable"}
    if ready_operations is not None:
        ready = operation_versions(ready_operations, native_architecture)
        for record in records:
            record["ready"] = package_version(record, native_architecture) in ready
        count = sum(record["ready"] for record in records)
        readiness = {"readiness": "available", "readyPackageCount": count, "deferredPackageCount": len(records) - count}
    records.sort(key=lambda package: (not package.get("ready", False), not package["security"], package["name"]))
    return {
        "available": True,
        **readiness,
        "manager": "apt",
        "operatingSystem": system_name(release),
        "checkedAt": checked_at,
        "indexesUpdatedAt": indexes_at,
        "rebootRequired": reboot_required,
        "packageCount": len(records),
        "truncated": len(records) > MAX_PACKAGES,
        "packages": records[:MAX_PACKAGES],
    }


def inventory() -> dict:
    if package_manager() == "packagekit":
        return PackageKit().inventory()
    release = require_apt_host()
    cache = apt_module().Cache()
    try:
        native = native_apt_architecture()
        ready = normal_upgrade_operations()
    except (OSError, ValueError):
        native, ready = "", None
    return inventory_from_cache(
        cache,
        release,
        checked_at=datetime.now(timezone.utc).isoformat(),
        indexes_at=index_updated_at(),
        reboot_required=reboot_required(),
        ready_operations=ready, native_architecture=native,
    )


def changelog(name: str) -> dict:
    if package_manager() == "packagekit":
        return PackageKit().changelog(name)
    if not PACKAGE_NAME.fullmatch(name) or len(name) > 180:
        raise ValueError("package name is invalid")
    cache = apt_module().Cache()
    if name not in cache:
        raise ValueError("package is not in the current APT cache")
    package = cache[name]
    record = candidate_record(package)
    if not record or record["name"] != name:
        raise ValueError("package has no current upgrade candidate")
    target = f"{name}={record['candidateVersion']}"
    environment = {
        "PATH": "/usr/bin:/bin",
        "LANG": "C.UTF-8",
        "LC_ALL": "C.UTF-8",
        "PAGER": "cat",
        "APT_PAGER": "cat",
        "DEBIAN_FRONTEND": "noninteractive",
        "HOME": "/root",
    }
    try:
        with tempfile.TemporaryFile() as output, tempfile.TemporaryFile() as errors:
            result = subprocess.run(
                ["/usr/bin/apt-get", "changelog", target],
                stdin=subprocess.DEVNULL,
                stdout=output,
                stderr=errors,
                env=environment,
                timeout=CHANGELOG_TIMEOUT_SECONDS,
                check=False,
            )
            output.seek(0, os.SEEK_END)
            total = output.tell()
            output.seek(0)
            content = output.read(MAX_CHANGELOG_BYTES + 1).decode("utf-8", errors="replace")
            if result.returncode or not content.strip():
                return {
                    "name": name,
                    "candidateVersion": record["candidateVersion"],
                    "available": False,
                    "source": "APT distribution changelog",
                    "reason": "APT has no changelog for this candidate or its server is unavailable.",
                }
            return {
                "name": name,
                "candidateVersion": record["candidateVersion"],
                "available": True,
                "source": "APT distribution changelog",
                "body": content[:MAX_CHANGELOG_BYTES],
                "truncated": total > MAX_CHANGELOG_BYTES,
            }
    except subprocess.TimeoutExpired:
        return {
            "name": name,
            "candidateVersion": record["candidateVersion"],
            "available": False,
            "source": "APT distribution changelog",
            "reason": "The changelog server did not respond in time.",
        }


def selected_candidates(names: list[str], cache) -> list[dict]:
    if not isinstance(names, list) or not 1 <= len(names) <= MAX_PLAN_SELECTION or not all(isinstance(name, str) for name in names):
        raise ValueError("choose between 1 and 250 distinct packages")
    if len(set(names)) != len(names):
        raise ValueError("choose between 1 and 250 distinct packages")
    selected = []
    for name in names:
        if not isinstance(name, str) or len(name) > 180 or not PACKAGE_NAME.fullmatch(name):
            raise ValueError("package name is invalid")
        if name not in cache:
            raise ValueError("a selected package is not in the current APT cache")
        record = candidate_record(cache[name])
        if not record or record["name"] != name:
            raise ValueError("a selected package has no current upgrade candidate")
        if not any(origin.trusted for origin in cache[name].candidate.origins):
            raise ValueError("a selected package has no trusted candidate source")
        selected.append(record)
    return sorted(selected, key=lambda item: item["name"])


def apt_install_command(selected: list[dict], *, simulate: bool, new_packages: bool = False) -> list[str]:
    command = ["/usr/bin/apt-get", "--no-remove", "--no-install-recommends"]
    if simulate:
        command.append("--simulate")
    command.append("install")
    if not new_packages:
        command.append("--only-upgrade")
    command.append("--")
    command.extend(f"{item['name']}={item['candidateVersion']}" for item in selected)
    return command


def apt_apply_command(selected: list[dict], *, new_packages: bool = False) -> list[str]:
    command = apt_install_command(selected, simulate=False, new_packages=new_packages)
    command[1:1] = ["-y", "-o", "Dpkg::Options::=--force-confdef", "-o", "Dpkg::Options::=--force-confold"]
    return command


def apt_refresh_command() -> list[str]:
    require_apt_host()
    return [
        "/usr/bin/apt-get", "--error-on=any", "-o", "Acquire::Retries=0",
        "-o", "Acquire::http::Timeout=30", "-o", "Acquire::https::Timeout=30", "update",
    ]


def parse_simulation(output: str, selected: list[dict], *, allow_empty: bool = False) -> list[dict]:
    operations = []
    for line in output.splitlines():
        if line.startswith(("Remv ", "Purg ")):
            raise ValueError("APT planned a package removal")
        if not line.startswith("Inst "):
            continue
        match = SIMULATED_INSTALL.fullmatch(line)
        if not match:
            raise ValueError("APT returned an unrecognized install action")
        name, installed, candidate = match.groups()
        operations.append({"name": name, "installedVersion": installed, "candidateVersion": candidate, "action": "upgrade" if installed else "install"})
    if not operations and not allow_empty:
        raise ValueError("APT did not plan any package changes")
    for item in selected:
        name = item["name"]
        native_name = name.split(":", 1)[0]
        if not any(
            operation["name"] in {name, native_name} and operation["candidateVersion"] == item["candidateVersion"]
            for operation in operations
        ):
            raise ValueError("APT omitted or changed a selected package")
    return operations


def native_apt_architecture() -> str:
    architecture = importlib.import_module("apt_pkg").config.find("APT::Architecture")
    if not architecture:
        raise ValueError("APT native package architecture is unavailable")
    return architecture


def package_version(package: dict, native_architecture: str) -> tuple:
    name, separator, architecture = package["name"].partition(":")
    if separator and architecture != native_architecture:
        name = package["name"]
    return name, package["installedVersion"], package["candidateVersion"]


def operation_versions(operations: list[dict], native_architecture: str) -> set[tuple]:
    return {package_version(item, native_architecture) for item in operations if item["action"] == "upgrade"}


def normal_upgrade_operations() -> list[dict]:
    # Plain apt-get upgrade leaves phased, held, removal-requiring and
    # new-dependency-requiring upgrades for later instead of pinning them.
    command = ["/usr/bin/apt-get", "--simulate", "--no-remove", "upgrade"]
    return parse_simulation(run_simulation(command, READINESS_TIMEOUT_SECONDS), [], allow_empty=True)


def simulate_upgrades(names: list[str]) -> dict:
    if package_manager() == "packagekit":
        return PackageKit().review(names)
    selected = selected_candidates(names, apt_module().Cache())
    native = native_apt_architecture()
    ready = operation_versions(normal_upgrade_operations(), native)
    if any(package_version(item, native) not in ready for item in selected):
        raise ValueError("APT is deferring one or more selected updates. Refresh the package list and try again.")
    result = simulate_install(selected)
    upgrades = operation_versions(result["operations"], native)
    if not upgrades <= ready:
        raise ValueError("APT planned an upgrade outside the current ready package set.")
    selected_names = {package_version(item, native): item["name"] for item in selected}
    if not selected_names.keys() <= upgrades:
        raise ValueError("APT omitted or changed a selected package")
    for operation in result["operations"]:
        identity = package_version(operation, native)
        if identity in selected_names:
            operation["name"] = selected_names[identity]
    return result


def smart_tools_supported() -> bool:
    try:
        require_apt_host()
        apt_module()
        return True
    except (OSError, ValueError):
        return False


def simulate_smart_tools() -> dict:
    release = require_apt_host()
    cache = apt_module().Cache()
    archives = {release.get("VERSION_CODENAME") or "noble"}
    archives |= {f"{archive}-{suffix}" for archive in archives for suffix in ("updates", "security", "backports")}

    publisher = {"debian": "Debian", "raspbian": "Raspbian"}.get(release.get("ID"), "Ubuntu")

    def official_candidate(name):
        package = cache[name] if name in cache else None
        version = package.candidate if package and not package.is_installed else None
        origins = list(version.origins) if version else []
        if not origins or not all(origin.trusted and origin.origin == publisher and (origin.codename if publisher in {"Debian", "Raspbian"} else origin.archive) in archives for origin in origins):
            raise ValueError(f"A missing SMART package has no trusted {publisher} candidate. Refresh the host package lists.")
        return {"name": name, "installedVersion": None, "candidateVersion": version.version}

    smartmontools = official_candidate("smartmontools")
    selected = [smartmontools]
    operations = simulate_install(selected, new_packages=True)["operations"]
    seen = set()
    for operation in operations:
        name = operation["name"]
        if name not in {"smartmontools", "libcap-ng0"} or name in seen or operation["action"] != "install":
            raise ValueError("APT planned changes outside the smartmontools installation.")
        seen.add(name)
        candidate = smartmontools if name == "smartmontools" else official_candidate(name)
        if name != "smartmontools":
            selected.append(candidate)
        if operation["candidateVersion"] != candidate["candidateVersion"]:
            raise ValueError("APT changed a reviewed SMART package candidate.")
    if len(selected) > 1 and simulate_install(selected, new_packages=True)["operations"] != operations:
        raise ValueError("APT changed the transaction when pinning the SMART dependencies.")
    return {"selected": selected, "operations": operations}


def simulate_install(selected: list[dict], *, new_packages: bool = False) -> dict:
    command = apt_install_command(selected, simulate=True, new_packages=new_packages)
    summary = run_simulation(command, 20 if new_packages else SIMULATION_TIMEOUT_SECONDS)
    return {"selected": selected, "operations": parse_simulation(summary, selected)}


def run_simulation(command: list[str], timeout: int) -> str:
    environment = {"PATH": "/usr/bin:/bin", "LANG": "C.UTF-8", "LC_ALL": "C.UTF-8", "DEBIAN_FRONTEND": "noninteractive", "HOME": "/root"}
    try:
        with tempfile.TemporaryFile() as output:
            result = subprocess.run(
                command,
                stdin=subprocess.DEVNULL,
                stdout=output,
                stderr=subprocess.STDOUT,
                env=environment,
                timeout=timeout,
                check=False,
            )
            output.seek(0, os.SEEK_END)
            if output.tell() > MAX_SIMULATION_BYTES:
                raise ValueError("APT simulation output exceeded its limit")
            output.seek(0)
            summary = output.read().decode("utf-8", errors="replace")
    except subprocess.TimeoutExpired as error:
        raise ValueError("APT simulation timed out") from error
    if result.returncode:
        raise ValueError("APT could not resolve the selected package updates")
    return summary


RPM_HOSTS = {"fedora", "centos", "rhel", "rocky", "almalinux"}
ARCH_HOSTS = {"arch", "archarm", "manjaro", "endeavouros"}
SUSE_HOSTS = {"opensuse-leap", "opensuse-tumbleweed"}
APT_DERIVATIVES = {"linuxmint", "pop", "elementary", "zorin"}
RESTART_MARKER = Path("/run/orbis-package-reboot-required")
PK_SERVICE = Path("/usr/share/dbus-1/system-services/org.freedesktop.PackageKit.service")


def reboot_required():
    return Path("/run/reboot-required").is_file() or RESTART_MARKER.is_file()


def package_manager() -> str:
    try:
        require_apt_host()
        return "apt"
    except ValueError:
        distro = platform.freedesktop_os_release().get("ID")
        if (distro not in RPM_HOSTS | ARCH_HOSTS | SUSE_HOSTS | APT_DERIVATIVES
                or Path("/run/ostree-booted").exists() or not PK_SERVICE.is_file()):
            raise
        packagekit_library()
        return "packagekit"


def setup_tools():
    """Only fixed distribution packages. Neither package names nor flags come from the browser."""
    distro = platform.freedesktop_os_release().get("ID")
    if Path("/run/ostree-booted").exists() or smart_tools_supported() or packagekit_supported():
        return None
    if distro in RPM_HOSTS:
        command = ["/usr/bin/dnf", "-y", "install"]
        packages = ["PackageKit", "PackageKit-glib", "python3-gobject-base"]
    elif distro in ARCH_HOSTS:
        # Use the current local sync DB. Never refresh Arch indexes for a partial upgrade.
        command = ["/usr/bin/pacman", "-S", "--needed", "--noconfirm"]
        packages = ["packagekit", "python-gobject"]
    elif distro in SUSE_HOSTS:
        command = ["/usr/bin/zypper", "--non-interactive", "install"]
        packages = ["PackageKit", "typelib-1_0-PackageKitGlib-1_0", "python3-gobject"]
    else:
        command = ["/usr/bin/apt-get", "-y", "--no-remove", "--no-install-recommends", "install"]
        if distro in APT_DERIVATIVES:
            packages = ["packagekit", "python3-gi", "gir1.2-packagekitglib-1.0"]
        else:
            try:
                require_apt_host()
            except ValueError:
                return None
            packages = ["python3-apt"]
    return (command, packages) if Path(command[0]).is_file() else None


def packagekit_supported() -> bool:
    try:
        return package_manager() == "packagekit"
    except (OSError, ValueError):
        return False


def packagekit_library():
    try:
        gi = importlib.import_module("gi")
        gi.require_version("PackageKitGlib", "1.0")
        from gi.repository import PackageKitGlib
        return PackageKitGlib
    except (ImportError, ValueError) as error:
        raise ValueError("Install PackageKit and its Python GObject bindings or manage updates locally.") from error


class PackageKit:
    """Use distribution backends with exact native IDs. Never accept command lines from the API."""

    def __init__(self):
        self.pk = packagekit_library()
        from gi.repository import GLib
        self.error = GLib.Error
        self.client = self.pk.Client()
        self.client.set_interactive(False)
        self.client.set_cache_age(0xffffffff)
        self.release = platform.freedesktop_os_release()
        self.output = None
        control = self.pk.Control()
        roles = self.pk.RoleEnum
        try:
            control.get_properties(None)
        except self.error as error:
            raise ValueError("The host PackageKit service is unavailable.") from error
        if not all(control.props.roles & (1 << role) for role in (
                roles.GET_UPDATES, roles.RESOLVE, roles.UPDATE_PACKAGES, roles.REFRESH_CACHE)):
            raise ValueError("This PackageKit backend cannot review and apply system updates. Use the host package manager.")

    def progress(self, progress, kind, *_):
        if not self.output:
            return
        types = self.pk.ProgressType
        if kind == types.STATUS:
            status = self.pk.status_enum_to_string(progress.get_status())
            if not status or status == getattr(self, "_last_status", None):
                return
            self._last_status = status
            line = status.replace("-", " ").capitalize()
        else:
            if kind == getattr(types, "PACKAGE_ID", None):
                package_id = progress.get_package_id()
            elif kind == getattr(types, "PACKAGE", None):
                package = progress.get_package()
                package_id = package.get_id() if package else None
            elif kind == getattr(types, "ITEM_PROGRESS", None):
                item = progress.get_item_progress()
                package_id = item.get_package_id() if item else None
            else:
                return
            line = self.package_label(package_id)
            if not line or line == getattr(self, "_last_package", None):
                return
            self._last_package = line
        self.output.write((line + "\n").encode())
        self.output.flush()

    @staticmethod
    def package_label(package_id):
        # Omit the backend-specific fourth field, which may contain a repository URL.
        fields = (package_id or "").split(";", 3)
        if len(fields) != 4 or not fields[0]:
            return None
        label = " ".join(fields[:3])
        return label.strip() if label.isprintable() and len(label) <= 512 else None

    def apply(self, checked):
        # Some backends only send transaction status, with no per-package events.
        if self.output:
            for operation in checked["operations"]:
                label = self.package_label(operation.get("packageId"))
                if label:
                    self.output.write(f"Planned {operation['action']}: {label}\n".encode())
            self.output.flush()
        try:
            result = self.transaction(checked["selected"], simulate=False)
            restart = result.get_require_restart_worst()
        except ValueError as error:
            try:
                self.verify_installed(checked["operations"])
            except Exception:
                raise error from None
            restart = None
        else:
            self.verify_installed(checked["operations"])
        kernels = {"kernel-core", "kernel-default", "linux", "linux-lts", "linux-zen", "linux-hardened"}
        if (restart in {self.pk.RestartEnum.SYSTEM, self.pk.RestartEnum.SECURITY_SYSTEM}
                or any(op["name"].split(":")[0] in kernels for op in checked["operations"])):
            RESTART_MARKER.touch(mode=0o600)

    def verify_installed(self, operations):
        names = sorted({op["name"].split(":")[0] for op in operations})
        items = self.call(self.client.resolve, 1 << self.pk.FilterEnum.INSTALLED, names).get_package_array()
        installed = {(f"{p.get_name()}:{p.get_arch()}", p.get_version()) for p in items}
        if any((op["name"], op["candidateVersion"]) not in installed for op in operations):
            raise ValueError("PackageKit did not confirm the reviewed versions.")

    def call(self, method, *args):
        try:
            result = method(*args, None, self.progress, None)
            if result.get_error_code() or result.get_exit_code() != self.pk.ExitEnum.SUCCESS:
                error = result.get_error_code()
                details = error.get_details() if error and hasattr(error, "get_details") else None
                if self.output and details:
                    self.output.write(f"PackageKit error: {str(details).strip()}\n".encode())
                    self.output.flush()
                raise ValueError("PackageKit could not complete this transaction. Check the host package manager.")
            return result
        except self.error as error:
            raise ValueError("The host PackageKit service is unavailable.") from error

    def inventory(self):
        pk = self.pk
        updates = self.call(self.client.get_updates, 0).get_package_array()
        names = sorted({item.get_name() for item in updates})
        found = self.call(self.client.resolve, 1 << pk.FilterEnum.INSTALLED, names).get_package_array() if names else []
        installed = {(p.get_name(), p.get_arch()): p.get_version() for p in found}
        records = {}
        for item in updates:
            pair = item.get_name(), item.get_arch()
            if pair not in installed:
                continue  # PackageKit can also report dependencies that are not installed.
            name = ":".join(pair)
            if not re.fullmatch(r"[A-Za-z0-9_+][A-Za-z0-9_.+-]*:[A-Za-z0-9_+-]+", name) or len(name) > 180 or name in records:
                raise ValueError("PackageKit returned an ambiguous package list. Review updates locally.")
            records[name] = {
                "name": name, "installedVersion": installed[pair], "candidateVersion": item.get_version(),
                "packageId": item.get_id(), "downloadBytes": None, "security": item.get_info() == pk.InfoEnum.SECURITY,
                "ready": item.get_info() not in {pk.InfoEnum.BLOCKED, pk.InfoEnum.UNAVAILABLE, pk.InfoEnum.UNTRUSTED},
                "sources": [{"origin": item.get_data(), "archive": None, "site": None, "trusted": False}],
            }
        full = self.release.get("ID") in ARCH_HOSTS | {"opensuse-tumbleweed"}
        rows = sorted(records.values(), key=lambda row: (not row["ready"], not row["security"], row["name"]))
        if full and (len(rows) > MAX_PLAN_SELECTION or len(rows) != len(updates) or not all(row["ready"] for row in rows)):
            for row in rows:
                row["ready"] = False
        ready = sum(row["ready"] for row in rows)
        return {
            "available": True, "manager": "packagekit", "rebootRequired": reboot_required(), "readiness": "available", "fullUpgradeOnly": full,
            "operatingSystem": system_name(self.release), "checkedAt": datetime.now(timezone.utc).isoformat(),
            "readyPackageCount": ready, "deferredPackageCount": len(rows) - ready,
            "packageCount": len(rows), "truncated": len(rows) > MAX_PACKAGES, "packages": rows[:MAX_PACKAGES],
        }

    def changelog(self, name):
        row = next((row for row in self.inventory()["packages"] if row["name"] == name), None)
        if not row:
            raise ValueError("No current package candidate.")
        result = self.call(self.client.get_update_detail, [row["packageId"]])
        detail = next((d for d in result.get_update_detail_array() if d.get_package_id() == row["packageId"]), None)
        body = (detail.get_changelog() or detail.get_update_text() or "") if detail else ""
        return {"name": name, "candidateVersion": row["candidateVersion"], "source": "PackageKit", "available": bool(body),
                "body": body[:MAX_CHANGELOG_BYTES], "truncated": len(body) > MAX_CHANGELOG_BYTES}

    def transaction(self, selected, *, simulate):
        flags = 1 << self.pk.TransactionFlagEnum.ONLY_TRUSTED
        if simulate:
            flags |= 1 << self.pk.TransactionFlagEnum.SIMULATE
        return self.call(self.client.update_packages, flags, [row["packageId"] for row in selected])

    def review(self, names):
        if (not isinstance(names, list) or not 1 <= len(names) <= MAX_PLAN_SELECTION
                or not all(isinstance(name, str) for name in names) or len(names) != len(set(names))):
            raise ValueError("Choose between 1 and 250 distinct packages.")
        inventory = self.inventory()
        wanted = set(names)
        selected = [item for item in inventory["packages"] if item["ready"] and item["name"] in wanted]
        if len(selected) != len(names) or (inventory["fullUpgradeOnly"] and len(names) != inventory["packageCount"]):
            raise ValueError("Select the complete set of ready packages and check for updates again.")
        expected = {row["packageId"] for row in selected}
        operations = []
        removing = []
        installing_versions = {}
        removing_kind = getattr(self.pk.InfoEnum, "REMOVING", None)
        for item in self.transaction(selected, simulate=True).get_package_array():
            info = item.get_info()
            if info == removing_kind and removing_kind is not None:
                removing.append(item)
                continue
            if info not in {self.pk.InfoEnum.UPDATING, self.pk.InfoEnum.INSTALLING}:
                raise ValueError("The transaction requires removals or unsupported changes. Review updates locally.")
            if info == self.pk.InfoEnum.INSTALLING:
                installing_versions.setdefault((item.get_name(), item.get_arch()), set()).add(item.get_version())
            action = "upgrade" if item.get_id() in expected or info == self.pk.InfoEnum.UPDATING else "install"
            expected.discard(item.get_id())
            operations.append({"name": f"{item.get_name()}:{item.get_arch()}", "candidateVersion": item.get_version(),
                               "packageId": item.get_id(), "action": action})
        running_kernel = platform.release()
        for item in removing:
            name, arch, version = item.get_name(), item.get_arch(), item.get_version()
            replacements = installing_versions.get((name, arch))
            is_kernel = name == "kernel" or name.startswith("kernel-")
            removes_running = bool(running_kernel and (running_kernel == version or running_kernel.startswith(f"{version}.")))
            if not is_kernel or not replacements or version in replacements or removes_running:
                raise ValueError("The transaction requires removals or unsupported changes. Review updates locally.")
        if expected:
            raise ValueError("PackageKit could not verify the complete selection.")
        return {"selected": selected, "operations": sorted(operations, key=lambda op: op["packageId"])}
