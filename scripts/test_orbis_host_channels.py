import importlib.util
import json
import os
import stat
import tempfile
import threading
import time
import unittest
import uuid
from pathlib import Path
from types import SimpleNamespace
from unittest import mock


SPEC = importlib.util.spec_from_file_location("orbis_host_service", Path(__file__).with_name("orbis-host-service.py"))
assert SPEC and SPEC.loader
SERVICE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(SERVICE)


def manifest(tag: str, digit: str) -> dict[str, str]:
    return {
        "schema": "orbis.release.v1",
        "image": "ghcr.io/twentylines/orbis",
        "tag": tag,
        "commit": digit * 40,
        "digest": "sha256:" + digit * 64,
        "runtipiCompatibility": "4.10.1",
    }


class ReleaseChannelFileTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = (Path(self.temp.name) / "install").resolve()
        self.root.mkdir(mode=0o700)

    def test_absent_channel_defaults_to_stable_and_saved_file_is_private(self):
        self.assertEqual(SERVICE.read_channel(self.root), {"version": 1, "channel": "stable", "revision": "initial"})
        revision = str(uuid.uuid4())
        SERVICE.save_channel(self.root, "nightly", revision)
        channel = SERVICE.read_channel(self.root)
        file = self.root / "state" / "orbis-update-policy" / "channel.json"
        self.assertEqual(channel, {"version": 1, "channel": "nightly", "revision": revision})
        self.assertEqual(stat.S_IMODE(file.stat().st_mode), 0o600)
        self.assertEqual(stat.S_IMODE(file.parent.stat().st_mode), 0o700)

    def test_symlink_hardlink_public_file_and_writable_parent_are_rejected(self):
        state = self.root / "state"
        state.mkdir(mode=0o700)
        channel = state / "orbis-release-channel.json"
        other = self.root / "other.json"
        other.write_text(json.dumps({"version": 1, "channel": "nightly", "revision": str(uuid.uuid4())}))

        channel.symlink_to(other)
        with self.assertRaises(OSError):
            SERVICE.read_channel(self.root)
        channel.unlink()

        channel.write_text(other.read_text())
        os.link(channel, self.root / "hardlink.json")
        with self.assertRaisesRegex(ValueError, "private regular file"):
            SERVICE.read_channel(self.root)
        (self.root / "hardlink.json").unlink()

        channel.chmod(0o644)
        with self.assertRaisesRegex(ValueError, "private regular file"):
            SERVICE.read_channel(self.root)
        channel.chmod(0o600)

        state.chmod(0o777)
        with self.assertRaisesRegex(ValueError, "legacy update channel directory is not protected"):
            SERVICE.read_channel(self.root)

    def test_fresh_and_migrated_directory_modes_support_private_channel_selection(self):
        for mode in (0o700, 0o755, 0o775, 0o777):
            with self.subTest(mode=mode), tempfile.TemporaryDirectory() as directory:
                root = Path(directory).resolve()
                state = root / "state"
                state.mkdir(mode=mode)
                state.chmod(mode)
                self.assertEqual(SERVICE.read_channel(root)["channel"], "stable")
                revision = str(uuid.uuid4())
                SERVICE.save_channel(root, "nightly", revision)
                self.assertEqual(SERVICE.read_channel(root), {"version": 1, "channel": "nightly", "revision": revision})
                self.assertEqual(stat.S_IMODE(state.stat().st_mode), mode)
                self.assertEqual(stat.S_IMODE((state / "orbis-update-policy").stat().st_mode), 0o700)

    def test_migrates_a_protected_legacy_record_without_removing_it(self):
        state = self.root / "state"
        state.mkdir(mode=0o700)
        legacy = state / "orbis-release-channel.json"
        previous = {"version": 1, "channel": "stable", "revision": str(uuid.uuid4())}
        legacy.write_text(json.dumps(previous))
        legacy.chmod(0o600)
        self.assertEqual(SERVICE.read_channel(self.root), previous)
        revision = str(uuid.uuid4())
        SERVICE.save_channel(self.root, "nightly", revision)
        self.assertEqual(SERVICE.read_channel(self.root)["revision"], revision)
        self.assertEqual(json.loads(legacy.read_text()), previous)

    def test_untrusted_policy_directory_is_not_treated_as_missing_configuration(self):
        state = self.root / "state"
        state.mkdir(mode=0o777)
        policy = state / "orbis-update-policy"
        policy.mkdir(mode=0o755)
        policy.chmod(0o755)
        with self.assertRaisesRegex(ValueError, "private update policy directory is invalid"):
            SERVICE.read_channel(self.root)
        with self.assertRaisesRegex(ValueError, "private update policy directory is invalid"):
            SERVICE.save_channel(self.root, "nightly", str(uuid.uuid4()))


class HostReleaseChannelTests(unittest.TestCase):
    def simulate_component_outcome(self, service, job, phase):
        self.assertIs(service, self.service)
        reference = {'schema': 'orbis.host-upgrade-worker.v1', 'requestSha256': 'a' * 64}
        bootstrap = SimpleNamespace(reference=reference, accepted_job=lambda: job)
        original = {**job, 'worker': reference}
        SERVICE.write_private(service.job_file, original)
        if phase == 'complete':
            service.complete_channel_change(original)
        with mock.patch.object(SERVICE.HOST.AUTHORITY, 'OWNER', os.geteuid()):
            service.publish_component_outcome(bootstrap, original, {**original, 'state': phase,
                'finishedAt': time.time(), 'componentReceiptSha256': 'b' * 64})

    def independent_launcher(self, launch):
        actual = SERVICE.load_script
        def load(name, key):
            if name == 'orbis-host-upgrade-launcher.py':
                return SimpleNamespace(launch_worker=launch)
            return actual(name, key)
        return mock.patch.object(SERVICE, 'load_script', side_effect=load)

    def finished_job(self):
        deadline = time.monotonic() + 3
        while time.monotonic() < deadline:
            with self.service.lock:
                job = SERVICE.read_private(self.service.job_file)
                if job and job['state'] not in {'running', 'recovering'} and not self.service.busy:
                    return job
            time.sleep(0.01)
        self.fail('Update worker did not finish its durable cleanup')

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        base = Path(self.temp.name).resolve()
        self.root, self.snapshots, self.state = (base / name for name in ("install", "snapshots", "state"))
        for directory in (self.root, self.snapshots, self.state):
            directory.mkdir(mode=0o700)
        for name in ("docker-compose.yml", ".env", "orbis-compose.yml", "user-config/tipi-compose.yml"):
            file = self.root / name
            file.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
            file.write_text("fixture\n")
        self.service = SERVICE.HostService(self.root, "test-daemon", self.snapshots, self.state)
        self.service.core_overlay_manager = mock.Mock()
        self.service.core_overlay_manager.begin.side_effect = lambda identifier, *_: identifier
        self.current = manifest("v1.0.1-beta.10", "a")
        self.beta9 = manifest("v1.0.1-beta.9", "b")
        self.older_beta = manifest("v1.0.0-beta.12", "c")
        self.previous_stable = manifest("v1.0.0", "d")
        self.latest_stable = manifest("v1.0.1", "e")
        self.update_plan = mock.patch.object(SERVICE.UPDATE, "update_plan", return_value={"snapshotBytes": 123, "backupPolicy": "automatic"})
        self.update_plan_mock = self.update_plan.start()
        self.addCleanup(self.update_plan.stop)

    def _verified_installation(self, installed: dict[str, str]):
        saved = {
            "tag": installed["tag"],
            "digest": installed["digest"],
            "root": str(self.root),
            "dockerContext": "test-daemon",
            "files": {
                name: SERVICE.HOST.file_digest(self.root / name)
                for name in ("docker-compose.yml", ".env", "user-config/tipi-compose.yml", "orbis-compose.yml")
            },
        }
        stack = mock.patch.object(SERVICE.HOST, "saved_state", return_value=saved)
        core = mock.patch.object(
            SERVICE.HOST,
            "current_core",
            return_value={"state": "running", "health": "healthy", "image": f"{installed['image']}@{installed['digest']}"},
        )
        stack.start()
        core.start()
        self.addCleanup(stack.stop)
        self.addCleanup(core.stop)

    def test_channel_acknowledgement_revision_and_idle_guards(self):
        initial = SERVICE.read_channel(self.root)
        with mock.patch.object(self.service, "current_manifest", return_value=self.current):
            self._verified_installation(self.current)
            with self.assertRaisesRegex(ValueError, "confirm the Nightly warning"):
                self.service.select_channel("nightly", initial["revision"])
            with self.assertRaisesRegex(ValueError, "channel changed"):
                self.service.select_channel("nightly", str(uuid.uuid4()), True)
            self.assertEqual(self.service.select_channel("nightly", initial["revision"], True), {"channel": "nightly"})
            nightly = SERVICE.read_channel(self.root)
            self.assertEqual(nightly["channel"], "nightly")
            self.assertNotEqual(nightly["revision"], initial["revision"])

            SERVICE.write_private(self.service.job_file, {"state": "interrupted"})
            with self.assertRaisesRegex(ValueError, "finish or recover"):
                self.service.select_channel("stable", nightly["revision"])

    def test_confirmed_nightly_choice_works_after_an_upgrade_from_legacy_writable_state(self):
        state = self.root / "state"
        state.mkdir(mode=0o777)
        state.chmod(0o777)
        self._verified_installation(self.current)
        with mock.patch.object(self.service, "current_manifest", return_value=self.current):
            self.assertEqual(self.service.select_channel("nightly", "initial", True), {"channel": "nightly"})
        self.assertEqual(SERVICE.read_channel(self.root)["channel"], "nightly")
        self.assertEqual(stat.S_IMODE(state.stat().st_mode), 0o777)
        self.assertEqual(stat.S_IMODE((state / "orbis-update-policy").stat().st_mode), 0o700)

    def test_stable_channel_rejects_a_beta_target_before_update_planning(self):
        with mock.patch.object(self.service, "current_manifest", return_value=self.current), mock.patch.object(
            SERVICE, "manifest_for_tag", return_value=self.beta9
        ):
            with self.assertRaisesRegex(ValueError, "selected update channel"):
                self.service.plan(self.beta9["tag"])
        self.update_plan_mock.assert_not_called()

    def test_nightly_allows_same_base_beta_and_prior_stable_but_rejects_older_base_beta(self):
        SERVICE.save_channel(self.root, "nightly", str(uuid.uuid4()))
        self._verified_installation(self.current)
        with mock.patch.object(self.service, "current_manifest", return_value=self.current), mock.patch.object(
            SERVICE, "manifest_for_tag", side_effect=lambda tag: {
                self.beta9["tag"]: self.beta9,
                self.older_beta["tag"]: self.older_beta,
                self.previous_stable["tag"]: self.previous_stable,
            }[tag]
        ):
            planned = self.service.plan(self.beta9["tag"])
            self.assertEqual(planned["targetTag"], self.beta9["tag"])
            with self.assertRaisesRegex(ValueError, "same version's beta revisions"):
                self.service.plan(self.older_beta["tag"])
            previous = self.service.plan(self.previous_stable["tag"])
            self.assertEqual(previous["targetTag"], self.previous_stable["tag"])

    def test_return_to_stable_must_target_latest_release_and_commits_only_after_success(self):
        SERVICE.save_channel(self.root, "nightly", str(uuid.uuid4()))
        with mock.patch.object(self.service, "current_manifest", return_value=self.current), mock.patch.object(
            SERVICE,
            "manifest_for_tag",
            side_effect=lambda tag: {self.previous_stable["tag"]: self.previous_stable, self.latest_stable["tag"]: self.latest_stable}[tag],
        ), mock.patch.object(SERVICE, "latest_stable_tag", return_value=self.latest_stable["tag"]):
            with self.assertRaisesRegex(ValueError, "latest Stable release"):
                self.service.plan(self.previous_stable["tag"], return_to_stable=True)
            plan = self.service.plan(self.latest_stable["tag"], return_to_stable=True)

        self.assertEqual(SERVICE.read_channel(self.root)["channel"], "nightly")
        started, finish = threading.Event(), threading.Event()

        def component_update(service, job):
            started.set()
            if not finish.wait(2):
                raise RuntimeError("test update timed out")
            self.simulate_component_outcome(service, job, 'complete')

        with (mock.patch.object(SERVICE, "latest_stable_tag", return_value=self.latest_stable["tag"]),
              self.independent_launcher(component_update)):
            self._verified_installation(self.current)
            with mock.patch.object(self.service, "current_manifest", return_value=self.current):
                _, launch = self.service.apply(plan["planId"])
                launch()
                self.assertTrue(started.wait(2))
                self.assertEqual(SERVICE.read_channel(self.root)["channel"], "nightly")
                finish.set()
                job = self.finished_job()
                self.assertEqual(job["state"], "complete")
        channel = SERVICE.read_channel(self.root)
        self.assertEqual(channel, {"version": 1, "channel": "stable", "revision": plan["planId"]})
        completed = SERVICE.read_private(self.service.job_file)
        self.service.complete_channel_change(completed)
        self.assertEqual(SERVICE.read_channel(self.root), channel)

    def test_failed_stable_install_retains_nightly_channel(self):
        SERVICE.save_channel(self.root, "nightly", str(uuid.uuid4()))
        with mock.patch.object(self.service, "current_manifest", return_value=self.current), mock.patch.object(
            SERVICE, "manifest_for_tag", return_value=self.latest_stable
        ), mock.patch.object(SERVICE, "latest_stable_tag", return_value=self.latest_stable["tag"]):
            plan = self.service.plan(self.latest_stable["tag"], return_to_stable=True)
        self._verified_installation(self.current)
        terminal_written, finish_cleanup, cleaned = threading.Event(), threading.Event(), threading.Event()
        maintenance = self.service.core_operation_maintenance

        def cleanup():
            job = SERVICE.read_private(self.service.job_file)
            if not job or job.get('state') != 'rolled-back':
                return maintenance()
            terminal_written.set()
            if not finish_cleanup.wait(3):
                raise RuntimeError('Test did not release update cleanup')
            try:
                return maintenance()
            finally:
                cleaned.set()

        with mock.patch.object(self.service, "current_manifest", return_value=self.current), mock.patch.object(
            SERVICE, "latest_stable_tag", return_value=self.latest_stable["tag"]
        ), self.independent_launcher(lambda service, job: self.simulate_component_outcome(service, job, 'rolled-back')), mock.patch.object(
            self.service, 'core_operation_maintenance', side_effect=cleanup
        ):
            _, launch = self.service.apply(plan["planId"])
            launch()
            try:
                self.assertTrue(terminal_written.wait(3))
                self.assertEqual(SERVICE.read_private(self.service.job_file)['state'], 'rolled-back')
                self.assertEqual(SERVICE.read_channel(self.root)['channel'], 'nightly')
            finally:
                finish_cleanup.set()
                self.assertTrue(cleaned.wait(3))
                job = self.finished_job()
        self.assertEqual(job["state"], "rolled-back")
        self.assertEqual(SERVICE.read_channel(self.root)["channel"], "nightly")

    def test_reviewed_stable_return_cannot_cross_the_signed_release_floor(self):
        target = manifest("v0.9.13", "b")
        with mock.patch.object(SERVICE, "latest_stable_tag", return_value=target["tag"]):
            with self.assertRaises(ValueError):
                self.service.validate_channel_plan({"channel": "nightly"}, manifest("v0.9.14-beta.3", "a"), target, True)
        self.update_plan_mock.assert_not_called()

    def test_reviewed_immutable_stable_uses_existing_core_update_and_overlay(self):
        # This route was used by installations predating the signed release floor.
        self.current = manifest("v0.9.2-beta.1", "a")
        tag, commit, digest, base = SERVICE.LEGACY_STABLE_RELEASE
        target = {**manifest(tag, "b"), "commit": commit, "digest": digest,
                  "runtipiCompatibility": base, "installationProtocol": SERVICE.PLAN.INSTALLATION_PROTOCOL}
        SERVICE.save_channel(self.root, "nightly", str(uuid.uuid4()))
        launcher = mock.Mock()
        with mock.patch.object(self.service, "current_manifest", return_value=self.current), \
                mock.patch.object(SERVICE, "manifest_for_tag", return_value=target), \
                mock.patch.object(SERVICE, "latest_stable_tag", return_value=tag), \
                mock.patch.object(SERVICE.UPDATE, "update_plan", return_value={"snapshotBytes": 0, "backupPolicy": "none"}), \
                mock.patch.object(SERVICE.UPDATE, "apply_update", return_value={"result": "healthy"}) as apply, \
                mock.patch.object(self.service, "read_core_operation_record", side_effect=SERVICE.read_private), \
                mock.patch.object(SERVICE, "load_script", return_value=launcher), \
                mock.patch.object(SERVICE.threading, "Thread", side_effect=lambda *, target, args, daemon: mock.Mock(start=lambda: target(*args))):
            reviewed = self.service.plan(tag, True)
            _, launch = self.service.apply(reviewed["planId"])
            job = SERVICE.read_private(self.service.job_file)
            self.assertTrue(job["legacyStableReturn"])
            self.assertNotIn("worker", job)
            apply.assert_not_called()
            launch()
        launcher.launch_worker.assert_not_called()
        self.service.core_overlay_manager.resume.assert_called_once()
        apply.assert_called_once_with(self.root, self.current, target, "test-daemon", Path(job["snapshot"]),
                                      controller_state_dir=self.state, expected_backup_policy="none")
        result = SERVICE.read_private(self.service.job_file)
        self.assertEqual(result["id"], reviewed["planId"])
        self.assertEqual(result["state"], "complete")
        self.assertEqual(SERVICE.read_channel(self.root)["channel"], "stable")

    def test_stable_core_only_route_requires_an_exact_same_base_explicit_return(self):
        tag, commit, digest, base = SERVICE.LEGACY_STABLE_RELEASE
        target = {**manifest(tag, "b"), "commit": commit, "digest": digest,
                  "runtipiCompatibility": base, "installationProtocol": SERVICE.PLAN.INSTALLATION_PROTOCOL}
        for current, replacement, confirmed in (
            (self.current, target, False),
            ({**self.current, "runtipiCompatibility": "4.12.0"}, target, True),
            (self.current, {**target, "digest": "sha256:" + "0" * 64}, True),
            (self.current, {**target, "commit": "0" * 40}, True),
        ):
            with self.subTest(current=current["runtipiCompatibility"], target=replacement["digest"], confirmed=confirmed):
                self.assertFalse(self.service.reviewed_legacy_stable_return(current, replacement, confirmed))

        SERVICE.save_channel(self.root, "nightly", str(uuid.uuid4()))
        with mock.patch.object(self.service, "current_manifest", return_value=self.current), \
                mock.patch.object(SERVICE, "manifest_for_tag", return_value=self.latest_stable), \
                mock.patch.object(SERVICE, "latest_stable_tag", return_value=self.latest_stable["tag"]):
            reviewed = self.service.plan(self.latest_stable["tag"], True)
            plan_file = self.state / f"plan-{reviewed['planId']}.json"
            plan = SERVICE.read_private(plan_file)
            SERVICE.write_private(plan_file, {**plan, "legacyStableReturn": True})
            with self.assertRaisesRegex(ValueError, "reviewed update route changed"):
                self.service.apply(reviewed["planId"])
        self.service.core_overlay_manager.begin.assert_not_called()
        self.assertIsNone(SERVICE.read_private(self.service.job_file))

    def test_completed_stable_install_retries_channel_commit_after_restart(self):
        SERVICE.save_channel(self.root, "nightly", str(uuid.uuid4()))
        channel_before = SERVICE.read_channel(self.root)
        identifier = str(uuid.uuid4())
        snapshot = self.snapshots / f"orbis-{self.latest_stable['tag']}-{identifier}"
        job = {
            "schema": "orbis.host-service-job.v1",
            "id": identifier,
            "state": "interrupted",
            "targetTag": self.latest_stable["tag"],
            "startedAt": time.time(),
            "snapshot": str(snapshot),
            "current": self.current,
            "target": self.latest_stable,
            "channelState": channel_before,
            "returnToStable": True,
        }
        SERVICE.write_private(self.service.job_file, job)
        SERVICE.write_private(SERVICE.UPDATE.journal_path(snapshot), {"stage": "complete"})
        self._verified_installation(self.latest_stable)
        state = mock.patch.object(self.service, "state_matches", return_value=True)
        state.start()
        self.addCleanup(state.stop)
        real_save = SERVICE.save_channel
        saves = 0

        def fail_first_save(*args):
            nonlocal saves
            saves += 1
            if saves == 1:
                raise OSError("temporary write failure")
            return real_save(*args)

        with mock.patch.object(SERVICE, "save_channel", side_effect=fail_first_save):
            first = self.service.status()
            self.assertEqual(first["job"]["state"], "interrupted")
            self.assertIn("needs recovery", first["job"]["message"])
            self.assertEqual(SERVICE.read_channel(self.root), channel_before)
            recovered = self.service.status()

        self.assertEqual(recovered["job"]["state"], "complete")
        self.assertEqual(saves, 2)
        self.assertEqual(SERVICE.read_channel(self.root), {"version": 1, "channel": "stable", "revision": identifier})


if __name__ == "__main__":
    unittest.main()
