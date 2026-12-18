import importlib.util
import tempfile
import time
import unittest
import uuid
from contextlib import nullcontext
from pathlib import Path
from types import SimpleNamespace
from unittest import mock


SPEC = importlib.util.spec_from_file_location("orbis_host_package_worker", Path(__file__).with_name("orbis-host-package-worker.py"))
assert SPEC and SPEC.loader
WORKER = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(WORKER)


class HostPackageWorkerTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.state = Path(self.temp.name).resolve()
        self.root = self.state / "install"
        self.root.mkdir()
        self.job_id = str(uuid.uuid4())
        self.simulation = {
            "selected": [{"name": "base-files:arm64", "candidateVersion": "13ubuntu10.5"}],
            "operations": [{"name": "base-files", "candidateVersion": "13ubuntu10.5", "action": "upgrade"}],
        }
        WORKER.SERVICE.write_private(
            self.state / f"package-plan-{self.job_id}.json",
            {"schema": "orbis.package-plan.v1", "id": self.job_id, "root": str(self.root), "createdAt": time.time(), **self.simulation},
        )
        WORKER.SERVICE.write_private(
            self.state / "package-job.json",
            {"schema": "orbis.package-job.v1", "id": self.job_id, "state": "queued", "createdAt": time.time()},
        )

    def test_packagekit_worker_applies_only_the_rechecked_native_plan(self):
        self.simulation["selected"][0]["packageId"] = "base-files;13;arm64;updates"
        WORKER.SERVICE.write_private(self.state / f"package-plan-{self.job_id}.json", {
            "schema": "orbis.package-plan.v1", "id": self.job_id, "root": str(self.root),
            "createdAt": time.time(), **self.simulation})
        with mock.patch.object(WORKER, "STATE_DIR", self.state), mock.patch.object(
            WORKER.PACKAGES, "simulate_upgrades", return_value=self.simulation
        ), mock.patch.object(WORKER.SERVICE.HOST, "host_lock", return_value=nullcontext()), mock.patch.object(
            WORKER.PACKAGES, "PackageKit"
        ) as kit, mock.patch.object(WORKER.subprocess, "run") as apt:
            WORKER.run(self.job_id)
            kit.return_value.apply.assert_called_once_with(self.simulation)
            apt.assert_not_called()
        self.assertEqual(WORKER.SERVICE.read_private(self.state / "package-job.json")["state"], "complete")

    def test_setup_rechecks_host_tools_and_verifies_backend_before_success(self):
        WORKER.SERVICE.write_private(self.state / f"package-plan-{self.job_id}.json", {
            "schema": "orbis.package-setup.v1", "id": self.job_id, "root": str(self.root),
            "createdAt": time.time(), "tools": ["PackageKit"]})
        job = WORKER.SERVICE.read_private(self.state / "package-job.json")
        WORKER.SERVICE.write_private(self.state / "package-job.json", {**job, "kind": "setup"})
        with (mock.patch.object(WORKER, "STATE_DIR", self.state),
              mock.patch.object(WORKER.SERVICE.HOST, "host_lock", return_value=nullcontext()),
              mock.patch.object(WORKER.PACKAGES, "setup_tools", return_value=None) as tools,
              mock.patch.object(WORKER.PACKAGES, "package_manager", return_value="packagekit"),
              mock.patch.object(WORKER.PACKAGES, "PackageKit", side_effect=ValueError("unavailable")),
              mock.patch.object(WORKER.subprocess, "run", return_value=SimpleNamespace(returncode=0)) as run):
            with self.assertRaisesRegex(ValueError, "tools changed"):
                WORKER.run(self.job_id)
            run.assert_not_called()
            tools.return_value = (["/usr/bin/dnf", "-y", "install"], ["PackageKit"])
            WORKER.run(self.job_id)
            self.assertEqual(run.call_args.args[0], ["/usr/bin/dnf", "-y", "install", "PackageKit"])
            self.assertEqual(WORKER.SERVICE.read_private(self.state / "package-job.json")["state"], "failed")

    def test_runs_only_the_revalidated_pinned_apt_transaction(self):
        log = self.state / f"package-job-{self.job_id}.log"

        def run_apt(command, *, stdout, stderr, **kwargs):
            self.assertEqual(stderr, WORKER.subprocess.STDOUT)
            stdout.write(b"Unpacking base-files (13ubuntu10.5) ...\r\n")
            stdout.flush()
            self.assertEqual(WORKER.SERVICE.terminal_tail(log)["text"], "Unpacking base-files (13ubuntu10.5) ...\n")
            stdout.write(b"Setting up base-files (13ubuntu10.5) ...\n")
            return SimpleNamespace(returncode=0)

        with mock.patch.object(WORKER, "STATE_DIR", self.state), mock.patch.object(
            WORKER.PACKAGES, "simulate_upgrades", return_value=self.simulation
        ), mock.patch.object(WORKER.SERVICE.HOST, "host_lock", return_value=nullcontext()), mock.patch.object(
            WORKER.subprocess, "run", side_effect=run_apt
        ) as apt:
            WORKER.run(self.job_id)
        command = apt.call_args.args[0]
        self.assertEqual(command[0], "/usr/bin/apt-get")
        self.assertEqual(command[-3:], ["--only-upgrade", "--", "base-files:arm64=13ubuntu10.5"])
        self.assertIn("--no-remove", command)
        self.assertNotIn("--simulate", command)
        self.assertEqual(WORKER.SERVICE.read_private(self.state / "package-job.json")["state"], "complete")
        self.assertIn("Setting up base-files (13ubuntu10.5)", WORKER.SERVICE.terminal_tail(log)["text"])

    def test_smart_tools_install_uses_only_the_pinned_review_and_checks_the_host_executable(self):
        selected = [{"name": "smartmontools", "installedVersion": None, "candidateVersion": "7.4-2build1"}]
        simulation = {"selected": selected, "operations": [{**selected[0], "action": "install"}]}
        WORKER.SERVICE.write_private(self.state / f"package-plan-{self.job_id}.json", {
            "schema": "orbis.smart-tools-plan.v1", "id": self.job_id, "root": str(self.root), "createdAt": time.time(), **simulation,
        })
        job_path = self.state / "package-job.json"
        job = WORKER.SERVICE.read_private(job_path)
        job["kind"] = "smart-tools"
        WORKER.SERVICE.write_private(job_path, job)
        with mock.patch.object(WORKER, "STATE_DIR", self.state), mock.patch.object(
            WORKER.PACKAGES, "simulate_smart_tools", return_value=simulation
        ), mock.patch.object(WORKER.SERVICE.HOST, "host_lock", return_value=nullcontext()), mock.patch.object(
            WORKER.subprocess, "run", return_value=SimpleNamespace(returncode=0)
        ) as apt, mock.patch.object(WORKER, "smartctl_installed", return_value=False):
            WORKER.run(self.job_id)
        command = apt.call_args.args[0]
        self.assertEqual(command[-3:], ["install", "--", "smartmontools=7.4-2build1"])
        self.assertEqual(apt.call_args.kwargs["env"]["NEEDRESTART_MODE"], "l")
        self.assertIn("--no-remove", command)
        self.assertEqual(WORKER.SERVICE.read_private(job_path)["state"], "failed")

    def test_rejects_a_candidate_change_before_apt_runs(self):
        changed = {"selected": [{"name": "base-files:arm64", "candidateVersion": "later"}], "operations": []}
        with mock.patch.object(WORKER, "STATE_DIR", self.state), mock.patch.object(
            WORKER.PACKAGES, "simulate_upgrades", return_value=changed
        ), mock.patch.object(WORKER.SERVICE.HOST, "host_lock", return_value=nullcontext()), mock.patch.object(
            WORKER.subprocess, "run"
        ) as apt:
            with self.assertRaisesRegex(ValueError, "changed"):
                WORKER.run(self.job_id)
        apt.assert_not_called()

    def test_worker_distinguishes_preflight_refusal_from_interrupted_package_work(self):
        for state, outcome in (("queued", "failed"), ("running", "interrupted")):
            with self.subTest(state=state), mock.patch.object(WORKER, "STATE_DIR", self.state), mock.patch.object(
                WORKER, "run", side_effect=ValueError("stop")
            ), mock.patch.object(WORKER.sys, "argv", ["worker", self.job_id]), mock.patch("sys.stderr"):
                WORKER.SERVICE.write_private(WORKER.job_file(), {
                    "schema": "orbis.package-job.v1", "id": self.job_id, "state": state, "createdAt": time.time(),
                })
                self.assertEqual(WORKER.main(), 2)
                job = WORKER.SERVICE.read_private(WORKER.job_file())
                self.assertEqual(job["state"], outcome)
                self.assertEqual(job.get("preflightFailed", False), state == "queued")

    def test_records_apt_failure_without_claiming_rollback(self):
        with mock.patch.object(WORKER, "STATE_DIR", self.state), mock.patch.object(
            WORKER.PACKAGES, "simulate_upgrades", return_value=self.simulation
        ), mock.patch.object(WORKER.SERVICE.HOST, "host_lock", return_value=nullcontext()), mock.patch.object(
            WORKER.subprocess, "run", return_value=SimpleNamespace(returncode=100)
        ):
            WORKER.run(self.job_id)
        job = WORKER.SERVICE.read_private(self.state / "package-job.json")
        self.assertEqual(job["state"], "failed")
        self.assertEqual(job["exitCode"], 100)
        self.assertIn("dpkg state", job["message"])

    def test_refresh_requires_its_own_plan_and_never_installs_or_reboots(self):
        WORKER.SERVICE.write_private(self.state / f"package-plan-{self.job_id}.json", {
            "schema": "orbis.package-refresh.v1", "id": self.job_id, "root": str(self.root), "createdAt": time.time(),
        })
        job = WORKER.SERVICE.read_private(self.state / "package-job.json")
        job["kind"] = "refresh"
        WORKER.SERVICE.write_private(self.state / "package-job.json", job)
        with mock.patch.object(WORKER, "STATE_DIR", self.state), mock.patch.object(WORKER.PACKAGES, "require_apt_host"), mock.patch.object(
            WORKER.PACKAGES, "simulate_upgrades"
        ) as simulate, mock.patch.object(WORKER.SERVICE.HOST, "host_lock", return_value=nullcontext()), mock.patch.object(
            WORKER.subprocess, "run", return_value=SimpleNamespace(returncode=0)
        ) as apt:
            WORKER.run(self.job_id)
        command = apt.call_args.args[0]
        self.assertEqual(command[0], "/usr/bin/apt-get")
        self.assertEqual(command[-1], "update")
        self.assertIn("--error-on=any", command)
        self.assertEqual(apt.call_args.kwargs["timeout"], 180)
        self.assertNotIn("install", command)
        simulate.assert_not_called()
        self.assertEqual(WORKER.SERVICE.read_private(self.state / "package-job.json")["state"], "complete")

    def test_refresh_kind_cannot_bypass_a_reviewed_install_plan(self):
        job = WORKER.SERVICE.read_private(self.state / "package-job.json")
        job["kind"] = "refresh"
        WORKER.SERVICE.write_private(self.state / "package-job.json", job)
        with mock.patch.object(WORKER, "STATE_DIR", self.state), mock.patch.object(WORKER.subprocess, "run") as apt:
            with self.assertRaisesRegex(ValueError, "changed"):
                WORKER.run(self.job_id)
        apt.assert_not_called()

    def test_install_and_refresh_reject_clock_rollback_before_reading_candidates_or_running_apt(self):
        created = time.time()
        for refresh in (False, True):
            for timestamp in (created + 60, float("nan"), float("inf")):
                with self.subTest(refresh=refresh, timestamp=timestamp):
                    (self.state / f"package-job-{self.job_id}.log").unlink(missing_ok=True)
                    plan = {
                        "schema": "orbis.package-refresh.v1" if refresh else "orbis.package-plan.v1",
                        "id": self.job_id, "root": str(self.root), "createdAt": timestamp,
                        **({} if refresh else self.simulation),
                    }
                    job = {
                        "schema": "orbis.package-job.v1", "id": self.job_id, "state": "queued", "createdAt": created,
                        **({"kind": "refresh"} if refresh else {}),
                    }
                    WORKER.SERVICE.write_private(self.state / f"package-plan-{self.job_id}.json", plan)
                    WORKER.SERVICE.write_private(self.state / "package-job.json", job)
                    with mock.patch.object(WORKER, "STATE_DIR", self.state), mock.patch.object(
                        WORKER.time, "time", return_value=created
                    ), mock.patch.object(WORKER.PACKAGES, "simulate_upgrades", return_value=self.simulation) as simulate, mock.patch.object(
                        WORKER.PACKAGES, "apt_refresh_command", return_value=["/usr/bin/apt-get", "update"]
                    ) as refresh_command, mock.patch.object(WORKER.subprocess, "run", return_value=SimpleNamespace(returncode=0)) as apt:
                        with self.assertRaisesRegex(ValueError, "expired"):
                            WORKER.run(self.job_id)
                    simulate.assert_not_called()
                    refresh_command.assert_not_called()
                    apt.assert_not_called()
                    self.assertEqual(WORKER.SERVICE.read_private(self.state / "package-job.json"), job)


if __name__ == "__main__":
    unittest.main()
