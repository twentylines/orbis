#!/usr/bin/env python3
"""Run one reviewed package transaction outside the browser and Orbis container.

systemd starts this worker as a separate unit so an Orbis core or host-helper
restart does not interrupt installation. Index refreshes use a separate plan; neither operation reboots.
"""

import argparse
import importlib.util
import os
import subprocess
import sys
import time
import uuid
from pathlib import Path


def load_service():
    spec = importlib.util.spec_from_file_location("orbis_host_service_for_package_worker", Path(__file__).with_name("orbis-host-service.py"))
    assert spec and spec.loader
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


SERVICE = load_service()
PACKAGES = SERVICE.PACKAGES
STATE_DIR = Path("/var/lib/orbis/state")


def plan_file(job_id: str) -> Path:
    uuid.UUID(job_id)
    return STATE_DIR / f"package-plan-{job_id}.json"


def job_file() -> Path:
    return STATE_DIR / "package-job.json"


def run(job_id: str) -> None:
    plan = SERVICE.read_private(plan_file(job_id))
    job = SERVICE.read_private(job_file())
    refresh = bool(plan and plan.get("schema") == "orbis.package-refresh.v1")
    setup = bool(plan and plan.get("schema") == "orbis.package-setup.v1")
    smart_tools = bool(plan and plan.get("schema") == "orbis.smart-tools-plan.v1")
    if (
        not plan
        or plan.get("schema") not in {"orbis.package-plan.v1", "orbis.package-refresh.v1", "orbis.smart-tools-plan.v1", "orbis.package-setup.v1"}
        or plan.get("id") != job_id
        or not job
        or job.get("schema") != "orbis.package-job.v1"
        or job.get("id") != job_id
        or job.get("state") != "queued"
        or not SERVICE.plan_is_current(plan.get("createdAt"), SERVICE.PLAN_TTL_SECONDS)
        or not isinstance(plan.get("root"), str)
        or refresh != (job.get("kind") == "refresh")
        or smart_tools != (job.get("kind") == "smart-tools")
        or (refresh and set(plan) != {"schema", "id", "root", "createdAt"})
        or setup != (job.get("kind") == "setup")
        or (setup and set(plan) != {"schema", "id", "root", "createdAt", "tools"})
        or (not refresh and not setup and (
            not isinstance(plan.get("selected"), list)
            or not isinstance(plan.get("operations"), list)
            or not all(isinstance(item, dict) and isinstance(item.get("name"), str) for item in plan["selected"])
        ))
    ):
        raise ValueError("reviewed package job is missing, changed, or expired")
    root = Path(plan["root"]).resolve(strict=True)
    if not root.is_dir() or plan.get("root") != str(root):
        raise ValueError("package job has an invalid installation root")
    with SERVICE.HOST.host_lock(root):
        if (STATE_DIR / "helper-maintenance.json").exists():
            raise ValueError("host helper maintenance is in progress")
        native = None
        if setup:
            tools = PACKAGES.setup_tools()
            if not tools or tools[1] != plan["tools"]:
                raise ValueError("Host update tools changed.")
            command = tools[0] + tools[1]
        elif refresh:
            if PACKAGES.package_manager() == "packagekit":
                native = PACKAGES.PackageKit()
            else:
                command = PACKAGES.apt_refresh_command()
        else:
            if smart_tools:
                checked = PACKAGES.simulate_smart_tools()
            else:
                checked = PACKAGES.simulate_upgrades([item["name"] for item in plan["selected"]])
            if checked != {"selected": plan["selected"], "operations": plan["operations"]}:
                raise ValueError("Package candidates changed; prepare a new plan")
            if not smart_tools and checked["selected"] and "packageId" in checked["selected"][0]:
                native = PACKAGES.PackageKit()
            else:
                command = PACKAGES.apt_apply_command(checked["selected"], new_packages=smart_tools)
        job["state"] = "running"
        job["startedAt"] = time.time()
        SERVICE.write_private(job_file(), job)
        environment = {
            "PATH": "/usr/bin:/bin",
            "LANG": "C.UTF-8",
            "LC_ALL": "C.UTF-8",
            "DEBIAN_FRONTEND": "noninteractive",
            "NEEDRESTART_MODE": "l" if smart_tools else "a",
            "HOME": "/root",
        }
        log_path = STATE_DIR / f"package-job-{job_id}.log"
        descriptor = os.open(log_path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
        with os.fdopen(descriptor, "wb") as output:
            if native:
                native.output = output
                if refresh:
                    native.call(native.client.refresh_cache, True)
                else:
                    native.apply(checked)
                    output.write(b"Verified installed versions.\n")
                code = 0
            else:
                code = subprocess.run(
                    command, stdin=subprocess.DEVNULL, stdout=output, stderr=subprocess.STDOUT,
                    env=environment, check=False, **({"timeout": 180} if refresh else {}),
                ).returncode
            if setup and code == 0:
                importlib.invalidate_caches()
                try:
                    if PACKAGES.package_manager() == "packagekit":
                        PACKAGES.PackageKit()
                    else:
                        PACKAGES.apt_module()
                except (OSError, ValueError) as error:
                    output.write((str(error) + "\n").encode())
                    code = 1
            output.flush()
            os.fsync(output.fileno())
        job["finishedAt"] = time.time()
        job["exitCode"] = code
        job["rebootRequired"] = PACKAGES.reboot_required()
        if setup:
            job["state"] = "failed" if code else "complete"
            job["message"] = ("The host could not install update tools. Check the package manager output."
                              if code else "System update tools installed.")
        elif code:
            job["state"] = "failed"
            job["message"] = "APT stopped with an error. Inspect the host package log and dpkg state before retrying."
        elif smart_tools and not smartctl_installed():
            job["state"] = "failed"
            job["message"] = "APT finished, but the host cannot use smartctl. Inspect the host package before retrying."
        else:
            job["state"] = "complete"
            manager = "PackageKit" if native else "APT"
            job["message"] = f"{manager} refreshed the package lists." if refresh else f"{manager} installed the reviewed package transaction."
        SERVICE.write_private(job_file(), job)


def smartctl_installed() -> bool:
    try:
        SERVICE.DRIVES.DriveHealth.executable()
        return True
    except SERVICE.DRIVES.SmartToolsMissing:
        return False


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("job_id")
    args = parser.parse_args()
    try:
        run(args.job_id)
        return 0
    except (OSError, ValueError, RuntimeError, subprocess.SubprocessError) as error:
        job = SERVICE.read_private(job_file())
        if job and job.get("id") == args.job_id and job.get("state") in {"queued", "running"}:
            queued = job["state"] == "queued"
            job["state"] = "failed" if queued else "interrupted"
            job["finishedAt"] = time.time()
            if job.get("kind") == "refresh":
                job["state"] = "failed"
                job["message"] = "Package lists could not be refreshed. Check the host repositories and try again."
            elif queued and job.get("kind") in {None, "smart-tools", "setup"}:
                job["preflightFailed"] = True
                job["message"] = ("Update tools changed. Check for updates again." if job.get("kind") == "setup"
                                  else "The SMART package review could not be confirmed. Review again to retry."
                                  if job.get("kind") == "smart-tools"
                                  else "The package review stopped before applying changes. Review packages again to retry.")
            else:
                job["message"] = "Package transaction needs local inspection before another update."
            SERVICE.write_private(job_file(), job)
        print(f"Orbis package worker stopped: {type(error).__name__}", file=sys.stderr)
        return 2


if __name__ == "__main__":
    sys.exit(main())
